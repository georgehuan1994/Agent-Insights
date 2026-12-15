import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const maxBytes: number = 256 * 1024 * 1024;
const magic: Buffer = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const uuid: string = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";

/**
 * Codex 会话文件名模式，依次捕获逻辑线程 ID、可选的物理文件 ID 和可选的压缩后缀
 * 双 ID 的压缩文件如 `rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000_123e4567-e89b-12d3-a456-426614174001.jsonl.zst`
 */
export const rolloutFilename: RegExp = new RegExp("^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(" + uuid
	+ ")(?:_(" + uuid + "))?\\.jsonl(\\.zst)?$", "i");

/** 单条 Codex 记录的原文位置、事件类型与关联信息 */
export interface IEvidence {
	/** 原文件行号，从 1 开始 */
	line: number;

	/** 解压后该行末尾下一字节的偏移量 */
	end: number;

	/** 记录中的连续序号，分支首行可从非零值开始，旧格式可省略 */
	ordinal?: number;

	/** 记录写入时间戳，单位为毫秒 */
	time?: number;

	/** 回放事件类型，如 `function_call`、`CommandExecution`、`agent_started`，未识别时为 `unknown` */
	kind: string;

	/** 记录中声明的执行线程 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	owner?: string;

	/** 记录中声明的轮次 ID，如 `turn_demo01` */
	turn?: string;

	/** 关联原始记录的标识，工具调用 ID 如 `call_demo01`，助手消息 ID 如 `msg_demo01` */
	ref?: string;

	/** 活动涉及的代理线程 ID，如 `123e4567-e89b-12d3-a456-426614174002` */
	peer?: string;

	/** 条目开始时间戳，单位为毫秒 */
	start?: number;

	/** 条目完成时间戳，单位为毫秒 */
	finish?: number;

	/** 命令进程的退出码 */
	exit?: number;

	/** 轮次完成记录中的总耗时，单位为毫秒 */
	duration?: number;
}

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
	rows: IEvidence[];
}

/** 会话读取或校验失败时携带错误类别和行号的异常 */
export class ReadFailure extends Error {
	/** 出错记录的物理行号，未定位到具体行时为 0 */
	readonly line: number;

	/**
	 * 根据错误类别和出错行号创建读取异常
	 * @param reason 读取失败的错误码，如 `identity-conflict`
	 * @param line 出错行号，默认为 0
	 */
	public constructor(reason: string, line = 0) {
		// 仅传递约定的错误类别，避免将底层异常中的文件路径或原文暴露给调用方
		super(reason);
		this.line = line;
	}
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

const events = new Set(["task_started", "turn_aborted", "task_complete"]);
const responses = new Set(["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"]);
const items = new Set(["CommandExecution", "FileChange", "McpToolCall", "CollabAgentToolCall",
	"ContextCompaction", "AgentMessage", "UserMessage", "ImageView", "Plan", "Extension"]);

/**
 * 从原始记录中提取回放所需的事件类型和关联信息
 * @param row 待补充事件信息的行记录
 * @param type 外层记录的类型，如 `event_msg`、`response_item`
 * @param data 外层记录的载荷，如 `{"type":"task_started","turn_id":"turn_demo01"}`
 */
function project(row: IEvidence, type: string, data: Record<string, unknown>): void {
	const tag = id(data.type) ?? "";

	// 模型响应只记录调用标识和消息类型，参数、结果及正文仍保留在原始行中
	if (type === "response_item") {
		if (responses.has(tag)) {
			row.kind = tag;
			row.ref = id(data.call_id);
		} else if (tag === "message") {
			row.kind = tag;
		}
		return;
	}
	row.turn = id(data.turn_id);
	if (type === "event_msg") {
		// 轮次的开始、完成和中止由事件类型标识，完成事件还可能提供耗时
		if (tag !== "item_completed") {
			if (events.has(tag)) row.kind = tag;
			if (tag === "task_complete") row.duration = count(data.duration_ms);
			return;
		}

		// 完成条目的实际类型来自 item，所属线程和时间则由外层记录提供
		const item = object(data.item);
		const name = id(item.type) ?? "";
		if (items.has(name)) row.kind = name;
		row.owner = id(data.thread_id);
		if (name === "AgentMessage") row.ref = id(item.id);
		row.start = count(data.started_at_ms) || undefined;
		row.finish = count(data.completed_at_ms) || undefined;
		if (name === "CommandExecution" && typeof item.exit_code === "number" && Number.isSafeInteger(item.exit_code)) {
			row.exit = item.exit_code;
		}

		// 把子代理活动拆成启动、交互和完成，无法识别的活动保留为其他类型
		if (name === "SubAgentActivity") {
			row.peer = id(item.agent_thread_id);
			row.kind = ["started", "interacted", "completed"].includes(id(item.kind) ?? "")
				? "agent_" + String(item.kind) : "agent_other";
		}
		return;
	}
	if (type === "session_meta" || type === "compacted") row.kind = type;
	if (type === "token_usage_record") {
		// 用量记录中的线程 ID 仍能证明子代理继承边界与本地执行冲突
		row.owner = id(data.thread_id);
		if (data.usage != null) object(data.usage);
	}
}

/**
 * 将 JSONL 字节解析为带有行号和字节偏移的会话记录
 * @param raw JSONL 字节
 * @param thread 逻辑线程 ID，取文件名中的第一个 UUID
 * @param physical 物理文件 ID，取文件名中的最后一个 UUID，只有一个 UUID 时与线程 ID 相同
 */
function decode(raw: Buffer, thread: string, physical: string): IRollout {
	const rows: IEvidence[] = [];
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
			const row: IEvidence = { line, end, ordinal, time: Number.isFinite(ms) ? ms : undefined, kind: "unknown" };
			project(row, type, data);
			rows.push(row);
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
			if (row.owner === thread && row.ordinal !== undefined && row.ordinal < file.boundary) localEvidence = true;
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
 * 依次解压连续的 Zstandard 帧并拼接原始字节
 * @param bytes 原始压缩字节
 */
function decompress(bytes: Buffer): Buffer {
	// Node 22 的同步解压在截断时可能只返回前几个完整块，按 RFC 8878 §3.1.1 先核对边界
	const parts: Buffer[] = [];
	let total = 0;
	let pos = 0;
	while (pos < bytes.length) {
		const start = pos;
		if (!bytes.subarray(pos, pos + 4).equals(magic)) throw new ReadFailure("zstd-frame");
		const flags = bytes[pos + 4];
		if (flags === undefined || (flags & 8)) throw new ReadFailure("zstd-frame");

		// 按帧头标志计算可选窗口、字典 ID 和内容长度字段占用的字节数
		const single = (flags >> 5) & 1;
		const sizeFlag = flags >> 6;
		const dictionary = flags & 3;
		pos += 5 + (1 - single) + (dictionary ? 1 << (dictionary - 1) : 0) + (sizeFlag ? 1 << sizeFlag : single);

		// 逐块检查头部和载荷长度，直到读到末块标志
		for (;;) {
			if (pos + 3 > bytes.length) throw new ReadFailure("zstd-frame");
			const block = bytes.readUIntLE(pos, 3);
			const kind = (block >> 1) & 3;
			if (kind === 3) throw new ReadFailure("zstd-frame");

			// RLE 块的载荷只有一个字节，其余块使用声明的字节数
			pos += 3 + (kind === 1 ? 1 : block >> 3);
			if (block & 1) break;
		}

		// 帧尾可能带有四字节校验和，须计入当前帧的长度
		if (flags & 4) pos += 4;
		if (pos > bytes.length) throw new ReadFailure("zstd-frame");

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
