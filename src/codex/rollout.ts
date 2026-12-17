import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { constants, zstdDecompressSync } from "node:zlib";
import { ReadFailure } from "../shared/node/errors.js";

const maxBytes: number = 256 * 1024 * 1024;
const magic: Buffer = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const uuid: string = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";

/**
 * Codex 会话文件名模式，依次捕获逻辑线程 ID、可选的物理文件 ID 和可选的压缩后缀
 * 双 ID 的压缩文件如 `rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000_123e4567-e89b-12d3-a456-426614174001.jsonl.zst`
 */
export const rolloutFilename: RegExp = new RegExp("^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(" + uuid
	+ ")(?:_(" + uuid + "))?\\.jsonl(\\.zst)?$", "i");

/** Codex 原始记录的物理位置和写入时间 */
interface IPosition {
	/** 原文件行号，从 1 开始 */
	line: number;

	/** 解压后该行末尾下一字节的偏移量 */
	end: number;

	/** 记录中的连续序号，分支首行可从非零值开始，旧格式可省略 */
	ordinal?: number;

	/** 记录写入时间戳，单位为毫秒 */
	time?: number;
}

/** 模型发起的调用和工具返回共用的关联信息 */
interface IToolRecord extends IPosition {
	/** 工具记录来自模型响应 */
	type: "response_item";

	/** 工具调用 ID，如 `call_demo01`，缺失时仍展示记录但不配对 */
	ref?: string;
}

/** 模型发起的工具调用 */
export interface ICall extends IToolRecord {
	/** 工具调用采用的协议 */
	kind: "function_call" | "custom_tool_call";
}

/** 工具调用的返回记录 */
export interface IResult extends IToolRecord {
	/** 与调用协议对应的返回类型 */
	kind: "function_call_output" | "custom_tool_call_output";
}

/** 可携带显式轮次 ID 的记录 */
interface ITurnRecord extends IPosition {
	/** 记录中声明的轮次 ID，如 `turn_demo01` */
	turn?: string;
}

/** 界面条目的完成事件，未知条目也保留执行线程和起止时间 */
type TCompleted = ITurnRecord & {
	/** 由 `event_msg` 载荷识别的完成事件 */
	type: "item_completed";

	/** 记录中声明的执行线程 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	owner?: string;

	/** 条目开始时间戳，单位为毫秒 */
	start?: number;

	/** 条目完成时间戳，单位为毫秒 */
	finish?: number;
} & ({
	/** 助手消息 */
	kind: "AgentMessage";

	/** 对应的原始消息 ID，如 `msg_demo01` */
	ref?: string;
} | {
	/** 命令执行事件 */
	kind: "CommandExecution";

	/** 命令进程的退出码 */
	exit?: number;
} | {
	/** 子代理的活动类型 */
	kind: "agent_started" | "agent_interacted" | "agent_completed" | "agent_other";

	/** 活动涉及的代理线程 ID，如 `123e4567-e89b-12d3-a456-426614174002` */
	peer?: string;
} | {
	/** 其他可见条目和未识别的完成事件 */
	kind: "FileChange" | "McpToolCall" | "CollabAgentToolCall" | "ContextCompaction"
		| "UserMessage" | "ImageView" | "Plan" | "Extension" | "unknown";
});

/** 轮次事件或未识别的事件通知 */
interface IEvent extends ITurnRecord {
	/** 原始执行事件 */
	type: "event_msg";
}

/** 轮次的开始记录 */
export interface ITurnStart extends IEvent {
	/** 轮次开始 */
	kind: "task_started";
}

/** 轮次的结束记录，仅正常完成时可带总耗时 */
export type TTurnEnd = IEvent & ({
	/** 轮次中止 */
	kind: "turn_aborted";
} | {
	/** 轮次正常结束 */
	kind: "task_complete";

	/** 轮次总耗时，单位为毫秒 */
	duration?: number;
});

