import type { IEntry, IRecordLine, IRound } from "../replay/model.js";
import { protectLine } from "../replay/privacy.js";
import type { IClaudeSource } from "./source.js";

type TFields = Record<string, unknown>;
type TUnique<T> = Map<string, T | null>;

interface ITool {
	/** 回放中的调用或独立返回 */
	item: IEntry;
	/** 调用所在的 assistant.uuid 或返回声明的 sourceToolAssistantUUID */
	assistant: string;
	/** 返回中明确记载的子代理 ID */
	agent?: string;
}

interface IEvidence {
	/** 按物理行、块顺序排列，配对成功后才折叠返回 */
	items: IEntry[];
	/** 每条直接输入只有首个可见块划分轮次 */
	starts: Set<IEntry>;
	/** 同流内按 tool_use.id 查找的调用 */
	calls: TUnique<ITool>;
	/** 按 tool_result.tool_use_id 查找的返回 */
	results: TUnique<ITool>;
	/** 按类型和关联键查找的压缩摘要、文件快照、调用及队列回执 */
	lines: TUnique<IRecordLine>;
	/** 出现顺序不固定，扫描结束后统一解引用的证据 */
	links: Map<IEntry, string[]>;
}

/**
 * 非对象字段视为空，避免把不认识的块拼成文本
 * @param value 待核验的字段
 */
function fields(value: unknown): TFields {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TFields : {};
}

/**
 * 只允许字符串作为标题、内容或关联标识
 * @param value 原始字段
 */
function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/**
 * 只呈现记录明确给出的非负统计值
 * @param value 工具或压缩记录报告的毫秒数、Token 数
 */
