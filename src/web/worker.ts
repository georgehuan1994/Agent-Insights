import { parentPort, type MessagePort } from "node:worker_threads";
import { ReadFailure } from "../shared/node/errors.js";
import { iterateLocalSession, type ISourceFile } from "../codex/source.js";
import { buildReplay, type IRecordLine, type IReplay } from "../replay/model.js";
import { childStamp } from "../claude/source.js";
import { buildClaudeReplay } from "../claude/replay.js";
import type { TProvider } from "../shared/provider.js";
import type { IHostSources } from "../ued/catalog.js";
import { buildHostReplay, observeNative } from "../ued/replay.js";

/** 解析线程返回的回放数据和来源版本 */
export interface ILoaded {
	/** 省去原始行正文的时间线和行定位信息 */
	replay: IReplay;

	/** 读取快照时各来源路径对应的文件版本标识，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamps: Map<string, string>;

	/** 扫描 Claude Code 主会话前的子代理目录摘要，如 `HURrUmq-vDX3JqaiHCX_rb32viFrbmoph3yVslwaH1E` */
	children?: string;
}

/** 主线程发给解析线程的加载、按行读取或搜索命令 */
export type TQuery = {
	/** 加载分支快照的命令标识 */
	action: "load";

	/** 目标会话所属的产品 */
	provider: TProvider;

	/** 宿主索引选出的记录目录和候选窗口 */
	sources?: IHostSources;

	/**
	 * 产品内的会话或窗口 ID，已去掉缓存键的 `claude:` 或 `ued:` 前缀
	 * Claude Code 子代理如 `123e4567-e89b-12d3-a456-426614174000~demo01`，宿主会话如 `claude~demo01`
	 */
	id: string;

	/** 服务端从目录选出的本机文件路径或宿主目录键，如 `claude~demo01` */
	path: string;

	/** 本机 Codex 会话根目录，如 `D:\.codex\sessions` */
	sessions: string;

	/** 启用 Claude Code 时的配置根目录，如 `D:\.claude` */
	claudeHome?: string;
} | {
	/** 按行读取快照记录的命令标识 */
	action: "record";

	/** 快照内的来源文件短名，如 `A`、`S1`、`W1` */
	file: string;

	/** 从 1 开始的物理行号或快照内记录序号 */
	line: number;
} | {
	/** 搜索快照的命令标识 */
	action: "search";

	/** 服务端转为小写后的关键词或行号定位表达式，如 `a:12[1]` */
	term: string;
};

/** 包含命令和专用回复端口的线程间请求 */
interface IRequest {
	/** 本次请求独占的回复端口 */
	port: MessagePort;

	/** 解析线程要执行的命令 */
	query: TQuery;
}

/** 解析线程对单次请求的响应 */
export interface IReply {
	/** 命令失败时返回的错误码，如 `invalid-source`、`not-found` */
	error?: string;

	/** 命令成功时返回的快照信息、单行记录或搜索结果 */
	value?: ILoaded | IRecordLine | Record<string, number>;
}

/** 按来源短名和行号索引的可见记录，同一行的各内容块共用一个键，如 `A:12` */
const lines = new Map<string, IRecordLine>();

/** 当前解析线程供后续查询使用的回放快照 */
let model: IReplay | undefined;

/**
 * 构建指定分支的回放快照并缓存可查询的原始记录
 * @param query 包含目标会话和来源路径的加载命令
 */
function load(query: Extract<TQuery, {
	/** 仅匹配加载快照的命令标识 */
	action: "load"
}>): ILoaded {
	const stamps = new Map<string, string>();

	/** 依次提供已核验的 Codex 会话来源并登记文件版本 */
	function* sources(): Generator<ISourceFile> {
		for (const source of iterateLocalSession(query.path, query.sessions)) {
			// 校验末端文件的线程身份，拒绝使用读取期间无法确认版本的来源
			if (source.path === query.path && source.file.thread !== query.id) throw new ReadFailure("identity-conflict");
			if (!source.stamp) throw new ReadFailure("changed");
			stamps.set(source.path, source.stamp);
			yield source;

			// 当前文件已转换为回放条目，后续子代理定位只需主链元数据
			source.raw.length = 0;
		}
	}

	// 先记录主会话的子代理目录版本，便于发现解析期间新增的子文件
	const children = query.provider === "claude" && !query.id.includes("~") ? childStamp(query.path) : undefined;
	let replay: IReplay;

	// 宿主回放以索引选出的记录为入口，原生回放先读取产品自身的会话
	if (query.provider === "ued") {
		if (!query.sources) throw new ReadFailure("missing-rollout");
		replay = buildHostReplay(query.sources, query.id, query.sessions, query.claudeHome, stamps);
	} else {
		replay = query.provider === "claude" && query.claudeHome
			? buildClaudeReplay(query.claudeHome, query.id, query.path, stamps) : buildReplay(sources());

		// 确认已读取选定的原生分支后，再附加与该分支关联的宿主证据
		if (!stamps.has(query.path)) throw new ReadFailure("missing-rollout");
		if (query.sources) observeNative(replay, query.sources, query.provider, query.id, stamps);
	}

	// 只缓存回放条目引用的记录，向主线程返回时间线时移除行正文
	for (const round of replay.rounds) {
		for (const item of round.entries) {
			for (const line of item.lines) {
				// 同行多个工具共用完整原文，分块下标仅属于各自的时间线条目
				const key = (line.source ?? round.source) + ":" + line.line;
				if (!lines.has(key)) lines.set(key, { ...line, block: undefined });
				line.raw = "";
			}
		}
	}
	model = replay;
	return { replay, stamps, children };
}