/** 单条 Codex 记录，先区分来源类别，再按已识别的事件类型读取专属字段 */
export type TEvidence = ICall | IResult | TCompleted | ITurnStart | TTurnEnd | (IPosition & {
	/** 不参与工具配对的模型响应 */
	type: "response_item";

	/** 原始消息或其他未识别的响应 */
	kind: "message" | "unknown";
}) | (IEvent & {
	/** 未识别的执行事件 */
	kind: "unknown";
}) | (ITurnRecord & ({
	/** 仅用于核验历史边界的用量记录 */
	type: "token_usage_record";

	/** 不生成时间线条目 */
	kind: "unknown";

	/** 用量所属的执行线程 ID */
	owner?: string;
} | {
	/** 不属于模型响应、执行事件和用量的外层记录 */
	type: "other";

	/** 会话元数据、上下文压缩或未知记录 */
	kind: "session_meta" | "compacted" | "unknown";
}));

/** 分支从另一份物理文件继承的历史前缀范围 */
interface IPrefix {
	/** 提供历史前缀的物理文件 ID，取自 `history_base.thread_id`，如 `123e4567-e89b-12d3-a456-426614174001` */
	source: string;

	/** 前缀结束序号，不含该序号，如 `12` 表示保留至序号 `11` */
	until: number;

	/** 历史前缀解压后的字节数 */
	offset: number;
}

/** 一份 Codex 会话文件的身份、历史边界及逐行记录 */
export interface IRollout {
	/** 物理文件 ID，取文件名中的最后一个 UUID，如 `123e4567-e89b-12d3-a456-426614174001` */
	id: string;

	/** 逻辑线程 ID，取文件名中经首行元数据确认的第一个 UUID，如 `123e4567-e89b-12d3-a456-426614174000` */
	thread: string;

	/** 根会话 ID，取自 `session_id`，可能与子线程自身的 ID 不同 */
	session?: string;

	/** 子代理的直属父线程 ID，取自 `parent_thread_id` */
	parent?: string;

	/** 创建当前分支时的来源线程 ID，取自 `forked_from_id` */
	fork?: string;

	/** 子线程本地记录的起始序号，取自 `subagent_history_start_ordinal` */
	boundary?: number;

	/** 是否检测到继承边界与本线程的活动记录冲突 */
	boundaryConflict?: boolean;

	/** 当前分支引用的历史前缀 */
	base?: IPrefix;

	/** 按原文件顺序排列的记录元数据，包含文件中继承的历史 */
	rows: TEvidence[];
}

/**
 * 校验并返回 JSON 对象，遇到非对象值或数组时抛出读取异常
 * @param value JSON 字段
 */
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReadFailure("shape");
	return value as Record<string, unknown>;
}

/**
 * 提取非空的字符串标识
 * @param value 待关联的 ID
 */
