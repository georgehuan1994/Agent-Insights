import type { IClaudeLine, TNativeEntry, TNativeRound, TRecordLine } from "../shared/replay.js";
import { protectLine } from "../shared/privacy.js";
import type { TClaudeSource } from "./source.js";

/** Claude Code 记录中尚未校验的字段集合 */
type TFields = Record<string, unknown>;

/** 按关联键保存唯一证据的索引，null 表示同一键出现多次 */
type TUnique<T> = Map<string, T | null>;

/** 工具调用或返回的回放条目及其关联标识 */
interface ITool {
	/** 调用条目或独立的返回条目 */
	item: TNativeEntry;

	/** 发起调用的助手消息 UUID，如 `123e4567-e89b-12d3-a456-426614174001`，缺失时记为空字符串 */
	assistant: string;
}

/** 工具返回中用于复核派发关系的信息 */
interface IToolResult extends ITool {
	/** 工具返回中的子代理 ID，如 `demo01`，未提供时记为空字符串 */
	agent: string;
}

/** 单个 Claude Code 文件中的回放条目及关联索引 */
interface IEvidence {
	/** 按物理行和内容块顺序排列的回放条目 */
	items: TNativeEntry[];

	/** 标记新一轮对话开始的用户输入条目 */
	starts: Set<TNativeEntry>;

	/** 按 `tool_use` 块的 `id` 索引的调用，键如 `call_demo01` */
	calls: TUnique<ITool>;

	/** 按 `tool_result` 块的 `tool_use_id` 索引的返回，键如 `call_demo01` */
	results: TUnique<IToolResult>;

	/** 按组合键索引的摘要、文件快照、工具调用和队列回执，调用键如 `["调用","123e4567-e89b-12d3-a456-426614174001"]` */
	lines: TUnique<TRecordLine>;

	/** 各条目待关联的证据键列表，单个队列回执键如 `["队列","123e4567-e89b-12d3-a456-426614174002","batch01"]` */
	links: Map<TNativeEntry, string[]>;
}

/**
 * 读取 JSON 对象的字段，遇到数组或非对象时返回空对象
 * @param value 待核验的字段
 */
function fields(value: unknown): TFields {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TFields : {};
}

/**
 * 提取字符串字段，其他类型返回空字符串
 * @param value 原始字段
 */
function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/**
 * 读取非负且有限的统计值
 * @param value 工具或压缩记录报告的毫秒数、Token 数
 */