/**
 * 判断指定条目引用的记录内容是否匹配关键词
 * @param row 包含遮盖后原文的物理行
 * @param ref 当前条目对该行的引用
 * @param needle 小写查询词
 */
function contains(row: IRecordLine | undefined, ref: IRecordLine, needle: string): boolean {
	// 先检查整行，未指定内容块时可直接使用整行的匹配结果
	if (!row?.raw.toLowerCase().includes(needle)) return false;
	if (ref.block === undefined) return true;

	// 多个工具共用一行时，只在公共字段和当前块中复查，避免命中其他工具的参数
	const record = JSON.parse(row.raw);
	const blocks = record.message?.content;
	if (!Array.isArray(blocks) || blocks.length < 2) return true;
	record.message.content = [blocks[ref.block]];
	return JSON.stringify(record).toLowerCase().includes(needle);
}

/**
 * 按关键词或行号定位表达式搜索回放条目
 * @param replay 当前 Worker 持有的快照
 * @param term 关键词或行号定位表达式，如 `L12`、`A:12`、`A:12[1]`
 * @returns 条目定位键到首个匹配行号的映射，如 `{"A-12-1":12}`
 */
function search(replay: IReplay, term: string): Record<string, number> {
	// 定位表达式可指定来源标签和内容块下标，其余输入按字面文本匹配
	const needle = term.trim().toLowerCase();
	const location = /^(?:([a-z]+\d*)\s*[:：]\s*l?|l)(\d+)(?:\[(\d+)\])?$/.exec(needle);
	const hits: Record<string, number> = {};
	for (const round of replay.rounds) {
		for (const item of round.entries) {
			for (const ref of item.lines) {
				const label = ref.source ?? round.source;
				if (location?.[1] && location[1] !== label.toLowerCase()) continue;
				const row = lines.get(label + ":" + ref.line);

				// 按行定位时只比较位置，普通搜索同时检查条目标题、正文和关联原始记录
				if (location ? ref.line === Number(location[2]) && (!location[3] || ref.block === Number(location[3]))
					: item.title.toLowerCase().includes(needle) || item.text.toLowerCase().includes(needle)
						|| contains(row, ref, needle)) {
					// 保存首个匹配行，便于打开条目时定位到对应的调用或返回记录
					hits[item.key] = ref.line;
					break;
				}
			}
		}
	}
	return hits;
}

/**
 * 执行解析线程收到的命令并返回响应
 * @param query 加载、读取或搜索请求
 */
function answer(query: TQuery): IReply {
	// 每个 Worker 只装载一个快照，保持后续查询使用同一版本
	if (query.action === "load" && !model) return { value: load(query) };
	if (!model) return { error: "expired" };

	// 只在已加载的快照中检索和取行，避免将查询参数解释为磁盘路径
	if (query.action === "search") return { value: search(model, query.term) };
	if (query.action === "record") {
		const value = lines.get(query.file + ":" + query.line);
		if (value) return { value };
	}
	return { error: "not-found" };
}

/**
 * 将解析异常转换为可返回主线程的错误码
 * @param error 内部错误
 */
function code(error: unknown): string {
	// 隐藏系统异常中的路径和正文，只保留已知的读取失败分类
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
 * 通过请求专用端口发送执行结果或错误码
 * @param request 主线程传递的命令及回复端口
 */
function handle({ query, port }: IRequest): void {
	try {
		port.postMessage(answer(query));
	} catch (error) {
		port.postMessage({ error: code(error) });
	} finally {
		// 每个端口只服务一次请求，回复后立即释放
		port.close();
	}
}

parentPort?.on("message", handle);
