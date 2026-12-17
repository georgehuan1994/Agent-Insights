import { definePlugin, type Entity, type EntryPoint, type EvidenceRef, type PluginContext, type TraceBatch } from "@agent-insights/sdk";
import { catalog, history, string, type Segment } from "./catalog.js";

/** 同一次打开操作内共享的追踪数据 */
type Trace = Required<TraceBatch>;

/** 单线程关联索引，每个键保留所有候选 */
type Candidates = Map<string, Entity[]>;

/**
 * 将一个对象加入关联候选集合
 * @param index 当前线程的候选索引
 * @param key 原生关联键
 * @param entity 具有该键的活动
 */
function add(index: Candidates, key: string, entity: Entity) {
	const values = index.get(key) ?? [];
	values.push(entity);
	index.set(key, values);
}

/**
 * 将敏感原文替换为白名单投影，保留文件和行号
 * @param ref 原始行
 * @param projection 可公开的结构字段
 */
function project(ref: EvidenceRef, projection: unknown): EvidenceRef {
	return { ...ref, raw: JSON.stringify(projection), projected: true };
}

/**
 * 读取非负数值，缺失或无效时保留未知
 * @param value 时间、耗时或 Token 数
 */
function number(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 按写入顺序合并可展示的文本块
 * @param payload 原生消息或执行条目
 */
function message(payload: any) {
	if (typeof payload.content === "string") return payload.content;
	if (!Array.isArray(payload.content)) return "";
	const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
	return payload.content.map((block: any, i: number) => {
		if (kinds && kinds[i] !== "user.text" && payload.role === "user") return "";
		return /^(input_text|output_text|text)$/i.test(block?.type) ? string(block.text) : "";
	}).filter(Boolean).join("\n");
}

/**
 * 保留工具参数的原始文本，能解析时提供结构化值
 * @param input 函数调用 arguments 或自定义工具 input
 */
function args(input: unknown) {
	if (typeof input !== "string") return input;
	try {
		return JSON.parse(input);
	} catch {
		return input;
	}
}

/**
 * 解析执行条目的结果及原生计时，起点未知时不以日志写入时间补齐
 * @param payload 条目完成通知
 */
function execution(payload: any): Partial<Entity> {
	const item = payload.item;
	const start = number(payload.started_at_ms);
	const end = number(payload.completed_at_ms);
	const secs = number(item.duration?.secs);
	const duration = start !== undefined && end !== undefined && end >= start ? end - start
		: number(item.duration_ms) ?? (secs === undefined ? undefined : secs * 1000 + (number(item.duration.nanos) ?? 0) / 1e6);
	const status = string(item.status)?.toLowerCase();
	const outcome = status === "declined" || status === "denied" ? "denied" : status === "cancelled" ? "cancelled"
		: status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0) ? "failed"
		: status === "completed" || item.exit_code === 0 ? "success" : "unknown";
	return { type: "span", start, end, duration, outcome };
}

/**
 * 为每个变更路径记录一份可回溯版本，缺失的基线与修改后内容保持未知
 * @param trace 当前追踪
 * @param entity 文件执行条目
 * @param changes 按路径组织的变更映射
 * @param artifacts 已登记文件路径
 */