function measurement(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 在索引中登记证据并标记重复的关联键
 * @param index 当前物理文件的唯一性索引
 * @param id 工具调用 ID 或按记录类别生成的组合键
 * @param evidence 该键对应的证据
 */
function register<T>(index: TUnique<T>, id: string, evidence: T): void {
	// 空键和遮盖占位符无法标识事件，重复键置空以阻止后续自动配对
	if (id && id !== "〔内容已遮盖〕") index.set(id, index.has(id) ? null : evidence);
}

/**
 * 将记录类别和关联字段组合为索引键
 * @param type 关联类别，如 `队列`
 * @param values 此类别所需的关联字段，队列记录依次传入命令 ID 和派送批次 ID
 * @returns JSON 数组序列化后的组合键，任一字段缺失或已遮盖时返回空字符串
 * 队列键如 `["队列","123e4567-e89b-12d3-a456-426614174002","batch01"]`
 */
function key(type: string, ...values: unknown[]): string {
	for (const value of values) if (!text(value) || value === "〔内容已遮盖〕") return "";
	return JSON.stringify([type, ...values]);
}

/**
 * 从工具参数中提取单行摘要
 * @param input 工具调用参数
 */
function preview(input: TFields): string {
	// 优先使用工具描述，其次选取路径、命令等首个非空字段
	for (const field of ["description", "file_path", "command", "pattern", "query", "subject", "taskId", "url"]) {
		const value = text(input[field]).trim();
		if (value) return value.replace(/\s+/g, " ").slice(0, 230);
	}
	return "";
}

/**
 * 根据工具回执生成展示状态
 * @param row 返回所在的用户角色记录
 * @param block 单个 `tool_result` 内容块
 * @param result 能唯一归属该块的工具扩展信息
 */
function resultStatus(row: TFields, block: TFields, result: TFields): string {
	if (row.toolDenialKind === "user-rejected") return "用户已拒绝";
	if (result.interrupted === true) return "已中断";
	if (block.is_error === true || result.success === false || result.status === "failed") return "工具报错";

	// 异步任务的启动回执只表示已启动，只有明确的完成标记才能确认完成
	if (result.status === "async_launched") return "异步已启动";
	return result.status === "completed" ? "completed" : "已返回";
}

/**
 * 为消息或内容块创建带来源位置的回放条目
 * @param label 来源文件短名，选定文件为 `A`，附属子代理如 `S1`
 * @param line 来源记录
 * @param row 已遮盖的记录字段
 * @param kind 回放条目类型，工具调用如 `function_call`，独立返回如 `function_call_output`
 * @param title 角色或操作名称
 * @param value 可见文本或摘要
 * @param block 原始 `message.content` 数组中从 0 开始的下标，按整行展示时省略
 * @returns 带定位键的回放条目，整行的键如 `A-12`，内容块的键如 `A-12-1`
 */
function entry(label: string, line: IClaudeLine, row: TFields, kind: string, title: string, value: string, block?: number): TNativeEntry {
	const time = Date.parse(text(row.timestamp));

	// 原始块下标参与定位，隐藏部分内容块后仍能回到同一位置
	const suffix = block === undefined ? "" : "-" + block;
	return { origin: "native", key: label + "-" + line.line + suffix, kind, title, text: value,
		time: Number.isFinite(time) ? time : undefined, lines: [block === undefined ? line : { ...line, block }] };
}

/**
 * 将消息中的可见内容块转换为回放条目并登记关联信息
 * @param stream 单文件索引
 * @param label 来源文件短名，如 `A` 或 `S1`
 * @param row 已遮盖的消息记录
 * @param line 物理来源
 */
function message(stream: IEvidence, label: string, row: TFields, line: IClaudeLine): void {
	const assistant = row.type === "assistant";
	const content = fields(row.message).content;
	const array = Array.isArray(content);
	const blocks = array ? content : [{ type: "text", text: content }];

	// 仅由主会话中的真人输入开启新一轮，排除助手消息和子代理消息
	const origin = fields(row.origin).kind;
	const child = !!row.agentId || row.isSidechain === true;
	const human = !assistant && !child && origin === "human";
	let started = false;

	// 先统计工具返回块数，判断整行的扩展字段能否归属到某一个块
	let resultCount = 0;
	for (const part of blocks) if (fields(part).type === "tool_result") resultCount++;
	for (const [i, part] of blocks.entries()) {
		const block = fields(part);
		const index = array ? i : undefined;
		let item: TNativeEntry;
		if (assistant && block.type === "tool_use") {
			const name = text(block.name) || "工具调用";
			item = entry(label, { ...line, label: "调用" }, row, "function_call", name, preview(fields(block.input)), index);
			const id = text(block.id);
			item.status = id ? "未见返回" : "无调用 ID";

			// 发生 ID 冲突时同时标记新旧调用，保留两条独立记录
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

				// 同一条输入的多个文本块共用一个轮次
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

	// 纯图片或文档输入使用首个附件占位，保留用户发起的轮次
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
 * 将轮中追加的用户输入或任务通知加入回放
 * @param stream 单文件索引
 * @param label 来源文件短名，如 `A` 或 `S1`
 * @param row 已遮盖的附件记录
 * @param line 附件所在行
 */
function queued(stream: IEvidence, label: string, row: TFields, line: IClaudeLine): void {
	const attachment = fields(row.attachment);
	const origin = fields(attachment.origin);
	if (attachment.isMeta || attachment.type !== "queued_command") return;
	let item: TNativeEntry;

	// 排队的输入在当前轮中交付，按写入位置展示且不另开一轮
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

	// 同一命令可能多次交付，匹配回执时同时核对来源和派送批次
	stream.links.set(item, [key("队列", attachment.source_uuid, attachment.delivery_id)]);
}

/**
 * 读取一行会话记录并将可见事件及关联证据写入索引
 * @param source 已验证的单文件快照
 * @param stream 仅在本次重建中有效的索引
 * @param index 从 0 开始的原始行下标
 */
function collect(source: TClaudeSource, stream: IEvidence, index: number): void {
	const raw = source.raw[index]!;
	const data: TFields = JSON.parse(raw);

	// 排除内部消息，仅处理回放支持的记录类型
	if (data.isMeta || data.turnCompanion) return;
	if (data.type === "attachment" && fields(data.attachment).type !== "queued_command") return;
	if (data.type === "system" && data.subtype !== "compact_boundary") return;
	if (!["assistant", "user", "system", "attachment", "queue-operation", "file-history-snapshot",
		"file-history-delta"].includes(text(data.type))) return;

	// 在提取文本、状态和关联键之前完成遮盖，避免原始敏感字段进入回放
	const protectedLine = protectLine(raw);
	const row: TFields = protectedLine.masked ? JSON.parse(protectedLine.raw) : data;
	const line: IClaudeLine = { sourceKind: "claude", line: index + 1, offset: source.offsets[index]!,
		label: "消息", ...protectedLine };
	const label = source.label;
	if (row.type === "user" && row.isCompactSummary) {
		// 压缩摘要作为边界的关联证据保存，避免将其误作用户输入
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

		// 用压缩记录保留的锚点 UUID 查找摘要，兼容摘要与边界先后顺序不同的情况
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
 * 将关联原文、工具返回和子代理链接补充到对应条目
 * @param stream 本次扫描得到的候选集合
 * @param peers 经核验的 Agent 调用 ID 到子代理 ID 的映射
 * @returns 已并入调用条目的返回集合，生成时间线时可跳过这些独立返回
 */
function connect(stream: IEvidence, peers: Map<string, string>): Set<TNativeEntry> {
	const merged = new Set<TNativeEntry>();

	// 扫描完整个文件后再查找关联行，避免遗漏出现在条目之后的证据
	for (const [item, keys] of stream.links) {
		for (const key of keys) {
			const line = stream.lines.get(key);
			if (line) item.lines.push(line);
		}
	}

	// 仅在当前文件中配对唯一的调用和返回，重复的候选仍独立展示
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

			// 返回必须晚于调用，双方都声明了助手消息 UUID 时还需相互一致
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

		// 仅当回执未指定子代理或与已核验的派发关系一致时开放跳转
		const peer = peers.get(id);
		if (item.title === "Agent" && peer && (!result?.agent || result.agent === peer)) item.peer = peer;
	}
	return merged;
}

/**
 * 将单个 Claude Code 会话文件重建为按写入顺序排列的对话轮次
 * @param source 已通过身份和完整性检查的单文件快照
 * @param peers 主会话中经核验的 `toolUseId` 到 `agentId` 的映射，如 `call_demo01` 对应 `demo01`
 */
export function reconstructClaude(source: TClaudeSource, peers: Map<string, string>): TNativeRound[] {
	const stream: IEvidence = { items: [], starts: new Set(), calls: new Map(), results: new Map(),
		lines: new Map(), links: new Map() };

	// 先收集所有事件再建立关联，以便识别重复键和乱序返回
	for (let index = 0; index < source.raw.length; index++) collect(source, stream, index);
	const merged = connect(stream, peers);
	const rounds: TNativeRound[] = [];
	let round: TNativeRound | undefined;

	// 首个独立条目建立初始轮次，此后仅在用户直接输入的首个可见块处另开一轮
	for (const item of stream.items) {
		if (merged.has(item)) continue;
		if (!round || stream.starts.has(item)) {
			round = { role: "native", id: item.key, source: source.label, entries: [] };
			rounds.push(round);
		}
		round.entries.push(item);
	}
	return rounds;
}
