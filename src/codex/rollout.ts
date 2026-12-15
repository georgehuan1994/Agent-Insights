import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const maxBytes: number = 256 * 1024 * 1024;
const magic: Buffer = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const uuid: string = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
/** 文件名捕获组依次为线程 ID、可选物理 ID 和可选压缩后缀 */
export const rolloutFilename: RegExp = new RegExp("^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(" + uuid
	+ ")(?:_(" + uuid + "))?\\.jsonl(\\.zst)?$", "i");

/** 仅保留跨事件关联和时序检验所需的元数据，ID 不直接对外发布 */
export interface Evidence {
	/** 从 1 开始的原始行号 */
	line: number;
	/** 解压后行末下一字节的位置 */
	end: number;
	/** 本文件持久化序号，缺失时不使用行号替代 */
	ordinal?: number;
	/** 原始落盘时间，毫秒 */
	time?: number;
	/** 限定词表中的观测类型 */
	kind: string;
	/** 事件显式声明的执行线程 */
	owner?: string;
	/** 事件显式声明的轮次 */
	turn?: string;
	/** 跨线程的根轮次 */
	root?: string;
	/** 按类型解释为调用、执行条目、响应或压缩响应的 ID */
	ref?: string;
	/** 子代理活动指向的线程 */
	peer?: string;
	/** 条目实际开始时间，毫秒 */
	start?: number;
	/** 条目实际完成时间，毫秒 */
	finish?: number;
	/** 命令进程的退出码 */
	exit?: number;
	/** 终态报告的总毫秒数 */
	duration?: number;
	/** 单次响应的总 token 数，缺失时不填零 */
	tokens?: number;
}

interface Prefix {
	/** 前缀所在的物理 rollout ID */
	source: string;
	/** 不包含该序号 */
	until: number;
	/** 解压后的前缀字节数 */
	offset: number;
}

export interface Rollout {
	/** 文件名末段的物理 ID */
	id: string;
	/** 首行确定的线程 ID */
	thread: string;
	/** 根会话 ID，子线程可能与自身线程 ID 不同 */
	session?: string;
	/** 子代理的直接父线程 */
	parent?: string;
	/** 逻辑分叉来源 */
	fork?: string;
	/** 子线程自身历史起点 */
	boundary?: number;
	/** 边界覆盖了有明确本线程证据的旧记录，无法按该字段丢弃前缀 */
	boundaryConflict?: boolean;
	/** 物理前缀引用 */
	base?: Prefix;
	/** 未闭合的损坏末行行号 */
	tail?: number;
	/** 包括继承历史的逐行投影 */
	rows: Evidence[];
}

/** 对外诊断只暴露固定原因和行号 */
export class ReadFailure extends Error {
	/** 失败发生的物理行，容器错误为 0 */
	readonly line: number;

	/**
	 * 屏蔽 JSON 和文件系统异常携带的原文
	 * @param reason 固定的异常分类
	 * @param line 物理行号
	 */
	constructor(reason: string, line = 0) {
		super(reason);
		this.line = line;
	}
}

/**
 * 检查对象边界，避免把数组或字符串当作事件
 * @param value JSON 字段
 */
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReadFailure("shape");
	return value as Record<string, unknown>;
}

/**
 * 只接受非空字符串键
 * @param value 待关联的 ID
 */
