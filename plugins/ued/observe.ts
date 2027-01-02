import { localized } from "./translations.js";
import type { IEntity, IEvidenceRef, IPluginContext, ITraceBatch } from "@agent-insights/sdk";
import { patch } from "./changes.js";
import { attributes, fields, identifier, type TFields } from "./payload.js";
import { parseProtocol, type TFrame, type TFrameImages } from "./protocol.js";

/** 包含可检查协议正文的帧 */
type TMessage = Exclude<TFrame, {
	/** 无法还原正文的帧 */
	type: "Gap";
}>;

/**
 * 生成带来源的 ACP 投影，保留更正前的响应方法
 * @param file 已读取的窗口日志版本
 * @param frame 协议帧
 */
function evidence(file: IEvidenceRef, frame: TFrame): IEvidenceRef {
	const { line, offset, masked, ...body } = frame;
	return { ...file, line, offset, projected: true, masked, raw: JSON.stringify(body) };
}

/**
 * 根据明确区间区分历史重放、恢复和实时交互
 * @param frame 有效协议帧
 */
function phase(frame: TMessage): NonNullable<IEntity["phase"]> {
	switch (frame.phase) {
		case "load": return "replay";
		case "resume": return "restore";
		case "prompt": return "live";
		default: return "unknown";
	}
}

/**
 * 只按明确状态或权限选择推定观察结果
 * @param status 工具状态
 * @param reply 反向应答
 */
function outcome(status: unknown, reply?: TFrame): NonNullable<IEntity["status"]> {
	if (reply?.type === "Response") {
		if (reply.kind === "error") return "failed";
		const selected = fields(reply.data.outcome);
		if (selected.outcome === "cancelled" || reply.data.stopReason === "cancelled") return "cancelled";
		if (String(selected.optionId).startsWith("reject")) return "denied";
		return "success";
	}
	if (status === "completed") return "success";
	if (status === "failed") return "failed";
	if (status === "pending" || status === "in_progress") return "pending";
	return "unknown";
}

/**
 * 提取 ACP 文本内容，拼接分块时保留原始空白
 * @param value 提示数组、单一内容块或工具的内容列表
 */
function text(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(text).join("") || undefined;
	const item = fields(value);
	return typeof item.text === "string" ? item.text : item.content ? text(item.content) : undefined;
}

/**
 * 按最新一条通知补全工具的状态和输入输出，保留旧通知的证据
 * @param entity 工具展示
 * @param update 声明或增量
 */
function updateTool(entity: IEntity, update: TFields): void {
	const attrs = entity.attributes!;
	const meta = fields(fields(update._meta).claudeCode);
	const title = update.title ?? meta.toolName ?? update.name;
	if (typeof title === "string") entity.label = { raw: title };
	if (update.status) entity.status = outcome(update.status);
	// 更新只覆盖本帧明确提供的值，缺失字段沿用之前的卡片内容
	Object.assign(attrs, attributes({
		status: update.status ?? undefined, input: update.rawInput ?? undefined,
		output: update.rawOutput ?? meta.toolResponse ?? text(update.content),
		toolName: meta.toolName ?? update.name ?? undefined, toolKind: update.kind ?? undefined,
		toolTitle: update.title ?? undefined, command: fields(update.rawInput).command ?? undefined,
		path: fields(meta.toolResponse).filePath ?? fields(update.rawInput).file_path ?? undefined,
	}));
	if (Array.isArray(update.locations)) attrs.locations = update.locations.map(location => {
		const { path, line } = fields(location);
		return attributes({ path, line });
	});

	// 子工具借助父派发标识区分执行流，先后声明冲突时不能按最后一条覆盖
	const parent = identifier(meta.parentToolUseId);
	if (parent && attrs.parentToolUseId && attrs.parentToolUseId !== parent) attrs.parentConflict = true;
	if (parent) attrs.parentToolUseId = parent;
}

/**
 * 从有效编辑报告恢复差异，保留历史重放标记，不把执行前的预览认作写入
 * @param trace 当前追踪
 * @param entity 工具展示或未配对的更新
 * @param update 工具状态通知
 * @param ref 对应通知的物理证据
 */