function revisions(trace: Trace, entity: Entity, changes: any, artifacts: Set<string>) {
	if (!changes || typeof changes !== "object") return;
	for (const [path, change] of Object.entries<any>(changes)) {
		if (!path || !change) continue;
		if (!artifacts.has(path)) {
			artifacts.add(path);
			trace.artifacts.push({ id: path, path });
		}
		const pointer = "/payload/item/changes/" + path.replace(/~/g, "~0").replace(/\//g, "~1");
		trace.revisions.push({
			id: entity.id + ":" + path, artifact: path, entity: entity.id, epoch: entity.sequence,
			before: change.type === "delete" ? change.content : undefined,
			after: change.type === "add" ? change.content : undefined,
			patch: string(change.unified_diff), active: entity.outcome === "success" ? true : undefined,
			evidence: [{ ...entity.evidence[0]!, pointer }]
		});
	}
}

/**
 * 在同一线程的有效历史内解析消息、工具、轮次和用量
 * @param trace 本次入口的追踪
 * @param segment 选定的物理日志
 * @param data 已核验的元数据和历史
 * @param artifacts 已登记文件路径
 * @param parent 已核实的直属父代理活动
 */
function parse(trace: Trace, segment: Segment, data: Awaited<ReturnType<typeof history>>, artifacts: Set<string>, parent?: Entity) {
	const { rows, header } = data;
	const thread = segment.thread;
	const meta = header.value.payload;
	const actor = string(meta.agent_path) ?? (parent ? "子代理" : "Codex");
	trace.actors.push({ id: thread, name: actor, role: meta.agent_role ?? "agent" });

	// 首条元数据含基础指令和工具声明，投影仅保留历史范围及来源
	const attributes = {
		thread, records: rows.length, physical: segment.physical, parent: meta.parent_thread_id,
		fork: meta.forked_from_id, history: meta.history_base, inheritedUntil: meta.subagent_history_start_ordinal,
		workspace: meta.cwd, version: meta.cli_version, originator: meta.originator, agent: actor
	};
	const root: Entity = {
		id: thread, actor: thread, type: "event", kind: parent ? "agent" : "session",
		title: actor + " · " + rows.length + " 条记录", sequence: trace.entities.length,
		attributes, evidence: [project(header.ref, attributes)]
	};
	trace.entities.push(root);
	if (parent) trace.relations.push({ from: parent.id, to: root.id, kind: "contains", confidence: "confirmed" });

	// 旧子代理可能把边界写到文件末尾之后，遇到明确的本线程活动时保留冲突提示
	let boundary = number(meta.subagent_history_start_ordinal) ?? 0;
	if (boundary && (boundary > rows.length || rows.some(row => row.value?.ordinal < boundary && row.value?.payload?.thread_id === thread))) {
		trace.diagnostics.push({ message: "继承边界与本地执行证据冲突", entity: root.id, evidence: root.evidence });
		boundary = 0;
	}

	const calls: Candidates = new Map();
	const results: Candidates = new Map();
	const pending = new Map<Entity, Set<string>>();
	const children: Candidates = new Map();
	const turns: Candidates = new Map();
	const open = new Set<string>();
	const roots = new Map<Entity, Set<string>>();
	const models = new Map<string, Entity>();
	const messages = new Map<string, Entity>();
	const owners = new Map<Entity, Entity>();
	const usage = new Map<string, Entity>();

	// 先检查轮次边界的唯一性，不以最后一条同名记录覆盖前面的状态
	const starts = new Map<string, number>();
	const ends = new Map<string, number>();
	for (const { value } of rows) {
		if (value?.ordinal < boundary || value?.type !== "event_msg") continue;
		const p = value.payload;
		if (!p?.turn_id || (p.thread_id && p.thread_id !== thread)) continue;
		const table = ["task_started", "turn_started"].includes(p.type) ? starts :
			["task_complete", "turn_complete", "turn_aborted"].includes(p.type) ? ends : undefined;
		if (table) table.set(p.turn_id, (table.get(p.turn_id) ?? 0) + 1);
	}

	let previous: Entity | undefined;
	for (const row of rows) {
		if (row === header || row.value?.ordinal < boundary) continue;
		const { value, ref } = row;
		const p = value?.payload ?? {};
		const event = value?.type === "event_msg" ? p.type : undefined;
		const item = event === "item_completed" && p.item;
		const response = value?.type === "response_item" ? p.type : undefined;
		const time = number(Date.parse(value?.timestamp));
		const explicit = string(p.turn_id) ?? string(p.internal_chat_message_metadata_passthrough?.turn_id);
		const turnId = explicit ?? (open.size === 1 ? open.values().next().value : undefined);
		const turn = turnId && starts.get(turnId) === 1 ? turns.get(turnId)?.[0] : undefined;
		const sequence = trace.entities.length;
		const id = thread + "/" + (value?.ordinal ?? ref.line ?? sequence);
		if (p.thread_id && p.thread_id !== thread) {
			trace.diagnostics.push({ entity: root.id, message: "跳过其他线程的记录", evidence: [project(ref, { thread: p.thread_id })] });
			continue;
		}

		// 归属关系按显式轮次或唯一活动轮次记录
		const emit = (kind: string, title: string, extra: Partial<Entity> = {}, owner = turn ?? root): Entity => {
			const entity: Entity = { id, sequence, actor: thread, type: "event", kind, title, start: time, evidence: [ref], ...extra };
			trace.entities.push(entity);
			owners.set(entity, owner);
			previous = entity;
			return entity;
		};
		const keys = (namespace: string, value: unknown) => string(value) ? [{ namespace: "codex." + namespace, scope: thread, value: String(value) }] : [];

		if (event === "task_started" || event === "turn_started") {
			const seconds = number(p.started_at);
			const entity = emit("turn", "轮次 " + (turns.size + 1), {
				type: "span", start: seconds === undefined ? time : seconds * 1000, outcome: "pending",
				attributes: { turn: explicit, rootTurn: p.root_turn_id, contextWindow: p.model_context_window }
			}, root);
			if (!explicit || starts.get(explicit) !== 1) trace.diagnostics.push({ entity: id, message: "轮次开始标识缺失或重复" });
			if (explicit) {
				add(turns, explicit, entity);
				open.add(explicit);
			}
			if (p.root_turn_id) roots.set(entity, new Set([p.root_turn_id]));
			continue;
		}
		if (turn && string(p.root_turn_id)) {
			const ids = roots.get(turn) ?? new Set<string>();
			ids.add(p.root_turn_id);
			roots.set(turn, ids);
		}
		if (["task_complete", "turn_complete", "turn_aborted"].includes(event)) {
			if (explicit) open.delete(explicit);
			if (!explicit || !turn || ends.get(explicit) !== 1) {
				emit("codex.turnEnd", "未配对的轮次结束", { evidence: [project(ref, { event, turn: explicit })] });
				trace.diagnostics.push({ message: "轮次结束记录缺少唯一匹配", entity: id });
				continue;
			}
			const seconds = number(p.completed_at);
			turn.end = seconds === undefined ? time : seconds * 1000;
			turn.duration = number(p.duration_ms) ?? (turn.start !== undefined && turn.end !== undefined ? number(turn.end - turn.start) : undefined);
			turn.outcome = event === "turn_aborted" ? "cancelled" : p.error ? "failed" : "success";
			turn.evidence.push(ref);
			continue;
		}
		if (value?.type === "turn_context" || value?.type === "dynamic_tools_updated") {
			const attributes = { model: p.model, cwd: p.cwd, approval: p.approval_policy, sandbox: p.sandbox_policy?.type,
				effort: p.effort, tools: Array.isArray(p.tools) ? p.tools.map((tool: any) => tool?.name) : undefined };
			if (turn && string(p.model)) turn.attributes!.model = p.model;
			emit("context", "上下文配置", { attributes, evidence: [project(ref, attributes)] });
			continue;
		}

		// 多个层次可能保存同一响应，按 response_id 合并来源，累计量和快照另计
		if (value?.type === "token_usage_record") {
			const responseId = string(p.response_id);
			const attributes = { model: p.model ?? turn?.attributes?.model, responseId, usage: p.usage,
				threadTotal: p.thread_token_usage?.total_tokens, turnTotal: p.turn_token_usage?.total_tokens };
			if (!responseId) {
				emit("codex.usage", "未标识响应的用量", { attributes });
				trace.diagnostics.push({ message: "缺少响应 ID，用量未计入增量", entity: id });
				continue;
			}
			const model = models.get(responseId);
			if (model) {
				model.evidence.push(ref);
				if (JSON.stringify(model.attributes?.usage) !== JSON.stringify(p.usage)) {
					trace.diagnostics.push({ entity: model.id, message: "同一响应出现冲突的用量读数，已排除" });
					usage.delete(responseId);
				}
				continue;
			}
			const entity = emit("model", attributes.model ?? "模型响应", { attributes });
			models.set(responseId, entity);
			usage.set(responseId, entity);
			continue;
		}
		if (event === "token_count") {
			const last = p.info?.last_token_usage;
			const entity = emit("context", "上下文读数", { attributes: { last, total: p.info?.total_token_usage, window: p.info?.model_context_window } });
			if (number(last?.total_tokens) !== undefined) trace.measurements.push({
				metric: "context.tokens", mode: "gauge", subject: entity.id, scope: thread, unit: "token", value: last.total_tokens, evidence: [ref]
			});
			continue;
		}
		if (value?.type === "compacted" || item?.type === "ContextCompaction") {
			const attributes = { window: p.window_id, previousWindow: p.previous_window_id, responseId: p.compaction_response_id,
				replacementCount: Array.isArray(p.replacement_history) ? p.replacement_history.length : undefined };
			const entity = emit(item ? "codex.compactionNotice" : "compaction", item ? "压缩完成通知" : "上下文压缩",
				{ attributes, evidence: [project(ref, attributes)], keys: keys("item", item?.id) });
			const model = models.get(p.compaction_response_id);
			if (model) trace.relations.push({ from: entity.id, to: model.id, kind: "uses", confidence: "confirmed" });
			continue;
		}

		// 只合并有共同消息 ID 或具备明确输入标记的相邻双写记录
		if (response === "message" || item?.type === "UserMessage" || item?.type === "AgentMessage") {
			const source = item || p;
			const role = item ? (item.type === "UserMessage" ? "user" : "assistant") : p.role;
			const body = message(source);
			if (!["user", "assistant"].includes(role) || !body || /^<(?:environment_context|permissions instructions|user_instructions|INSTRUCTIONS|developer_instructions)\b/i.test(body)
				|| body.startsWith("# AGENTS.md instructions")) {
				emit("context", "上下文消息", { evidence: [project(ref, { role })] });
				continue;
			}
			const key = string(source.id) && turn ? turn.id + "/" + role + "/" + source.id : undefined;
			// 两类记录均可能先落盘，只消耗另一类的候选
			const pair = key ? messages.get((item ? "response/" : "item/") + key) : undefined;
			const adjacent = item && role === "user" && previous?.kind === "message.user" && previous.attributes?.human
				&& turn && owners.get(previous) === turn && previous.evidence.length === 1 ? previous : undefined;
			const match = pair ?? adjacent;
			const ids = [...keys("message", source.id), ...(item ? keys("item", item.id) : [])];
			if (match && match.text === body && match.evidence.length === 1) {
				match.evidence.push(ref);
				if (item) match.keys = ids;
			} else {
				const entity = emit("message." + role, role === "user" ? "用户" : "助手", {
					text: body, keys: ids, attributes: { phase: source.phase, human: !item && p.internal_chat_message_metadata_passthrough?.content_item_kinds?.includes("user.text") },
					evidence: !item && role === "user" ? [project(ref, { role, text: body })] : [ref]
				});
				if (key) messages.set((item ? "item/" : "response/") + key, entity);
			}
			continue;
		}
		if (["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"].includes(response)) {
			const result = response.endsWith("_output");
			const evidence = p.encrypted_content ? [project(ref, { type: response, name: p.name, call_id: p.call_id,
				arguments: p.arguments, input: p.input, output: p.output })] : [ref];
			const entity = result ? emit("tool.result", "工具返回", { attributes: { output: p.output }, evidence })
				: emit("tool", string(p.name) ?? "工具调用", { type: "span", outcome: "pending", keys: keys("tool", p.call_id), evidence,
					attributes: { input: args(p.arguments ?? p.input), callId: p.call_id, protocol: response } });
			if (string(p.call_id)) {
				const key = response.replace(/_output$/, "") + "/" + p.call_id;
				add(result ? results : calls, key, entity);
				if (turn) {
					const active = pending.get(turn) ?? new Set<string>();
					if (result) for (const request of calls.get(key) ?? []) active.delete(request.id);
					else active.add(id);
					pending.set(turn, active);
				}
			} else trace.diagnostics.push({ message: "工具记录缺少调用 ID", entity: id });
			continue;
		}
		if (item) {
			const ids = keys("item", item.id);
			if (item.type === "SubAgentActivity") {
				const entity = emit("agent", [item.agent_path ?? "子代理", item.kind].join(" · "), {
					keys: ids, attributes: { thread: item.agent_thread_id, activity: item.kind }
				});
				if (string(item.agent_thread_id)) add(children, item.agent_thread_id, entity);
			} else if (item.type === "CommandExecution" || item.type === "FileChange" || item.type === "McpToolCall" || item.type === "CollabAgentToolCall") {
				const file = item.type === "FileChange";
				const command = item.type === "CommandExecution";
				const paths = Object.keys(item.changes ?? {});
				const title = command ? (Array.isArray(item.command) ? item.command.join(" ") : string(item.command)) :
					file ? "文件变更 · " + paths.join(", ") : item.tool ?? item.type;
				const entity = emit(file ? "file" : command ? "command" : "codex.execution", String(title || item.type).slice(0, 180), {
					...execution(p), keys: ids, attributes: {
						command: command ? title : undefined, exitCode: item.exit_code, output: item.aggregated_output ?? item.result,
						cwd: item.cwd, path: paths[0], changes: item.changes, input: item.arguments, itemId: item.id
					}
				});
				if (file) revisions(trace, entity, item.changes, artifacts);

				// 执行项 ID 与调用 ID 是不同标识，不能按时间重叠或命令文本配对
				const candidates = turn && pending.get(turn);
				if (candidates?.size) trace.diagnostics.push({ message: "执行条目没有直接调用键，保留同期候选", entity: id, candidates: [...candidates], severity: "info" });
			} else {
				emit(/approval|permission/i.test(item.type) ? "permission" : "codex.item", string(item.type) ?? "执行条目", {
					evidence: [project(ref, { id: item.id, type: item.type, status: item.status })], keys: ids
				});
			}
			continue;
		}
		const label = string(event) ?? string(response) ?? string(value?.type) ?? "无效记录";
		emit(/approval|permission/i.test(label) ? "permission" : "codex.record", label, {
			evidence: [project(ref, { type: value?.type, event: label, ordinal: value?.ordinal })]
		});
	}

	// 在完整片段内检查唯一性，晚到的重复声明同样会使配对失效
	for (const [key, outputs] of results) {
		const candidates = calls.get(key) ?? [];
		const call = candidates[0];
		const owner = call && owners.get(call);
		if (!call || candidates.length !== 1 || owner === root || outputs.some(output => output.sequence <= call.sequence || owners.get(output) !== owner)) {
			for (const output of outputs) trace.diagnostics.push({ entity: output.id, message: "工具返回缺少同轮唯一调用", candidates: candidates.map(e => e.id) });
			continue;
		}
		for (const output of outputs) {
			owners.set(output, call);
			call.evidence.push(...output.evidence);
			call.end = output.start;
		}
		call.attributes!.output = outputs.length === 1 ? outputs[0]!.attributes?.output : outputs.map(output => output.attributes?.output);
		call.outcome = "unknown";
	}
	for (const [entity, owner] of owners) trace.relations.push({ from: owner.id, to: entity.id, kind: "contains", confidence: "confirmed" });
	for (const [turn, ids] of roots) {
		if (ids.size === 1) turn.attributes!.rootTurn = ids.values().next().value;
		else trace.diagnostics.push({ message: "同一轮次出现多个根轮次", entity: turn.id });
	}
	for (const [responseId, model] of usage) {
		const tokens = model.attributes?.usage as Record<string, number> | undefined;
		for (const [key, metric] of [["input_tokens", "tokens.input"], ["output_tokens", "tokens.output"], ["cached_input_tokens", "tokens.cached"]] as const) {
			const value = number(tokens?.[key]);
			if (value !== undefined) trace.measurements.push({ metric, subject: model.id, value, mode: "delta", unit: "token", scope: thread,
				deduplicationKey: thread + "/" + responseId + "/" + metric, evidence: model.evidence });
		}
	}
	return { children, root, turns };
}

/**
 * 递归打开已核对父子身份的活跃分支，交互通知本身不代表派生
 * @param ctx 插件资源服务
 * @param entry 用户选择的物理日志
 */
async function* open(ctx: PluginContext, entry: EntryPoint) {
	const index = await catalog(ctx, false);
	const segment = index.files.get(entry.id);
	if (!segment || segment.key !== entry.resource) throw new Error("入口已失效或存在多个物理候选");
	const trace: Trace = { actors: [], entities: [], relations: [], diagnostics: [], measurements: [], artifacts: [], revisions: [] };
	const artifacts = new Set<string>();
	const visited = new Map<string, Entity>();
	const top: Candidates = new Map();

	/**
	 * 将一个线程及可验证的子线程附加到追踪
	 * @param file 物理文件
	 * @param parent 上级线程的执行主体
	 * @param activity 上级线程中的派发活动
	 */
	async function visit(file: Segment, parent?: Entity, activity?: Entity) {
		ctx.signal.throwIfAborted();
		const data = await history(ctx, index.files, file);
		if (parent && data.header.value.payload.parent_thread_id !== parent.id) return;
		const { children, root, turns } = parse(trace, file, data, artifacts, activity);
		if (!parent) {
			for (const [id, group] of turns) top.set(id, group);
		} else {
			// 恢复同一个代理时根轮次可能改变，关系只作用于有明确归属的本轮
			for (const group of turns.values()) for (const turn of group) {
				const key = string(turn.attributes?.rootTurn);
				const sources = key ? top.get(key) : undefined;
				if (sources?.length === 1) trace.relations.push({ from: sources[0]!.id, to: turn.id, kind: "delegates", confidence: "confirmed" });
			}
		}
		visited.set(file.thread, root);
		for (const [peer, events] of children) {
			const start = events.find(event => event.attributes?.activity === "started");
			if (start && !visited.has(peer)) {
				const session = index.sessions.get(peer);
				const child = session?.preferred && index.files.get(session.preferred);
				try {
					if (child) await visit(child, root, start);
				} catch {
					ctx.signal.throwIfAborted();
				}
				if (!visited.has(peer)) trace.diagnostics.push({ message: "子代理日志缺失、冲突或父级不匹配", entity: start.id });
			}
			const target = visited.get(peer);
			if (target) for (const event of events) trace.relations.push({ from: event.id, to: target.id, kind: "references", confidence: "confirmed" });
		}
	}
	await visit(segment);
	yield trace;
}

export default definePlugin({
	id: "codex", name: "Codex", apiVersion: 1, version: "1.0.0",
	provides: ["codex.session", "codex.tool", "codex.item", "codex.message"],
	source: {
		/**
		 * 按线程展示全部物理入口
		 * @param ctx 插件资源服务
		 */
		async *discover(ctx) {
			yield* (await catalog(ctx, true)).sessions.values();
		},
		open
	},
	contributes: {
		fields: [
			{ id: "model", type: "string", title: "模型", searchable: true },
			{ id: "exitCode", type: "integer", title: "退出码", sortable: true },
			{ id: "command", type: "string", title: "命令", searchable: true },
			{ id: "rootTurn", type: "string", title: "根轮次" },
			{ id: "approval", type: "string", title: "审批策略" },
			{ id: "sandbox", type: "string", title: "沙箱" }
		],
		tracks: [{ id: "commands", title: "命令执行", type: "span", kind: "command" }],
		columns: [{ id: "exit", field: "exitCode", title: "退出码" }],
		inspectors: [{ id: "policy", type: "properties", title: "执行环境", fields: ["rootTurn", "approval", "sandbox"] }],
		metrics: [
			{ id: "tokens.input", title: "输入", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.output", title: "输出", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.cached", title: "缓存命中", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "context.tokens", title: "上下文读数", unit: "token", aggregation: "last", mode: "gauge" }
		]
	}
});
