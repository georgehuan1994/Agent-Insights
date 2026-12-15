import { parentPort, type MessagePort } from "node:worker_threads";
import { ReadFailure } from "../codex/rollout.js";
import { iterateLocalSession, type SourceFile } from "../codex/source.js";
import { buildReplay, type RecordLine, type Replay } from "../replay/model.js";

export interface Loaded {
	/** 仅携带时间线和行定位信息，原文保留在 Worker */
	replay: Replay;
	/** 与文件读取使用同一时点的元数据，用于后续的轻量轮询 */
	stamps: Map<string, string>;
}

export type Query = {
	/** 加载本机物理分支 */
	action: "load";
	/** 要求首行与所选线程 ID 一致 */
	id: string;
	/** 服务端已解析出的物理文件路径 */
	path: string;
	/** 本机 sessions 根目录 */
	sessions: string;
} | {
	/** 读取页面中可见的原始行 */
	action: "record";
	/** 快照内的文件标签 */
	file: string;
	/** 从 1 开始的原文件行号 */
	line: number;
} | {
	/** 搜索当前快照 */
	action: "search";
	/** 用户提供的字面搜索词或行号 */
	term: string;
};

interface Request {
	/** 每个请求独占的回复通道 */
	port: MessagePort;
	/** 仅服务器内部可构造的命令 */
	query: Query;
}

export interface Reply {
	/** 不含文件内容的固定错误码 */
	error?: string;
	/** 按命令分别返回时间线、单条原文或行号表 */
	value?: Loaded | RecordLine | Record<string, number>;
}

// 每个 Worker 只解析一个快照，避免后续查询混入其他线程或文件的新版本
const lines = new Map<string, RecordLine>();
let model: Replay | undefined;

/**
 * 一次读取中提取页面可用信息，未投影和未遮盖的私密行不入缓存
 * @param query 已核准的线程 ID 和来源路径
 */
function load(query: Extract<Query, { action: "load" }>): Loaded {
	const stamps = new Map<string, string>();
	/** 每个来源完成投影即释放其原始行，后续子代理定位只依赖主链的元数据 */
	function* sources(): Generator<SourceFile> {
		for (const source of iterateLocalSession(query.path, query.sessions)) {
			if (source.path === query.path && source.file.thread !== query.id) throw new ReadFailure("identity-conflict");
			if (!source.stamp) throw new ReadFailure("changed");
			stamps.set(source.path, source.stamp);
			yield source;
			source.raw.length = 0;
		}
	}
	const replay = buildReplay(sources());
	if (!stamps.has(query.path)) throw new ReadFailure("missing-rollout");
	for (const round of replay.rounds) {
		for (const item of round.entries) {
			for (const line of item.lines) {
				lines.set(round.source + ":" + line.line, { ...line });
				line.raw = "";
			}
		}
	}
	model = replay;
	return { replay, stamps };
}

/**
 * 返回命中条目及优先展示的关联行，保留模型调用与返回之间的区别
 * @param replay 当前 Worker 持有的快照
 * @param term 输入的关键词、L19 或 C:19 等定位表达式
 */
function search(replay: Replay, term: string): Record<string, number> {
	const needle = term.trim().toLowerCase();
	const location = /^(?:([a-z]+\d*)\s*[:：]\s*l?|l)(\d+)$/.exec(needle);
	const hits: Record<string, number> = {};
	for (const round of replay.rounds) {
		if (location?.[1] && location[1] !== round.source.toLowerCase()) continue;
		for (const item of round.entries) {
			for (const ref of item.lines) {
				const row = lines.get(round.source + ":" + ref.line);
				if (location ? ref.line === Number(location[2])
					: item.title.toLowerCase().includes(needle) || item.text.toLowerCase().includes(needle)
						|| row?.raw.toLowerCase().includes(needle)) {
					hits[item.key] = ref.line;
					break;
				}
			}
		}
	}
	return hits;
}

/**
 * 只从完成投影的快照读取，不根据 HTTP 参数拼接磁盘路径
 * @param query 加载、读取或搜索请求
 */
function answer(query: Query): Reply {
	if (query.action === "load" && !model) return { value: load(query) };
	if (!model) return { error: "expired" };
	if (query.action === "search") return { value: search(model, query.term) };
	if (query.action === "record") {
		const value = lines.get(query.file + ":" + query.line);
		if (value) return { value };
	}
	return { error: "not-found" };
}

/**
 * 禁止将解析异常、系统错误或文件正文传给服务端日志
 * @param error 内部错误
 */
function code(error: unknown): string {
	if (!(error instanceof ReadFailure)) return "worker";
	switch (error.message) {
		case "changed":
		case "size":
			return error.message;
		case "base-shape":
		case "base-offset":
		case "missing-rollout":
		case "duplicate-rollout":
		case "invalid-history":
			return "invalid-history";
		default:
			return "invalid-source";
	}
}

/**
 * 请求通过独立的 MessagePort 回复，结束时释放监听器
 * @param request 主线程传递的命令及回复端口
 */
function handle({ query, port }: Request): void {
	try {
		port.postMessage(answer(query));
	} catch (error) {
		port.postMessage({ error: code(error) });
	} finally {
		port.close();
	}
}

parentPort?.on("message", handle);
