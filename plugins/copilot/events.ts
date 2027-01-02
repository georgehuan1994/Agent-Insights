import { sdkFacts } from "./sdk-facts.js";
import { messages } from "./semantics.js";
import { localized, phrase } from "./translations.js";
import type { IEntity, IEntryPoint, IEvidenceRef, IPluginContext, ISourceLine } from "@agent-insights/sdk";
import { argumentsOf, visible } from "./sdk-display.js";
import { privateImage, rememberAsset, sdkImages, type ISdkImages } from "./images.js";

import { displayFields, type TTrace } from "./facts.js";

/** 已校验外层结构的 SDK 事件，具体字段按事件种类读取 */
interface IEvent {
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
	const ms = typeof value === "string" && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? Date.parse(value) : NaN;
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 保留有效 Token 读数，区分零消耗和未报告
 * @param value 模型接口或消息报告的读数
 */
function tokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 保留原始记录中的补充字段和物理位置，避免用活动摘要替换证据
 * @param line 当前物理行
 */
function evidence(line: ISourceLine): IEvidenceRef {
	const raw = JSON.stringify(argumentsOf(line.value));
	return { ...line.ref, projected: true, raw, ...(raw.includes("〔内容已遮盖〕") && { masked: true }) };
}

/**
 * 保留完成事件的时间和结果，时间倒退时不生成负耗时
 * @param trace 当前会话的追踪
 * @param item 已打开的区间
 * @param end 结束时间，单位为毫秒
 * @param outcome 本次执行的明确结果
 * @param event 与起点配对的完成事件
 * @param ref 完成事件的来源
 */
function finish(trace: TTrace, item: IEntity, end: number | undefined, outcome: IEntity["status"], event: IEvent, ref: IEvidenceRef) {
	item.evidence.push(ref);
	if (outcome) item.status = outcome;
	Object.assign(item.attributes!, { endSourceType: event.type, endEventId: event.id });
	if (item.start !== undefined && end !== undefined && end < item.start) {
		trace.diagnostics.push({ ...localized("message", "completionPrecedesStartDurationUnknown"), entity: item.id, evidence: [ref] });
	} else if (end !== undefined) item.end = end;
}

/**
 * 按权限决定、取消原因和实际进程退出码判定完成状态
 * @param event 工具、子代理或权限请求的结束事件
 */
function outcome(event: IEvent): NonNullable<IEntity["status"]> {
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
function recordEdits(trace: TTrace, files: Set<string>, item: IEntity, edits: unknown, ref: IEvidenceRef) {
	if (!Array.isArray(edits)) return;
	for (const [i, edit] of edits.entries()) {
		const path = string(edit?.path);
		if (!path || path.includes("〔内容已遮盖〕")) continue;
		if (!files.has(path)) {
			files.add(path);
			trace.artifacts.push({ id: path, path });
		}

		// SDK 只保证路径和操作类型，不用当前磁盘内容补齐历史版本
		trace.revisions.push({ kind: "change", id: item.id + ":" + i, artifact: path, entity: item.id, ...(ref.line !== undefined && { epoch: ref.line }),
			evidence: [{ ...ref, pointer: "/data/fileEdits/" + i }] });
	}
}

/**
 * 从已核验的 SDK 会话中还原轮次、消息、并行工具和权限请求
 * @param ctx 当前快照的只读资源服务
 * @param entry 由会话目录枚举得到的日志入口
 */
export async function open(ctx: IPluginContext, entry: IEntryPoint): Promise<TTrace> {
	const path = await ctx.files.resolve(entry);
	const trace: TTrace = { actors: [], entities: [], references: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const seen = new Set<string>();
	const files = new Set<string>();
	const actors = new Map<string, string>();
	const users = new Map<string, IEntity>();
	const turns = new Map<string, IEntity>();
	const agents = new Map<string, IEntity>();
	const pending = new Map<string, IEntity | null>();
	const images: ISdkImages = { assets: new Map(), deferred: [] };
	let model: string | undefined;
	let verified = false;
	let segment = entry.id;

	/**
	 * 按派发时登记的标识解除关联，结束记录可能省略代理标识
	 * @param item 已结束或无法唯一识别的派发活动
	 * @param key 派发调用标识
	 */
	function releaseAgent(item: IEntity, key: string) {
		// 只移除本次派发的引用，避免覆盖之后复用代理标识的其他任务
		for (const alias of ["call:" + key, item.actor]) {
			if (!alias || agents.get(alias) !== item) continue;
			agents.delete(alias);
			users.delete(alias);

			// 派发已结束时，缺少轮次结束记录也不能沿用旧轮次或借派发时间补齐耗时
			const turn = turns.get(alias);
			if (turn?.status === "pending") turn.status = "unknown";
			turns.delete(alias);
		}
	}

	for await (const line of ctx.jsonl(path)) {
		const event: IEvent = line.value;
		const { raw: _raw, ...location } = line.ref;

		// 发现与打开之间文件可能被替换，遇到另一个会话的头部时停止读取
		if (!verified || event?.type === "session.start") {
			if (verified || event?.type !== "session.start" || event.data?.sessionId !== entry.id) {
				trace.diagnostics.push({ ...localized("message", "duplicateOrMismatchedSdkSessionHeader"), severity: "error", evidence: [location] });
				break;
			}
			verified = true;
		}
		if (!string(event?.id) || !string(event.type) || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
			trace.diagnostics.push({ ...localized("message", "sdkEventLacksAnIdType"), evidence: [location] });
			continue;
		}
		if (seen.has(event.id)) {
			trace.diagnostics.push({ ...localized("message", "duplicateSdkEventIdSkipped"), evidence: [location] });
			continue;
		}
		seen.add(event.id);

		// parentId 表示事件日志的前驱，各代理的对话和执行归属单独维护
		const { id, type, data } = event;
		const image = ctx.image && !privateImage(event) && !privateImage(data) ? ctx.image : undefined;
		if (image && type === "session.binary_asset") rememberAsset(images.assets, data, location);
		const start = time(event.occurredAt) ?? time(event.timestamp);
		const caller = string(data.parentToolCallId);
		const agentId = string(event.agentId);
		const actor = agentId ? "agent:" + agentId : caller ? "call:" + caller : "copilot";
		const turn = turns.get(actor);
		const turnId = string(data.turnId);
		const toolCallId = string(data.toolCallId);
		const requestId = string(data.requestId);
		const parent = turn ?? users.get(actor) ?? agents.get(actor);

		/**
		 * 添加当前事件对应的活动，保留稳定 ID 及物理顺序
		 * @param kind 工作台活动类别
		 * @param title 展示标题
		 * @param fields 选取的 SDK 证据字段
		 * @param owner 从当前执行上下文确定的上级
		 */
		function add(kind: string, title: string | Pick<IEntity, "label">, fields: Record<string, unknown>, owner?: IEntity): IEntity {
			// 仅登记已识别事件的执行者，不从未知载荷中的同名字段推断身份
			const label = agents.get(actor)?.label;
			if (!actors.has(actor)) actors.set(actor, label && "raw" in label ? label.raw : agentId ?? "Copilot");

			// 消息正文单独渲染，避免再将全文复制到属性表和检索字段
			const { content, ...attributes } = fields;
			const text = string(content);
			const item: IEntity = { scope: { stream: actor, segment, history: "current" }, id, type: "event", kind, ...(typeof title === "string" ? { label: { raw: title } } : title), sequence: line.ref.line!, ...(start !== undefined && { start }), actor,
				...(text !== undefined && { text }), attributes: displayFields({ sourceType: type, eventId: id, agentId, parentToolCallId: caller, ...attributes }), evidence: [evidence(line)] };
			if (kind === "message.user" && actor !== "copilot") item.message = { speaker: "user", stage: "delegatedInput" };
			trace.entities.push(item);
			if (owner) trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
			return item;
		}

		// 目录只看文件前缀，回放逐项保留后续改名，不将标题当作新的用户消息
		if (type === "session.title_changed") {
			const item = add("copilot.session.title_changed", localized("label", "sessionTitleChanged"), { title: visible(data.title) });
			item.type = "observation";
			continue;
		}
		if (type === "session.start" || type === "session.resume" || type === "session.model_change") {
			const previous = model;
			const selectedModel = visible(data.selectedModel);
			const newModel = visible(data.newModel);
			const cwd = visible(data.context?.cwd);
			model = newModel ?? selectedModel ?? model;
			const item = add("copilot." + type, localized("label", type === "session.start" ? "sessionStarted" : type === "session.resume" ? "resumeSession" : "switchModel"),
				{ sessionId: string(data.sessionId), producer: visible(data.producer), copilotVersion: visible(data.copilotVersion),
					version: typeof data.version === "number" ? data.version : visible(data.version),
					context: cwd ? { cwd } : undefined, selectedModel, newModel,
					continuePendingWork: typeof data.continuePendingWork === "boolean" ? data.continuePendingWork : undefined,
					sessionWasActive: typeof data.sessionWasActive === "boolean" ? data.sessionWasActive : undefined });
			item.type = "observation";

			// 历史模型来自此前记录，仅作为展示说明，不能写入当前行的原始证据
			if (type === "session.model_change") item.attributes!.previousModel = previous;
			if (cwd) item.attributes!.cwd = cwd;

			// 冷恢复中断旧配对，保留实际结果未知的事实，不用恢复时间代替结束时间
			if (type === "session.resume" && !item.attributes!.continuePendingWork && !item.attributes!.sessionWasActive) {
				segment = JSON.stringify([entry.id, item.id]);
				item.scope.segment = segment;
				for (const active of [...turns.values(), ...pending.values()]) {
					if (active?.status !== "pending") continue;
					active.status = "unknown";
					trace.diagnostics.push({ ...localized("message", "missingCompletionBeforeResume"), entity: active.id, evidence: item.evidence });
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
			const item = add("message.user", localized("label", "user"), { content: visible(data.content), messageId: string(data.messageId),
				delivery: string(data.delivery) }, steering ? parent : agents.get(actor));
			item.actor = "user";

			// SDK 通过来源字段标记技能自动注入的隐藏输入
			if (!string(data.source)?.startsWith("skill-")) sdkImages(image, images, item.id, location, data);
			actors.set("user", "用户");
			if (!steering) {
				users.set(actor, item);
				turns.delete(actor);
			}
			continue;
		}

		// 同一份 VS Code 迁移日志内多次出现 turnId 为 0 的轮次，逐次匹配起止事件
		if (type === "assistant.turn_start") {
			const current = visible(data.model) ?? model;
			const item = add("turn", current ?? localized("label", "assistantTurn"), { turnId, model: visible(data.model), parentToolCallId: caller }, users.get(actor) ?? agents.get(actor));
			item.attributes!.model = current;
			item.type = "span";
			item.status = "pending";
			if (turn) trace.diagnostics.push({ evidence: [], ...localized("message", "previousTurnLacksAnEndEvent"), entity: turn.id });
			turns.set(actor, item);
			continue;
		}
		if (type === "assistant.turn_end") {
			if (turn && turnId === turn.attributes?.turnId) {
				finish(trace, turn, start, turn.status === "pending" ? "success" : turn.status, event, evidence(line));
				turns.delete(actor);
			} else {
				// 轮次号不匹配时，不能挂到碰巧仍在进行中的另一轮
				const item = add("copilot.turnEnd", localized("label", "unmatchedTurnEnd"), { turnId }, agents.get(actor));
				trace.diagnostics.push({ ...localized("message", "noMatchingAssistantTurn"), entity: id, evidence: item.evidence });
			}
			continue;
		}
		if (type === "abort" || type === "session.error") {
			const item = add("copilot." + type, localized("label", type === "abort" ? "abortResponse" : "sessionError"),
				{ turnId, reason: visible(data.reason), errorType: visible(data.errorType), message: visible(data.message),
					originatingMessageId: string(data.originatingMessageId) }, turn && turnId && turnId !== turn.attributes?.turnId ? agents.get(actor) : parent);
			const message = visible(data.message) ?? visible(data.reason);
			if (message !== undefined) item.text = message;
			item.status = type === "abort" ? "cancelled" : "failed";
			if (turn && (!turnId || turnId === turn.attributes?.turnId)) turn.status = item.status;
			continue;
		}

		// 工具提议保留在助手记录里，只有执行事件才产生工具区间
		if (type === "assistant.message" || type === "assistant.usage") {
			const usage = type === "assistant.usage";
			const text = usage ? undefined : visible(data.content);
			const requests = !usage && Array.isArray(data.toolRequests) ? data.toolRequests.map(tool => displayFields({
				name: visible(tool?.name), toolCallId: string(tool?.toolCallId), arguments: argumentsOf(tool?.arguments) })) : undefined;

			// 纯图片答复也保留一条助手发言，避免归入折叠的模型活动
			const message = !usage && sdkImages(image, images, id, location, data) || text;
			const item = add(message ? "message.assistant" : "model", message ? "Copilot" : localized("label", usage ? "modelUsage" : requests?.length ? "requestedTools" : "modelResponse"),
				{ content: text, toolRequests: requests, model: visible(data.model), messageId: string(data.messageId),
					apiCallId: string(data.apiCallId), inputTokens: tokens(data.inputTokens), outputTokens: tokens(data.outputTokens),
					cacheReadTokens: tokens(data.cacheReadTokens) }, parent);
			item.attributes!.model ??= turn?.attributes?.model ?? model;
			if (usage && tokens(data.totalTokens) !== undefined) item.attributes!.tokenTotal = data.totalTokens;

			// 不同执行者可能复用同一个调用键，分块更正仅在当前会话的同一执行流内生效
			const scope = actor === "copilot" ? entry.id : JSON.stringify([entry.id, actor]);
			const at = start === undefined ? undefined : { clock: "unix", ms: start };
			if (usage && tokens(data.totalTokens) !== undefined && tokens(data.inputTokens) === undefined && tokens(data.outputTokens) === undefined) {
				trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric: "tokens.total", value: data.totalTokens, unit: "token", mode: "delta", scope,
					subject: id, ...(at && { at }), deduplicationKey: string(data.apiCallId) ?? id, evidence: item.evidence });
			}

			// 消息记录的是回放上下文增量，不能与接口用量混加，分块响应按调用 ID 去重
			for (const [field, metric] of [["inputTokens", "tokens.input"], ["outputTokens", "tokens.output"], ["cacheReadTokens", "tokens.cached"]] as const) {
				const value = item.attributes![field];
				if ((usage || field === "outputTokens") && typeof value === "number") {
					trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric: usage ? metric : "copilot.contextOutput", value, unit: "token", mode: "delta", scope, subject: id, ...(at && { at }),
						deduplicationKey: string(data.apiCallId) ?? id, evidence: item.evidence });
				}
			}
			continue;
		}

		// 分别以执行、权限和子代理的原生标识配对，不能按最近出现的活动或行号配对
		let kind: "permission" | "agent" | "tool";
		if (type === "permission.requested" || type === "permission.completed") kind = "permission";
		else if (type === "subagent.started" || type === "subagent.completed" || type === "subagent.failed") kind = "agent";
		else if (type === "tool.execution_start" || type === "tool.execution_complete") kind = "tool";
		else {
			// 未核实的事件仅在证据中展示原始字段，不能从同名参数推断工具执行关系
			const sourceType = /^[a-z][\w.:-]{0,127}$/i.test(type) ? type : undefined;
			trace.entities.push({ scope: { stream: "copilot", segment: entry.id, history: "current" }, id, kind: "copilot.record", type: "observation", ...localized("label", "unknownSdkEvent"),
				sequence: line.ref.line!, attributes: displayFields({ sourceType, ...localized("explanation", "onlyTheRecognizedTypeAndLog") }),
				evidence: [evidence(line)] });
			continue;
		}
		const key = kind === "permission" ? requestId : toolCallId;
		const token = JSON.stringify([kind, kind === "agent" ? "" : actor, key]);
		if (type === "tool.execution_start" || type === "permission.requested" || type === "subagent.started") {
			let item: IEntity;
			let agentLabel: string | undefined;
			if (kind === "permission") {
				const request = data.permissionRequest;
				const permissionKind = visible(request?.kind);
				const title = permissionKind ? { label: { message: phrase("permissionKind", { kind: permissionKind }) } }
					: localized("label", "permissionRequest");
				item = add(kind, title, { requestId, toolCallId, permissionKind, commandSummary: visible(data.commandSummary),
					permissionRequest: displayFields({ kind: permissionKind, path: visible(request?.path), fileName: visible(request?.fileName) }) }, parent);
			} else if (kind === "agent") {
				// 子代理启动数据中的 parentId 指向派发者，与外层事件前驱的含义不同
				const parentId = string(data.parentId);
				const owner = parentId ? "agent:" + parentId : "copilot";
				const agentName = visible(data.agentName), agentDisplayName = visible(data.agentDisplayName);
				agentLabel = agentDisplayName ?? agentName;
				item = add(kind, agentLabel ?? localized("label", "subagent"), { toolCallId, agentName, agentDisplayName,
					model: visible(data.model), parentId }, turns.get(owner) ?? agents.get(owner) ?? users.get(owner));
			} else {
				const name = visible(data.toolName);
				const displayCommand = visible(data.shellToolInfo?.displayCommand);
				const command = visible(data.arguments?.command) ?? displayCommand;
				const shell = !!data.shellToolInfo || /^(bash|powershell|shell|run_in_terminal|execute_command)$/i.test(name ?? "");
				const title = (shell ? command : undefined) ?? visible(data.toolTitle) ?? name ?? localized("label", "tool");
				item = add(shell ? "command" : kind, title, { toolName: name, toolCallId, arguments: argumentsOf(data.arguments),
					command, displayCommand, turnId }, parent);
			}
			item.type = "span";
			item.status = "pending";

			// 重叠且同键时没有唯一候选，保留两份开始证据并停止该键的自动关联
			if (!key || pending.has(token)) {
				trace.diagnostics.push({ evidence: [], ...localized("message", "missingExecutionIdOrMultiplePending"), entity: id });
				const previous = pending.get(token);
				if (previous) previous.status = "unknown";
				if (kind === "agent" && previous && key) releaseAgent(previous, key);
				item.status = "unknown";
				if (key) pending.set(token, null);
			} else {
				pending.set(token, item);
				if (kind === "agent") {
					agents.set("call:" + key, item);
					if (agentId) {
						actors.set(actor, agentLabel ?? agentId);
						agents.set(actor, item);
					}
				}
			}
			continue;
		}

		// 两端都给出代理标识时必须一致，冲突结果单列并保留待配对的起点
		const candidate = pending.get(token);
		const startedBy = string(candidate?.attributes?.agentId);
		const conflict = kind === "agent" && agentId && startedBy && agentId !== startedBy;
		const matched = conflict ? undefined : candidate;
		const ref = evidence(line);
		const error = visible(data.error?.message) ?? visible(data.error);
		const errorCode = visible(data.error?.code);
		const cancelled = typeof data.cancelled === "boolean" ? data.cancelled : undefined;
		let item: IEntity;
		let output = error;
		if (kind === "permission") {
			const decision = visible(data.result?.kind);
			item = matched ?? add(kind, localized("label", "permissionResult"), { requestId, toolCallId,
				result: displayFields({ kind: decision }) }, parent);
			item.attributes!.decision = decision;
			item.attributes!.toolCallId ??= toolCallId;
		} else if (kind === "agent") {
			item = matched ?? add(kind, localized("label", "subagentResult"), { toolCallId, cancelled, error }, conflict ? undefined : parent);
		} else {
			// 仅工具完成事件能报告进程退出、文件修改和输出图片
			const content = visible(data.result?.content);
			const detailedContent = visible(data.result?.detailedContent);
			const exitCode = Number.isSafeInteger(data.shellExecution?.exitCode) ? data.shellExecution.exitCode : undefined;
			output = [error, detailedContent ?? content].filter(Boolean).join("\n");

			// 数组保留原始位置，防止路径缺失时其余文件的证据错位
			const fileEdits = Array.isArray(data.fileEdits) ? data.fileEdits.map(edit => displayFields({
				path: visible(edit?.path), kind: visible(edit?.kind), type: visible(edit?.type)
			})) : undefined;
			item = matched ?? add(kind, localized("label", "toolResult"), { toolCallId,
				success: typeof data.success === "boolean" ? data.success : undefined, result: data.result && displayFields({ content, detailedContent }),
				error: data.error && displayFields({ message: error, code: errorCode }),
				shellExecution: data.shellExecution && displayFields({ exitCode }) }, parent);
			Object.assign(item.attributes!, { exitCode, fileEdits });
			recordEdits(trace, files, item, fileEdits, ref);
			if (data.result) sdkImages(image, images, item.id, location, data.result, true);
		}

		// 只有唯一配对才关闭区间，单列的结果仍保留状态和来源
		const status = outcome(event);
		if (matched) {
			finish(trace, item, start, status, event, ref);
			pending.delete(token);
			if (kind === "agent" && key) releaseAgent(item, key);
		} else {
			item.status = status;
			trace.diagnostics.push({ evidence: [], ...localized("message", conflict ? "subagentStartAndEndIdsDiffer" : "noUniqueMatchingStartEvent"), entity: item.id });
		}
		if (output) item.text = output;
		else delete item.text;
		Object.assign(item.attributes!, { errorCode, cancelled });
	}

	// 资产可能晚于使用它的消息写入，读取完整事件流后再逐条登记
	for (const publish of images.deferred) publish();

	// 先核对完整区间及冷恢复边界，最后生成活动摘要和用途说明
	if (!verified && !trace.diagnostics.length) trace.diagnostics.push({ evidence: [], ...localized("message", "emptySdkEventLog"), severity: "error" });
	for (const [id, name] of actors) trace.actors.push({ id, name, ...(id === "user" && { nameMessage: { key: "user" } }), role: id === "user" ? "user" : "agent" });
	ctx.signal.throwIfAborted();
	messages(trace);
	sdkFacts(trace);
	return trace;
}