function report(trace: Required<ITraceBatch>, entity: IEntity, update: TFields, ref: IEvidenceRef): void {
	const meta = fields(update._meta).claudeCode;
	const result = fields(fields(meta).toolResponse);
	const edits = meta ? [result] : Array.isArray(update.content) ? update.content.map(fields) : [];
	for (const [i, item] of edits.entries()) {
		const path = meta ? item.filePath : item.path;
		if (typeof path !== "string" || !path) continue;
		const tool = fields(meta).toolName ?? entity.attributes?.toolName;
		if (meta ? tool !== "Write" && tool !== "Edit" : item.type !== "diff" || typeof item.newText !== "string") continue;
		const artifact = "report/" + path;
		if (!trace.artifacts.some(row => row.id === artifact)) trace.artifacts.push({ id: artifact, path });
		const before = meta ? item.originalFile : item.oldText;
		const after = meta ? item.content : item.newText;
		const id = entity.id + "/report/" + ref.line + "/" + i;
		const diff = patch(item.structuredPatch);
		trace.revisions.push({ kind: "change", id, entity: entity.id, artifact, evidence: [ref],
			...(diff !== undefined && { patch: diff }), ...(typeof before === "string" && { before }),
			...(typeof after === "string" && { after }) });
	}
}

/**
 * 将一个窗口的会话片段解析成独立观察，保留双向请求、更新和重放的来源
 * @param trace 当前入口的追踪
 * @param file 已读取的窗口日志位置和版本
 * @param raw 原始日志
 * @param session 指定宿主会话时仅保留其观察，如 `claude~demo01`
 * @param image 本次入口的宿主图片登记服务
 */