function id(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 提取序号、偏移和计数的非负安全整数
 * @param value 原始数值
 */
function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 读取物理前缀引用，字段不全不能猜测切点
 * @param value 首条元数据的 history_base
 */
function prefix(value: unknown): Prefix | undefined {
	if (value == null) return undefined;
	const base = object(value);
	const source = id(base.thread_id);
	const until = count(base.end_ordinal_exclusive);
	const offset = count(base.end_byte_offset);
	if (!source || until === undefined || offset === undefined) throw new ReadFailure("base-shape", 1);
	return { source, until, offset };
}

const direct = new Set(["session_meta", "turn_context", "token_usage_record", "compacted",
	"inter_agent_communication_metadata", "world_state", "retained_context"]);
const events = new Set(["task_started", "turn_aborted", "task_complete", "thread_settings_applied",
	"token_count", "thread_rolled_back", "thread_goal_updated"]);
const responses = new Set(["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"]);
const items = new Set(["CommandExecution", "FileChange", "McpToolCall", "CollabAgentToolCall",
	"ContextCompaction", "AgentMessage", "UserMessage", "ImageView", "Plan", "Extension"]);

/**
 * 按外层类型决定字段语义，跳过正文、指令、参数和结果
 * @param row 保留物理定位的事件
 * @param type 外层记录的类型
 * @param data 外层记录的 payload
 */
function project(row: Evidence, type: string, data: Record<string, unknown>): void {
	const tag = id(data.type) ?? "";
	if (type === "response_item") {
		row.kind = responses.has(tag) ? tag : "other_response";
		if (responses.has(tag)) row.ref = id(data.call_id);
		return;
	}
	row.turn = id(data.turn_id);
	row.root = id(data.root_turn_id);
	if (type === "event_msg") {
		if (tag !== "item_completed") {
			row.kind = events.has(tag) ? tag : "other_event";
			if (tag === "task_complete") row.duration = count(data.duration_ms);
			return;
		}
		const item = object(data.item);
		const name = id(item.type) ?? "";
		row.kind = items.has(name) ? name : "other_item";
		row.owner = id(data.thread_id);
		row.ref = id(item.id);
		row.start = count(data.started_at_ms) || undefined;
		row.finish = count(data.completed_at_ms) || undefined;
		if (name === "CommandExecution" && typeof item.exit_code === "number" && Number.isSafeInteger(item.exit_code)) {
			row.exit = item.exit_code;
		}
		if (name === "SubAgentActivity") {
			row.peer = id(item.agent_thread_id);
			row.kind = ["started", "interacted", "completed"].includes(id(item.kind) ?? "")
				? "agent_" + String(item.kind) : "agent_other";
		}
		return;
	}
	row.kind = direct.has(type) ? type : "unknown";
	if (type === "token_usage_record") {
		row.owner = id(data.thread_id);
		row.ref = id(data.response_id);
		if (data.usage != null) row.tokens = count(object(data.usage).total_tokens);
	}
	if (type === "compacted") row.ref = id(data.compaction_response_id);
}

/**
 * 解析解压后的字节，保留截断末行前的有效记录
 * @param raw JSONL 字节
 * @param thread 文件名的首个 ID
 * @param physical 文件名的末个 ID
 */
function decode(raw: Buffer, thread: string, physical: string): Rollout {
	const rows: Evidence[] = [];
	const file: Rollout = { id: physical, thread, rows };
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	for (let pos = 0; pos < raw.length;) {
		const lf = raw.indexOf(10, pos);
		const end = lf < 0 ? raw.length : lf + 1;
		const line = rows.length + 1;
		let value: unknown;
		try {
			value = JSON.parse(utf8.decode(raw.subarray(pos, end)));
		} catch {
			// 仅容忍文件末尾没有换行的残片，完整坏行会使跨行配对失真
			if (lf < 0 && rows.length) {
				file.tail = line;
				break;
			}
			throw new ReadFailure("json", line);
		}
		try {
			const record = object(value);
			const data = object(record.payload);
			const type = id(record.type);
			if (!type) throw new ReadFailure("shape");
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
			const ordinal = count(record.ordinal);
			const previous = rows.at(-1)?.ordinal;
			if ((record.ordinal != null && ordinal === undefined) || (line > 1 && (previous === undefined
				? ordinal !== undefined : ordinal !== previous + 1))) throw new ReadFailure("ordinal");
			const ms = Date.parse(id(record.timestamp) ?? "");
			const row: Evidence = { line, end, ordinal, time: Number.isFinite(ms) ? ms : undefined, kind: "unknown" };
			project(row, type, data);
			rows.push(row);
		} catch (error) {
			throw new ReadFailure(error instanceof ReadFailure ? error.message : "shape", line);
		}
		pos = end;
	}
	if (!rows.length) throw new ReadFailure("empty");
	if (file.boundary !== undefined && rows[0]?.ordinal === undefined) throw new ReadFailure("boundary", 1);
	if (file.boundary !== undefined) {
		const last = rows.at(-1)?.ordinal;
		let localEvidence = false;
		let metadataCount = 0;
		for (const row of rows) {
			if (row.kind === "session_meta") metadataCount++;
			if (row.owner === thread && row.ordinal !== undefined && row.ordinal < file.boundary) localEvidence = true;
		}
		// 旧样本中存在边界恰在文件末尾之后、却有本线程条目的情形
		if (last !== undefined && file.boundary === last + 1 && localEvidence && file.parent && !file.fork && metadataCount === 1) {
			file.boundaryConflict = true;
		} else if (localEvidence || (last !== undefined && file.boundary > last + 1)) {
			throw new ReadFailure("boundary-conflict", 1);
		}
	}
	return file;
}

/**
 * 核对标准 Zstandard 帧和末块是否完整，压缩内容与校验和交给 zlib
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
		const single = (flags >> 5) & 1;
		const sizeFlag = flags >> 6;
		const dictionary = flags & 3;
		pos += 5 + (1 - single) + (dictionary ? 1 << (dictionary - 1) : 0) + (sizeFlag ? 1 << sizeFlag : single);
		for (;;) {
			if (pos + 3 > bytes.length) throw new ReadFailure("zstd-frame");
			const block = bytes.readUIntLE(pos, 3);
			const kind = (block >> 1) & 3;
			if (kind === 3) throw new ReadFailure("zstd-frame");
			// RLE 块只占一个字节，其余块直接使用声明的长度
			pos += 3 + (kind === 1 ? 1 : block >> 3);
			if (block & 1) break;
		}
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

export interface Snapshot {
	/** 与原文使用同一批字节的定位信息 */
	file: Rollout;
	/** 按解压后物理偏移截取的原文，仅供本机查看 */
	raw: Buffer;
}

