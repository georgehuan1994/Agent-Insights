import type { Entity, EntryPoint, EvidenceRef, PluginContext, SourceLine, TraceBatch } from "@agent-insights/sdk";

/** 一份 SDK 日志还原的活动、关系和证据 */
type Trace = Required<TraceBatch>;

/** 已校验外层结构的 SDK 事件，具体字段按事件种类读取 */
interface Event {
	/** 日志内稳定的事件标识 */
	id: string;

	/** SDK 事件类别，如 `tool.execution_start` */
	type: string;

	/** 子代理实例标识，主代理事件省略 */
	agentId?: string;

	/** 事件记录时间，采用 ISO 8601 格式 */
	timestamp: string;

	/** 延迟写入时记录的实际发生时间 */
	occurredAt?: string;

	/** 事件专有字段 */
	data: Record<string, any>;
}

/**
 * 读取非空文本，拒绝将对象或数组隐式转换成关联键
 * @param value 日志字段
 */
export function string(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * 从 SDK 时间戳中读取毫秒值，无效时保留未知
 * @param value 带时区的时间文本
 */
function time(value: unknown) {
	const ms = typeof value === "string" ? Date.parse(value) : NaN;
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 仅发布已解释的字段，保留原始行号和偏移，排除系统指令、附件和私有推理
 * @param line 当前物理行
 * @param fields 该事件允许展示的业务字段
 */
function evidence(line: SourceLine, fields: Record<string, unknown>): EvidenceRef {
	const { id, type, timestamp, occurredAt, agentId } = line.value as Event;
	return { ...line.ref, projected: true, raw: JSON.stringify({ id, type, timestamp, occurredAt, agentId, data: fields }) };
}

/**
 * 保留完成事件的时间和结果，时间倒退时不生成负耗时
 * @param trace 当前会话的追踪
 * @param item 已打开的区间
 * @param end 结束时间，单位为毫秒
 * @param outcome 本次执行的明确结果
 * @param ref 完成事件的来源
 */
function finish(trace: Trace, item: Entity, end: number | undefined, outcome: Entity["outcome"], ref: EvidenceRef) {
	item.evidence.push(ref);
	item.outcome = outcome;
	if (item.start !== undefined && end !== undefined && end < item.start) {
		trace.diagnostics.push({ message: "完成时间早于开始时间，耗时未知", entity: item.id, evidence: [ref] });
	} else item.end = end;
}

/**
 * 按权限决定、取消原因和实际进程退出码判定完成状态
 * @param event 工具、子代理或权限请求的结束事件
 */
function outcome(event: Event): Entity["outcome"] {
	const { type, data } = event;
	if (type === "permission.completed") {
		const decision = string(data.result?.kind);
		if (decision?.startsWith("approved")) return "success";
		if (decision?.startsWith("denied")) return "denied";
		return decision === "cancelled" ? "cancelled" : "unknown";
	}

	// 迁移的 VS Code 调用将拒绝或跳过原因写入错误码
	const code = string(data.error?.code)?.toLowerCase();
	if (code === "denied" || code === "result-denied") return "denied";
	if (data.cancelled === true || code === "cancelled" || code === "skipped") return "cancelled";
	if (type === "subagent.failed" || data.success === false || data.error) return "failed";

	// 工具正常返回仍可能表示命令执行失败
	const exit = data.shellExecution?.exitCode;
	if (typeof exit === "number" && exit !== 0) return "failed";
	return type === "subagent.completed" || data.success === true ? "success" : "unknown";
}

/**
 * 记录 SDK 明确报告的文件写入，部分失败也可能已提交部分更改
 * @param trace 本次打开的追踪
 * @param files 已登记的文件路径
 * @param item 执行写入的工具
 * @param edits 完成事件中的文件变更列表
 * @param ref 完成事件的证据
 */
function recordEdits(trace: Trace, files: Set<string>, item: Entity, edits: unknown, ref: EvidenceRef) {
	if (!Array.isArray(edits)) return;
	for (const [i, edit] of edits.entries()) {
		const path = string(edit?.path);
		if (!path) continue;
		if (!files.has(path)) {
			files.add(path);
			trace.artifacts.push({ id: path, path });
		}

		// SDK 只保证路径和操作类型，不用当前磁盘内容补齐历史版本
		trace.revisions.push({ id: item.id + ":" + i, artifact: path, entity: item.id, epoch: ref.line,
			evidence: [{ ...ref, pointer: "/data/fileEdits/" + i }] });
	}
}

/**
 * 从已核验的 SDK 会话中还原轮次、消息、并行工具和权限请求
 * @param ctx 当前快照的只读资源服务
 * @param entry 由会话目录枚举得到的日志入口
 */
export async function* open(ctx: PluginContext, entry: EntryPoint): AsyncGenerator<TraceBatch> {
	const path = await ctx.files.resolve(entry);
	const trace: Trace = { actors: [], entities: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const seen = new Set<string>();
	const files = new Set<string>();
	const actors = new Map<string, string>();
	const users = new Map<string, Entity>();
	const turns = new Map<string, Entity>();
	const agents = new Map<string, Entity>();
	const pending = new Map<string, Entity | null>();
	let model: string | undefined;
	let verified = false;

	for await (const line of ctx.jsonl(path)) {
		const event: Event = line.value;
		const location = { ...line.ref, raw: undefined };

		// 发现与打开之间文件可能被替换，遇到另一个会话的头部时停止读取
		if (!verified || event?.type === "session.start") {
			if (verified || event?.type !== "session.start" || event.data?.sessionId !== entry.id) {
				trace.diagnostics.push({ message: "SDK 会话头与入口不符或重复，已停止解析", severity: "error", evidence: [location] });
				break;
			}
			verified = true;
		}
		if (!string(event?.id) || !string(event.type) || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
			trace.diagnostics.push({ message: "SDK 事件缺少标识、类型或数据", evidence: [location] });
			continue;
		}
		if (seen.has(event.id)) {
			trace.diagnostics.push({ message: "重复的 SDK 事件标识，已跳过", evidence: [location] });
			continue;
		}
		seen.add(event.id);

		// parentId 表示事件日志的前驱，各代理的对话和执行归属单独维护
		const { id, type, data } = event;
		const start = time(event.occurredAt) ?? time(event.timestamp);
		const caller = string(data.parentToolCallId);
		const agentId = string(event.agentId);
		const actor = agentId ? "agent:" + agentId : caller ? "call:" + caller : "copilot";
		const turn = turns.get(actor);
		const turnId = string(data.turnId);
		const toolCallId = string(data.toolCallId);
		const requestId = string(data.requestId);
		const parent = turn ?? users.get(actor) ?? agents.get(actor);
		if (!actors.has(actor)) actors.set(actor, agents.get(actor)?.title ?? agentId ?? "Copilot");

		/**
		 * 添加当前事件对应的活动，保留稳定 ID 及物理顺序
		 * @param kind 工作台活动类别
		 * @param title 展示标题
		 * @param fields 选取的 SDK 证据字段
		 * @param owner 从当前执行上下文确定的上级
		 */
		function add(kind: string, title: string, fields: Record<string, unknown>, owner?: Entity): Entity {
			// 消息正文单独渲染，避免再将全文复制到属性表和检索字段
			const { content, ...attributes } = fields;
			const item: Entity = { id, type: "event", kind, title, sequence: line.ref.line!, start, actor,
				text: string(content), attributes: { eventId: id, agentId, ...attributes }, evidence: [evidence(line, fields)] };
			trace.entities.push(item);
			if (owner) trace.relations.push({ from: owner.id, to: id, kind: "contains", confidence: "confirmed" });
			return item;
		}

		if (type === "session.start" || type === "session.resume" || type === "session.model_change") {
			model = string(data.newModel) ?? string(data.selectedModel) ?? model;
			const item = add("copilot." + type, type === "session.start" ? "会话开始" : type === "session.resume" ? "恢复会话" : "切换模型",
				{ sessionId: data.sessionId, producer: data.producer, copilotVersion: data.copilotVersion, version: data.version,
					context: data.context && { cwd: string(data.context.cwd) }, selectedModel: data.selectedModel, newModel: data.newModel });
			item.type = "observation";

			// 冷恢复中断旧配对，保留实际结果未知的事实，不用恢复时间代替结束时间
			if (type === "session.resume" && !data.continuePendingWork && !data.sessionWasActive) {
				for (const active of [...turns.values(), ...pending.values()]) {
					if (active?.outcome !== "pending") continue;
					active.outcome = "unknown";
					trace.diagnostics.push({ message: "会话恢复前缺少完成记录", entity: active.id, evidence: item.evidence });
				}
				turns.clear();
				pending.clear();
				agents.clear();
				users.clear();
			}
			continue;
		}
		if (type === "user.message") {
			// 运行中插入的补充说明属于当前轮次，不能截断正在进行的工具及助手响应
			const steering = data.delivery === "steering";
			const item = add("message.user", "用户", { content: string(data.content), messageId: data.messageId,
				delivery: data.delivery }, steering ? parent : agents.get(actor));
			item.actor = "user";
			actors.set("user", "用户");
			if (!steering) {
				users.set(actor, item);
				turns.delete(actor);
			}
			continue;
		}

		// 同一份 VS Code 迁移日志内多次出现 turnId 为 0 的轮次，逐次匹配起止事件
		if (type === "assistant.turn_start") {
			const current = string(data.model) ?? model;
			const item = add("turn", current ?? "助手轮次", { turnId, model: current, parentToolCallId: caller }, users.get(actor) ?? agents.get(actor));
			item.type = "span";
			item.outcome = "pending";
			if (turn) trace.diagnostics.push({ message: "上一轮缺少结束事件", entity: turn.id });
			turns.set(actor, item);
			continue;
		}
		if (type === "assistant.turn_end") {
			if (turn && turnId === turn.attributes?.turnId) {
				finish(trace, turn, start, turn.outcome === "pending" ? "success" : turn.outcome, evidence(line, { turnId }));
				turns.delete(actor);
			} else trace.diagnostics.push({ message: "未找到对应的助手轮次", evidence: [location] });
			continue;
		}
		if (type === "abort" || type === "session.error") {
			const item = add("copilot." + type, type === "abort" ? "中止响应" : "会话错误",
				{ reason: data.reason, errorType: data.errorType, message: string(data.message), originatingMessageId: data.originatingMessageId }, parent);
			item.text = string(data.message) ?? string(data.reason);
			item.outcome = type === "abort" ? "cancelled" : "failed";
			if (turn && (!turnId || turnId === turn.attributes?.turnId)) turn.outcome = item.outcome;
			continue;
		}

		// 工具提议保留在助手记录里，只有执行事件才产生工具区间
		if (type === "assistant.message" || type === "assistant.usage") {
			const usage = type === "assistant.usage";
			const text = string(data.content);
			const requests = Array.isArray(data.toolRequests) ? data.toolRequests.map(tool => ({
				name: string(tool?.name), toolCallId: string(tool?.toolCallId) })) : undefined;
			const item = add(text ? "message.assistant" : "model", text ? "Copilot" : usage ? "模型用量" : requests?.length ? "请求工具" : "模型响应",
				{ content: text, toolRequests: requests, model: string(data.model) ?? turn?.attributes?.model ?? model,
					messageId: data.messageId, apiCallId: data.apiCallId, inputTokens: data.inputTokens,
					outputTokens: data.outputTokens, cacheReadTokens: data.cacheReadTokens }, parent);

			// 消息记录的是回放上下文增量，不能与接口用量混加，分块响应按调用 ID 去重
			for (const [field, metric] of [["inputTokens", "tokens.input"], ["outputTokens", "tokens.output"], ["cacheReadTokens", "tokens.cached"]] as const) {
				const value = data[field];
				if ((usage || field === "outputTokens") && typeof value === "number" && Number.isFinite(value) && value >= 0) {
					trace.measurements.push({ metric: usage ? metric : "copilot.contextOutput", value, unit: "token", mode: "delta", scope: entry.id, subject: id,
						deduplicationKey: string(data.apiCallId) ?? id, evidence: item.evidence });
				}
			}
			continue;
		}

		// 分别以执行、权限和子代理的原生标识配对，不能按最近出现的活动或行号配对
		const permission = type === "permission.requested" || type === "permission.completed";
		const agent = type === "subagent.started" || type === "subagent.completed" || type === "subagent.failed";
		if (!permission && !agent && type !== "tool.execution_start" && type !== "tool.execution_complete") continue;
		const key = permission ? requestId : toolCallId;
		const kind = permission ? "permission" : agent ? "agent" : "tool";
		const token = JSON.stringify([kind, agent ? "" : actor, key]);
		if (type === "tool.execution_start" || type === "permission.requested" || type === "subagent.started") {
			const name = string(data.toolName);
			const command = string(data.shellToolInfo?.displayCommand) ?? string(data.arguments?.command);
			const shell = !!data.shellToolInfo || /^(bash|powershell|shell|run_in_terminal|execute_command)$/i.test(name ?? "");
			const label = string(data.agentDisplayName) ?? string(data.agentName) ?? "子代理";
			const title = permission ? "权限 · " + (string(data.permissionRequest?.kind) ?? "请求")
				: agent ? label : (shell ? command : undefined) ?? string(data.toolTitle) ?? name ?? "工具";
			const fields = permission ? { requestId, permissionRequest: { kind: data.permissionRequest?.kind }, commandSummary: data.commandSummary }
				: agent ? { toolCallId, agentName: data.agentName, agentDisplayName: data.agentDisplayName, model: data.model, parentId: data.parentId }
				: { toolName: name, toolCallId, arguments: data.arguments, command, turnId };

			// 子代理启动数据中的 parentId 指向派发者，与外层事件前驱的含义不同
			const owner = string(data.parentId) ? "agent:" + data.parentId : "copilot";
			const source = agent ? turns.get(owner) ?? agents.get(owner) ?? users.get(owner) : parent;
			const item = add(!permission && !agent && shell ? "command" : kind, title, fields, source);
			item.type = "span";
			item.outcome = "pending";

			// 重叠且同键时没有唯一候选，保留两份开始证据并停止该键的自动关联
			if (!key || pending.has(token)) {
				trace.diagnostics.push({ message: "执行标识缺失或存在多个未完成的同名调用", entity: id });
				const previous = pending.get(token);
				if (previous) previous.outcome = "unknown";
				item.outcome = "unknown";
				if (key) pending.set(token, null);
			} else {
				pending.set(token, item);
				if (agent) {
					agents.set("call:" + key, item);
					if (agentId) {
						actors.set(actor, label);
						agents.set(actor, item);
					}
				}
			}
			continue;
		}

		// 优先显示面向界面的完整结果，保留模型摘要的原字段名以便核对
		const decision = string(data.result?.kind);
		const error = string(data.error?.message) ?? string(data.error);
		const content = string(data.result?.content);
		const detailedContent = string(data.result?.detailedContent);
		const exitCode = data.shellExecution?.exitCode;
		const fields = permission ? { requestId, toolCallId, result: { kind: decision } }
			: agent ? { toolCallId, cancelled: data.cancelled, error }
			: { toolCallId, success: data.success, result: data.result && { content, detailedContent },
				error: data.error && { message: error, code: data.error.code },
				shellExecution: data.shellExecution && { exitCode }, fileEdits: data.fileEdits };
		const ref = evidence(line, fields);
		let item = pending.get(token);
		if (item) {
			finish(trace, item, start, outcome(event), ref);
			pending.delete(token);
			if (agent && key) {
				agents.delete("call:" + key);
				if (agentId) agents.delete(actor);
			}
		} else {
			// 缺失开始事件的结果仍可排查，但不能伪造执行时长
			item = add(kind, permission ? "权限结果" : agent ? "子代理结果" : "工具结果", fields, parent);
			item.outcome = outcome(event);
			trace.diagnostics.push({ message: "未找到唯一的开始事件", entity: item.id });
		}
		item.text = [error, detailedContent ?? content].filter(Boolean).join("\n") || undefined;
		Object.assign(item.attributes!, { decision, exitCode, fileEdits: data.fileEdits });
		if (type === "tool.execution_complete") recordEdits(trace, files, item, data.fileEdits, ref);
	}

	if (!verified && !trace.diagnostics.length) trace.diagnostics.push({ message: "SDK 事件日志为空", severity: "error" });
	for (const [id, name] of actors) trace.actors.push({ id, name, role: id === "user" ? "user" : "agent" });
	yield trace;
}