function id(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 提取用作序号、偏移或计数的非负安全整数
 * @param value 原始数值
 */
function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 解析分支元数据中的历史前缀引用
 * @param value 首行元数据中的历史前缀引用
 * `history_base` 的取值如 `{"thread_id":"123e4567-e89b-12d3-a456-426614174001","end_ordinal_exclusive":12,"end_byte_offset":1024}`
 * @returns 物理文件 ID 及前缀边界，未声明历史前缀时返回 undefined
 */
function prefix(value: unknown): IPrefix | undefined {
	if (value == null) return undefined;
	const base = object(value);
	const source = id(base.thread_id);
	const until = count(base.end_ordinal_exclusive);
	const offset = count(base.end_byte_offset);

	// 显式引用必须同时给出物理文件、截止序号和字节偏移，缺一项就无法校验切点
	if (!source || until === undefined || offset === undefined) throw new ReadFailure("base-shape", 1);
	return { source, until, offset };
}

/**
 * 从完成事件中提取条目类型、执行线程和关联信息
 * @param row 含轮次归属的行记录
 * @param data `item_completed` 事件载荷
 */
function completed(row: ITurnRecord, data: Record<string, unknown>): TCompleted {
	const item = object(data.item);
	const name = id(item.type);

	// 执行线程和起止时间来自外层事件，未识别的条目也可能证明继承边界冲突
	const base = { ...row, type: "item_completed" as const, owner: id(data.thread_id),
		start: count(data.started_at_ms) || undefined, finish: count(data.completed_at_ms) || undefined };
	switch (name) {
		case "AgentMessage":
			return { ...base, kind: name, ref: id(item.id) };
		case "CommandExecution": {
			const exit = item.exit_code;
			return { ...base, kind: name, exit: typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined };
		}
		case "SubAgentActivity": {
			// 未识别的活动仍保留代理标识，用于查找直属子文件
			const action = item.kind;
			const kind = action === "started" || action === "interacted" || action === "completed"
				? `agent_${action}` as const : "agent_other";
			return { ...base, kind, peer: id(item.agent_thread_id) };
		}
		case "FileChange":
		case "McpToolCall":
		case "CollabAgentToolCall":
		case "ContextCompaction":
		case "UserMessage":
		case "ImageView":
		case "Plan":
		case "Extension":
			return { ...base, kind: name };
		default:
			return { ...base, kind: "unknown" };
	}
}

/**
 * 从原始记录中提取回放所需的事件类型和关联信息
 * @param position 行号、字节偏移、序号和写入时间
 * @param type 外层记录的类型，如 `event_msg`、`response_item`
 * @param data 外层记录的载荷，如 `{"type":"task_started","turn_id":"turn_demo01"}`
 */
function project(position: IPosition, type: string, data: Record<string, unknown>): TEvidence {
	const tag = id(data.type);

	// 模型响应不采用载荷中的轮次，调用与返回只提取关联标识
	if (type === "response_item") {
		if (tag === "function_call" || tag === "custom_tool_call"
			|| tag === "function_call_output" || tag === "custom_tool_call_output") {
			return { ...position, type, kind: tag, ref: id(data.call_id) };
		}
		return { ...position, type, kind: tag === "message" ? tag : "unknown" };
	}
	const row = { ...position, turn: id(data.turn_id) };
	if (type === "event_msg") {
		// 条目完成与整个轮次完成使用不同的时间字段
		if (tag === "item_completed") return completed(row, data);
		if (tag === "task_complete") return { ...row, type, kind: tag, duration: count(data.duration_ms) };
		return { ...row, type, kind: tag === "task_started" || tag === "turn_aborted" ? tag : "unknown" };
	}
	if (type === "token_usage_record") {
		// 用量记录中的线程 ID 仍能证明子代理继承边界与本地执行冲突
		if (data.usage != null) object(data.usage);
		return { ...row, type, kind: "unknown", owner: id(data.thread_id) };
	}
	return { ...row, type: "other", kind: type === "session_meta" || type === "compacted" ? type : "unknown" };
}

/**
 * 将 JSONL 字节解析为带有行号和字节偏移的会话记录
 * @param raw JSONL 字节
 * @param thread 逻辑线程 ID，取文件名中的第一个 UUID
 * @param physical 物理文件 ID，取文件名中的最后一个 UUID，只有一个 UUID 时与线程 ID 相同
 */
function decode(raw: Buffer, thread: string, physical: string): IRollout {
	const rows: TEvidence[] = [];
	const file: IRollout = { id: physical, thread, rows };
	const utf8 = new TextDecoder("utf-8", { fatal: true });

	// 按字节查找换行符，确保多字节文本和不同换行格式不会影响定位
	for (let pos = 0; pos < raw.length;) {
		const lf = raw.indexOf(10, pos);
		const end = lf < 0 ? raw.length : lf + 1;
		const line = rows.length + 1;
		let value: unknown;
		try {
			value = JSON.parse(utf8.decode(raw.subarray(pos, end)));
		} catch {
			// 已有有效记录时允许末行尚未写完，跳过换行完整的坏行会导致跨行误配
			if (lf < 0 && rows.length) break;
			throw new ReadFailure("json", line);
		}
		try {
			const record = object(value);
			const data = object(record.payload);
			const type = id(record.type);
			if (!type) throw new ReadFailure("shape");

			// 用首行确认文件名与逻辑线程一致，再读取父子关系和分支边界
			if (line === 1) {
				if (type !== "session_meta" || !id(data.id)) throw new ReadFailure("header");
				if (data.id !== thread) throw new ReadFailure("identity-conflict");
				file.session = id(data.session_id);
				file.parent = id(data.parent_thread_id);
				file.fork = id(data.forked_from_id);
				file.base = prefix(data.history_base);
				file.boundary = count(data.subagent_history_start_ordinal);
				if (data.subagent_history_start_ordinal != null && file.boundary === undefined) throw new ReadFailure("boundary");
			}

			// 兼容整份文件都没有序号的旧格式，带序号的记录必须逐行连续递增
			const ordinal = count(record.ordinal);
			const previous = rows.at(-1)?.ordinal;
			if ((record.ordinal != null && ordinal === undefined) || (line > 1 && (previous === undefined
				? ordinal !== undefined : ordinal !== previous + 1))) throw new ReadFailure("ordinal");
			const ms = Date.parse(id(record.timestamp) ?? "");
			rows.push(project({ line, end, ordinal, time: Number.isFinite(ms) ? ms : undefined }, type, data));
		} catch (error) {
			// 为结构错误补充实际行号，避免向上层传递异常中的原文
			throw new ReadFailure(error instanceof ReadFailure ? error.message : "shape", line);
		}
		pos = end;
	}
	if (!rows.length) throw new ReadFailure("empty");

	// 继承边界依赖记录序号，只有行号时无法核对
	if (file.boundary !== undefined && rows[0]?.ordinal === undefined) throw new ReadFailure("boundary", 1);
	if (file.boundary !== undefined) {
		const last = rows.at(-1)?.ordinal;
		let localEvidence = false;
		let metadataCount = 0;

		// 检查继承范围内是否已经出现明确属于当前线程的记录
		for (const row of rows) {
			if (row.kind === "session_meta") metadataCount++;
			if ("owner" in row && row.owner === thread && row.ordinal !== undefined && row.ordinal < file.boundary) {
				localEvidence = true;
			}
		}

		// 兼容旧版子代理把起点标在末行之后的情况，保留明确属于本线程的记录
		if (last !== undefined && file.boundary === last + 1 && localEvidence && file.parent && !file.fork && metadataCount === 1) {
			file.boundaryConflict = true;
		} else if (localEvidence || (last !== undefined && file.boundary > last + 1)) {
			throw new ReadFailure("boundary-conflict", 1);
		}
	}
	return file;
}

/**
 * 按 RFC 8878 §3.1.1 核对压缩帧或首个数据块的字节范围
 * @param bytes 原始压缩字节
 * @param start 帧起始字节偏移，从 0 开始
 * @param firstBlock 是否只定位目录采样用的首块
 * @returns 当前帧或首块结束后的字节偏移
 */
function frameEnd(bytes: Buffer, start: number, firstBlock = false): number {
	if (!bytes.subarray(start, start + 4).equals(magic)) throw new ReadFailure("zstd-frame");
	const flags = bytes[start + 4];
	if (flags === undefined || (flags & 8)) throw new ReadFailure("zstd-frame");

	// 按帧头标志计算可选窗口、字典 ID 和内容长度字段占用的字节数
	const single = (flags >> 5) & 1;
	const sizeFlag = flags >> 6;
	const dictionary = flags & 3;
	let pos = start + 5 + (1 - single) + (dictionary ? 1 << (dictionary - 1) : 0) + (sizeFlag ? 1 << sizeFlag : single);

	// Node 22 可能接受截断的压缩帧，完整读取时逐块核对到末块和可选校验和
	for (;;) {
		if (pos + 3 > bytes.length) throw new ReadFailure("zstd-frame");
		const block = bytes.readUIntLE(pos, 3);
		const kind = (block >> 1) & 3;
		if (kind === 3) throw new ReadFailure("zstd-frame");

		// RLE 块的载荷只有一个字节，其余块使用声明的字节数
		pos += 3 + (kind === 1 ? 1 : block >> 3);
		if ((block & 1) && (flags & 4)) pos += 4;
		if (pos > bytes.length) throw new ReadFailure("zstd-frame");
		if (firstBlock || (block & 1)) return pos;
	}
}

/**
 * 从已枚举的 Rollout 首行读取目录元数据，首行跨出采样范围时留空
 * @param path 物理分支的明文或压缩文件路径
 * @param thread 文件名中的逻辑线程 ID
 */
export function readRolloutHeader(path: string, thread: string): Record<string, unknown> | undefined {
	const fd = openSync(path, "r");
	try {
		// Zstandard 单块最多 128 KiB，额外预留帧头、块头和校验和
		const limit = 128 * 1024;
		const stat = fstatSync(fd);
		if (!stat.isFile()) return;
		const bytes = Buffer.allocUnsafe(Math.min(stat.size, limit + 32));
		if (readSync(fd, bytes) !== bytes.length) return;

		// 仅解码首个完整块，限制窗口和输出大小，避免为目录加载整份会话
		const compressed = path.toLowerCase().endsWith(".zst");
		const end = compressed ? frameEnd(bytes, 0, true) : bytes.length;
		const raw = compressed ? zstdDecompressSync(bytes.subarray(0, end), {
			finishFlush: constants.ZSTD_e_continue, maxOutputLength: limit,
			params: { [constants.ZSTD_d_windowLogMax]: 26 },
		}) : bytes;

		// 采样只接受完整首行，子线程的 session_id 可指向根会话，文件身份由 id 标识
		const lf = raw.indexOf(10);
		if (lf === -1 && end !== stat.size) return;
		const text = new TextDecoder("utf-8", { fatal: true }).decode(lf < 0 ? raw : raw.subarray(0, lf));
		const record = JSON.parse(text);
		if (record?.type === "session_meta" && record.payload?.id === thread) return record.payload;
	} finally {
		closeSync(fd);
	}
}

/**
 * 依次解压连续的 Zstandard 帧并拼接原始字节
 * @param bytes 原始压缩字节
 */
function decompress(bytes: Buffer): Buffer {
	const parts: Buffer[] = [];
	let total = 0;
	let pos = 0;
	while (pos < bytes.length) {
		const start = pos;
		pos = frameEnd(bytes, start);

		// 连续帧逐个解码，避免同步接口读完首帧就停止
		if (total >= maxBytes) throw new ReadFailure("size");
		const chunk = zstdDecompressSync(bytes.subarray(start, pos), { maxOutputLength: maxBytes - total });
		total += chunk.length;
		parts.push(chunk);
	}
	return parts.length === 1 && parts[0] ? parts[0] : Buffer.concat(parts, total);
}

/** 一次读取产生的会话原文字节和对应的行级元数据 */
export interface ISnapshot {
	/** 与原文字节对应的会话记录和定位信息 */
	file: IRollout;

	/** 解压后的原文字节，指定历史边界时只含对应前缀 */
	raw: Buffer;
}

/**
 * 读取会话文件或指定的历史前缀，生成包含原文和行级元数据的快照
 * @param path 按 Codex 规则命名的明文或压缩文件路径
 * 归档压缩文件如 `D:\.codex\archived_sessions\rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl.zst`
 * @param end 分支要继承的前缀长度，按解压后的字节数计算，省略时读取全文件
 */
export function readSnapshot(path: string, end?: number): ISnapshot {
	const match = rolloutFilename.exec(basename(path));
	if (!match?.[1]) throw new ReadFailure("name");
	try {
		// 比较读取前后的大小和修改时间，拒绝读取过程中被改写的文件
		const before = statSync(path);
		if (!before.isFile() || before.size > maxBytes) throw new ReadFailure("size");
		const bytes = readFileSync(path);
		const after = statSync(path);
		if (bytes.length !== before.size || before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
			throw new ReadFailure("changed");
		}

		// 文件后缀必须与帧标记一致，避免用错误的方式解析内容
		const compressed = bytes.subarray(0, 4).equals(magic);
		if (compressed !== Boolean(match[3])) throw new ReadFailure("container");
		const full = compressed ? decompress(bytes) : bytes;

		// 文件内部的前缀必须在换行符后结束，避免将恰好能解析的半行误作完整记录
		if (end !== undefined && end !== full.length && (!Number.isSafeInteger(end) || end <= 0
			|| end > full.length || full[end - 1] !== 10)) throw new ReadFailure("base-offset");
		const raw = full.subarray(0, end);
		return { file: decode(raw, match[1], match[2] ?? match[1]), raw };
	} catch (error) {
		if (error instanceof ReadFailure) throw error;
		throw new ReadFailure("read-or-decompress");
	}
}