/**
 * 从一次稳定读取生成原文字节和行级投影
 * @param path Codex 标准名称的明文或压缩文件
 * @param end 上层分支声明的排他字节边界，省略时读取全文件
 */
export function readSnapshot(path: string, end?: number): Snapshot {
	const match = rolloutFilename.exec(basename(path));
	if (!match?.[1]) throw new ReadFailure("name");
	try {
		const before = statSync(path);
		if (!before.isFile() || before.size > maxBytes) throw new ReadFailure("size");
		const bytes = readFileSync(path);
		const after = statSync(path);
		if (bytes.length !== before.size || before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
			throw new ReadFailure("changed");
		}
		const compressed = bytes.subarray(0, 4).equals(magic);
		if (compressed !== Boolean(match[3])) throw new ReadFailure("container");
		const full = compressed ? decompress(bytes) : bytes;
		// 不把行内恰好合法的 JSON 前半段误作完整父级记录
		if (end !== undefined && end !== full.length && (!Number.isSafeInteger(end) || end <= 0
			|| end > full.length || full[end - 1] !== 10)) throw new ReadFailure("base-offset");
		const raw = full.subarray(0, end);
		return { file: decode(raw, match[1], match[2] ?? match[1]), raw };
	} catch (error) {
		if (error instanceof ReadFailure) throw error;
		throw new ReadFailure("read-or-decompress");
	}
}

/**
 * 只读分析一次本地文件快照，不恢复客户端会话
 * @param path Codex 标准名称的明文或压缩文件
 */
export function readRollout(path: string): Rollout {
	return readSnapshot(path).file;
}