export function observe(trace: Required<ITraceBatch>, file: IEvidenceRef, raw: string, session?: string, image?: IPluginContext["image"]): void {
	const { path } = file;
	const images: TFrameImages | undefined = image ? new Map() : undefined;
	const frames = parseProtocol(raw, images);
	const tools = new Map<string, IEntity[]>();
	const messages = new Map<string, IEntity>();
	const actors = new Set(trace.actors.map(actor => actor.id));
	const idAt = (line: number) => path + "#" + line;
	let day = 0, previous = 0;
	for (const frame of frames) {
		// 仅在明确跨午夜时推进日期，窗口本地时钟不映射为 Unix 时间
		if (frame.time !== undefined) {
			if (previous - frame.time > 43_200_000) day += 86_400_000;
			previous = frame.time;
		}
		if (session && (frame.type === "Gap" || frame.backend + "~" + frame.session !== session)) continue;
		const id = idAt(frame.line);
		const ref = evidence(file, frame);
		if (frame.type === "Gap") {
			trace.diagnostics.push({ ...localized("message", frame.gap === "elided" ? "windowSkippedLargeFrames" : "cannotDecodeProtocolFrame"), evidence: [ref] });
			continue;
		}

		// 双向 RPC 合并展示，保留两端原始行；没有唯一配对的响应独立记录
		if (frame.type === "Response" && frame.pair) continue;
		const reply = frame.type === "Request" && frame.pair ? frames[frame.pair - 1] : undefined;
		const update = fields(frame.data.update);
		const event = String(update.sessionUpdate ?? frame.method);
		const scope = frame.inner ?? frame.session;
		const messageId = identifier(update.messageId);
		const key = JSON.stringify([frame.channel, frame.session, frame.innerLine, frame.phaseStart, frame.phaseCandidates, frame.tool]);
		const messageKey = JSON.stringify([key, event, messageId]);
		const declarations = tools.get(key) ?? [];

		// 发言角色由原始分片确定，只有同一请求内带标识的发言可以拼接
		const message: IEntity["message"] = event === "agent_message_chunk" ? { speaker: "assistant", stage: "unknown" }
			: event === "user_message_chunk" ? { speaker: "user", stage: "input" } : undefined;
		const merge = message && messageId && frame.phaseStart;
		const current = merge && messages.get(messageKey);
		const cardUpdate = event === "tool_call_update" && frame.tool && declarations.length === 1 ? declarations[0] : undefined;

		// 图片归属合并后的工具或发言，仍以实际写入图片的分片作为读取凭据
		const values = images?.get(frame.line);
		if (values) {
			for (const value of values) image?.(cardUpdate?.id ?? (current ? current.id : id), ref, value);
			images?.delete(frame.line);
		}

		// 只补入唯一的声明，不将同一工具在不同请求或不同窗口的展示折叠在一起
		if (cardUpdate) {
			cardUpdate.evidence.push(ref);
			updateTool(cardUpdate, update);
			report(trace, cardUpdate, update, ref);
			continue;
		}

		// 仅在有界的请求区间内拼接同一条消息
		const chunk = text(update.content);
		if (current) {
			current.text = (current.text ?? "") + (chunk ?? "");
			current.evidence.push(ref);
			continue;
		}
		const permission = event === "session/request_permission";
		const call = event === "tool_call";
		const kind = call ? "tool" : permission ? "permission" : message ? "message." + message.speaker
			: event === "session/prompt" ? "turn" : event === "usage_update" ? "context" : "ued." + event;
		const actor = path + "#" + frame.channel;
		if (!actors.has(actor)) {
			trace.actors.push({ id: actor, name: frame.channel, role: "ACP" });
			actors.add(actor);
		}

		// 每个观察以首帧为锚点，保留外层身份和原生身份，关联键只绑定有明确值的对象
		const duration = reply && reply.type !== "Gap" ? reply.duration : frame.duration;
		const content = event === "session/prompt" ? text(frame.data.prompt) : chunk;
		const entity: IEntity = {
			scope: {
				stream: JSON.stringify([actor, frame.session, frame.inner]),
				segment: JSON.stringify([path, frame.innerLine, frame.phaseStart]), history: "current",
				...(frame.phase === "prompt" && frame.phaseStart && !frame.phaseCandidate && { turn: idAt(frame.phaseStart) }),
			},
			id, type: "observation", actor, phase: phase(frame), kind, label: { raw: event }, sequence: trace.entities.length,
			clock: "ued:" + path, ...(frame.time !== undefined && { start: day + frame.time }),
			...(duration !== undefined && { duration }), status: outcome(update.status, reply),
			...(message && { message }), ...(content !== undefined && { text: content }),
			attributes: attributes({ method: frame.method, session: frame.session, inner: frame.inner, toolCallId: frame.tool, messageId,
				phaseStart: frame.phaseStart, innerLine: frame.innerLine,
				channel: frame.channel, direction: frame.direction, input: permission ? frame.data.toolCall : undefined,
				output: reply?.data, options: frame.data.options, used: update.used, size: update.size, candidate: frame.phaseCandidate }),
			evidence: reply ? [ref, evidence(file, reply)] : [ref],
		};
		trace.entities.push(entity);
		if (event === "usage_update" && typeof update.used === "number" && update.used >= 0 && Number.isFinite(update.used)) {
			trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric: "context.tokens", mode: "gauge", value: update.used, unit: "token",
				scope: actor + "/" + scope, subject: id, evidence: [ref] });
		}
		// 缺少唯一声明的更新仍是一次可追溯的宿主观察，不能反向登记为后续更新的声明
		const card = call || event === "tool_call_update";
		if (card) {
			report(trace, entity, update, ref);
			updateTool(entity, update);
			if (call && frame.tool) {
				declarations.push(entity);
				tools.set(key, declarations);
			}
		}
		if (merge) messages.set(messageKey, entity);

		// 一条 Codex 通知可以引用执行项或函数调用，不能把没有标识的更新猜配给原生执行
		if (scope && frame.tool && (card || permission)) {
			const names = frame.backend === "codex" ? ["codex.item", "codex.tool"] : ["claude.tool"];
			entity.keys = names.map(namespace => ({ namespace, scope, value: frame.tool! }));
		} else if (scope && messageId && message) {
			entity.keys = [{ namespace: frame.backend + ".message", scope, value: messageId }];
		}
		if (frame.phaseCandidates) {
			trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "multipleRequestsCoverThisFrameAll"), candidates: frame.phaseCandidates.map(idAt) });
		} else if (frame.phaseStart && frame.phaseStart !== frame.line) {
			trace.relations.push({ from: { type: "entity", id: idAt(frame.phaseStart) }, to: { type: "entity", id },
				kind: "contains", confidence: frame.phaseCandidate ? "inferred" : "confirmed", basis: "source.record", evidence: [] });
		}
		if (frame.innerLine && frame.innerLine !== frame.line) {
			trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: idAt(frame.innerLine) },
				kind: "plugin.ued.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		if (permission || event === "tool_call_update") {
			if (declarations.length === 1) trace.relations.push({ from: { type: "entity", id: declarations[0]!.id }, to: { type: "entity", id },
				kind: "plugin.ued.record.requires", confidence: "confirmed", basis: "source.record", evidence: [] });
			else trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "toolDeclarationMissingOrAmbiguous"), candidates: declarations.map(item => item.id) });
		}
		if (frame.type === "Response" || frame.type === "Request" && !reply) {
			trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "noUniqueCompatibleRpcEndpoint") });
		}
	}
}