function measurement(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 重复键不可再用于自动配对，保留重复发生前后的所有独立事件
 * @param index 当前物理文件的唯一性索引
 * @param id 协议字段给出的关联键
 * @param evidence 该键对应的证据
 */
function register<T>(index: TUnique<T>, id: string, evidence: T): void {
	if (id && id !== "〔内容已遮盖〕") index.set(id, index.has(id) ? null : evidence);
}

/**
 * 区分不同记录类型的 ID，队列项还需同时核验派送批次
 * @param type 关联类别
 * @param values 此类别所需的全部关联字段
 */
function key(type: string, ...values: unknown[]): string {
	for (const value of values) if (!text(value) || value === "〔内容已遮盖〕") return "";
	return JSON.stringify([type, ...values]);
}

/**
 * 从已遮盖的输入中选取单行提示，保留完整参数供原文检查
 * @param input 工具调用参数
 */
function preview(input: TFields): string {
	for (const field of ["description", "file_path", "command", "pattern", "query", "subject", "taskId", "url"]) {
		const value = text(input[field]).trim();
		if (value) return value.replace(/\s+/g, " ").slice(0, 230);
	}
	return "";
}

/**
 * 保留回执和执行完成之间的区别，尤其是后台 Agent 的启动回执
 * @param row 返回所在的用户角色记录
 * @param block 独立的 tool_result 块
 * @param result 能唯一归属该块的工具扩展信息
 */
function resultStatus(row: TFields, block: TFields, result: TFields): string {
	if (row.toolDenialKind === "user-rejected") return "用户已拒绝";
	if (result.interrupted === true) return "已中断";
	if (block.is_error === true || result.success === false || result.status === "failed") return "工具报错";
	if (result.status === "async_launched") return "异步已启动";
	return result.status === "completed" ? "completed" : "已返回";
}

/**
 * 按行内块号生成可回到原始位置的条目，块号不随隐藏块的过滤而变化
 * @param label 当前流在回放中的短名
 * @param line 来源记录
 * @param row 已遮盖的记录字段
 * @param kind 回放类型
 * @param title 角色或操作名称
 * @param value 可见文本或摘要
 * @param block 数组型 message.content 的物理下标
 */
function entry(label: string, line: IRecordLine, row: TFields, kind: string, title: string, value: string, block?: number): IEntry {
	const time = Date.parse(text(row.timestamp));
	const suffix = block === undefined ? "" : "-" + block;
	return { key: label + "-" + line.line + suffix, kind, title, text: value,
		time: Number.isFinite(time) ? time : undefined, lines: [block === undefined ? line : { ...line, block }] };
}

/**
 * 解析消息中的所有公开块，工具返回和中断标志不视为用户另起的问题
 * @param stream 单文件索引
 * @param label 物理流短名
 * @param row 已遮盖的消息记录
 * @param line 物理来源
 */
function message(stream: IEvidence, label: string, row: TFields, line: IRecordLine): void {
	const assistant = row.type === "assistant";
	const content = fields(row.message).content;
	const array = Array.isArray(content);
	const blocks = array ? content : [{ type: "text", text: content }];
	const origin = fields(row.origin).kind;
	const child = !!row.agentId || row.isSidechain === true;
	const human = !assistant && !child && origin === "human";
	let started = false;
	let resultCount = 0;
	for (const part of blocks) if (fields(part).type === "tool_result") resultCount++;
	for (const [i, part] of blocks.entries()) {
		const block = fields(part);
		const index = array ? i : undefined;
		let item: IEntry;
		if (assistant && block.type === "tool_use") {
			const name = text(block.name) || "工具调用";
			item = entry(label, { ...line, label: "调用" }, row, "function_call", name, preview(fields(block.input)), index);
			const id = text(block.id);
			item.status = id ? "未见返回" : "无调用 ID";
			if (stream.calls.has(id)) {
				const prior = stream.calls.get(id);
				if (prior) prior.item.status = "调用 ID 重复";
				item.status = "调用 ID 重复";
			}
			register(stream.calls, id, { item, assistant: text(row.uuid) });
			register(stream.lines, key("调用", row.uuid), item.lines[0]!);
		} else if (!assistant && block.type === "tool_result") {
			const id = text(block.tool_use_id);
			item = entry(label, { ...line, label: "返回" }, row, "function_call_output", "独立返回", id || "无调用 ID", index);
			// 同一行有多个返回时不能把整行扩展字段同时分给每个块
			const result = resultCount === 1 ? fields(row.toolUseResult) : {};
			item.status = resultStatus(row, block, result);
			item.duration = measurement(result.totalDurationMs ?? result.durationMs);
			register(stream.results, id, { item, assistant: text(row.sourceToolAssistantUUID), agent: text(result.agentId) });
		} else if (block.type === "text" && text(block.text).trim()) {
			const value = text(block.text);
			if (assistant) {
				item = entry(label, line, row, "AgentMessage", "Claude Code", value, index);
			} else if (human) {
				item = entry(label, line, row, "UserMessage", "你", value, index);
				if (!started) stream.starts.add(item);
				started = true;
			} else if (/^\[Request interrupted by user(?: for tool use)?\]$/.test(value.trim())) {
				item = entry(label, line, row, "turn_aborted", "用户中断", "", index);
			} else if (origin === "task-notification") {
				item = entry(label, line, row, "TaskNotification", "任务通知", text(fields(row.origin).producer), index);
			} else if (child && !origin && line.line === 1 && row.parentUuid == null) {
				item = entry(label, line, row, "AgentTask", "子代理任务", value, index);
			} else continue;
		} else continue;
		stream.items.push(item);
	}
	if (human && !started && array) {
		for (const [index, part] of blocks.entries()) {
			if (!["image", "document"].includes(text(fields(part).type))) continue;
			const item = entry(label, line, row, "UserMessage", "你", "非文本消息", index);
			stream.starts.add(item);
			stream.items.push(item);
			break;
		}
	}
}

/**
 * 排队输入已在当前执行中交付，按真实写入位置展示，不重复划轮
 * @param stream 单文件索引
 * @param label 物理流短名
 * @param row 已遮盖的附件记录
 * @param line 附件所在行
 */
function queued(stream: IEvidence, label: string, row: TFields, line: IRecordLine): void {
	const attachment = fields(row.attachment);
	const origin = fields(attachment.origin);
	if (attachment.isMeta || attachment.type !== "queued_command") return;
	let item: IEntry;
	if (origin.kind === "human" && attachment.humanTurn === true) {
		const prompt = attachment.prompt;
		const parts: string[] = [];
		if (Array.isArray(prompt)) for (const value of prompt) {
			const part = fields(value);
			if (part.type === "text") parts.push(text(part.text));
		}
		item = entry(label, line, row, "UserMessage", "你 · 轮中追加", text(prompt) || parts.join("\n") || "非文本消息");
	} else if (origin.kind === "task-notification") {
		item = entry(label, line, row, "TaskNotification", "排队任务通知", text(origin.producer));
	} else return;
	stream.items.push(item);
	stream.links.set(item, [key("队列", attachment.source_uuid, attachment.delivery_id)]);
}

/**
 * 仅投影公开记录，遮盖后再提取标题、状态、关联键和正文
 * @param source 已验证的单文件快照
 * @param stream 仅在本次重建中有效的索引
 * @param index 行号减一
 */
function collect(source: IClaudeSource, stream: IEvidence, index: number): void {
	const raw = source.raw[index]!;
	const data: TFields = JSON.parse(raw);
	if (data.isMeta || data.turnCompanion) return;
	if (data.type === "attachment" && fields(data.attachment).type !== "queued_command") return;
	if (data.type === "system" && data.subtype !== "compact_boundary") return;
	if (!["assistant", "user", "system", "attachment", "queue-operation", "file-history-snapshot",
		"file-history-delta"].includes(text(data.type))) return;
	const protectedLine = protectLine(raw);
	const row: TFields = protectedLine.masked ? JSON.parse(protectedLine.raw) : data;
	const line: IRecordLine = { line: index + 1, offset: source.offsets[index]!, label: "消息", ...protectedLine };
	const label = source.label;
	if (row.type === "user" && row.isCompactSummary) {
		register(stream.lines, key("摘要", row.uuid), { ...line, label: "摘要" });
	} else if (row.type === "user" || row.type === "assistant") {
		message(stream, label, row, line);
	} else if (row.type === "system") {
		const meta = fields(row.compactMetadata);
		const before = measurement(meta.preTokens);
		const after = measurement(meta.postTokens);
		const detail = before !== undefined && after !== undefined ? before + " → " + after + " tokens" : "";
		const item = entry(label, { ...line, label: "压缩边界" }, row, "ContextCompaction", "上下文压缩", detail);
		item.duration = measurement(meta.durationMs);
		stream.items.push(item);
		stream.links.set(item, [key("摘要", fields(meta.preservedSegment).anchorUuid)]);
	} else if (row.type === "attachment") {
		queued(stream, label, row, line);
	} else if (row.type === "queue-operation" && row.operation === "remove" && row.reason === "absorbed_mid_turn") {
		register(stream.lines, key("队列", row.commandUuid, row.deliveryId), { ...line, label: "队列回执" });
	} else if (row.type === "file-history-snapshot") {
		register(stream.lines, key("快照", row.messageId), { ...line, label: "快照" });
	} else if (row.type === "file-history-delta") {
		// delta 只证明文件被纳入历史，不能当作编辑成功的证据
		const item = entry(label, { ...line, label: "文件历史" }, row, "FileChange", "文件历史", text(row.trackingPath));
		stream.items.push(item);
		stream.links.set(item, [key("调用", row.messageId), key("快照", row.snapshotMessageId)]);
	}
}

/**
 * 只在同一物理文件中按显式键匹配，拒绝倒置关系和重复、冲突的证据
 * @param stream 本次扫描得到的候选集合
 * @param peers 已验证过的 Agent 派发关系
 */
function connect(stream: IEvidence, peers: Map<string, string>): Set<IEntry> {
	const merged = new Set<IEntry>();
	for (const [item, keys] of stream.links) {
		for (const key of keys) {
			const line = stream.lines.get(key);
			if (line) item.lines.push(line);
		}
	}
	for (const [id, call] of stream.calls) {
		if (!call) continue;
		const { item } = call;
		const result = stream.results.get(id);
		if (result === null) {
			item.status = "多条候选";
			continue;
		}
		if (result) {
			const output = result.item;
			if (item.lines[0]!.line >= output.lines[0]!.line
				|| (result.assistant && call.assistant && result.assistant !== call.assistant)) {
				item.status = "关联冲突";
				continue;
			}
			item.lines.push(output.lines[0]!);
			item.duration = output.duration;
			item.status = output.status;
			merged.add(output);
		}
		const peer = peers.get(id);
		if (item.title === "Agent" && peer && (!result?.agent || result.agent === peer)) item.peer = peer;
	}
	return merged;
}

/**
 * 按物理顺序回放一个 Claude Code 文件，压缩摘要和任务通知不重置轮次
 * @param source 已通过身份和完整性检查的单文件快照
 * @param peers 该主文件内经核验的 toolUseId 到 agentId 映射
 */
export function reconstructClaude(source: IClaudeSource, peers: Map<string, string>): IRound[] {
	const stream: IEvidence = { items: [], starts: new Set(), calls: new Map(), results: new Map(),
		lines: new Map(), links: new Map() };
	for (let index = 0; index < source.raw.length; index++) collect(source, stream, index);
	const merged = connect(stream, peers);
	const rounds: IRound[] = [];
	let round: IRound | undefined;
	for (const item of stream.items) {
		if (merged.has(item)) continue;
		if (!round || stream.starts.has(item)) {
			round = { id: item.key, source: source.label, entries: [] };
			rounds.push(round);
		}
		round.entries.push(item);
	}
	return rounds;
}
