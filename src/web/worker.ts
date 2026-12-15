import { parentPort, type MessagePort } from "node:worker_threads";
import { ReadFailure } from "../shared/node/errors.js";
import { iterateLocalSession, type ISourceFile } from "../codex/source.js";
import { buildReplay } from "../replay/model.js";
import { childStamp } from "../claude/source.js";
import { buildClaudeReplay } from "../claude/replay.js";
import type { TClaudeReplay, TCodexReplay, THostReplay, TRecordLine, TReplay } from "../shared/replay.js";
import type { IHostSources } from "../ued/catalog.js";
import { buildHostReplay, observeNative } from "../ued/replay.js";

/** 解析线程返回的快照，只有 Claude 主会话需要监测子代理目录 */
export type TWorkerLoaded = {
	/** 来源路径对应的版本标识，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamps: Map<string, string>;
} & ({
	/** 从会话主链和直属子线程重建 */
	provider: "codex";

	/** 已移除原始正文的时间线 */
	replay: TCodexReplay;

	/** 不依赖 Claude 子代理目录 */
	children?: never;
} | {
	/** 从宿主索引重建 */
	provider: "ued";

	/** 已完成原生关联的宿主观察 */
	replay: THostReplay;

	/** 宿主按来源范围和文件版本检测变化 */
	children?: never;
} | ({
	/** Claude Code 主会话或子代理 */
	provider: "claude";
} & ({
	/** 主会话回放 */
	replay: TClaudeReplay & {
		/** 主会话需要探测新增的子代理 */
		standaloneAgent: false;
	};

	/** 扫描前的子代理目录摘要，无法确认时为空字符串 */
	children: string;
} | {
	/** 单独打开的子代理 */
	replay: TClaudeReplay & {
		/** 独立子代理只观察已打开的来源 */
		standaloneAgent: true;
	};

	/** 不检查同级子代理目录 */
	children?: never;
})));

/** 根据产品提供加载一个快照所需的来源 */
type TLoad = {
	/** 加载分支快照的命令标识 */
	action: "load";

	/** 去掉缓存前缀的会话或宿主目录标识，如 `claude~demo01` */
	id: string;
} & (({
	/** 服务端选中的原生文件路径 */
	path: string;

	/** 用于核验补充关联的宿主范围 */
	sources?: IHostSources;
} & ({
	/** 根据末端文件读取 Codex 主链 */
	provider: "codex";

	/** 本机 Codex 会话根目录，如 `D:\.codex\sessions` */
	sessions: string;
} | {
	/** 读取 Claude Code 会话 */
	provider: "claude";

	/** 已启用的 Claude Code 配置根目录，如 `D:\.claude` */
	claudeHome: string;
})) | {
	/** 宿主以目录键定位，不接收文件路径 */
	provider: "ued";

	/** 宿主索引核准的历史记录和候选窗口 */
	sources: IHostSources;

	/** 核验 Codex 证据时使用的会话根目录 */
	sessions: string;

	/** 核验 Claude Code 证据时使用的配置根目录，未启用时省略 */
	claudeHome?: string;

	/** 禁止把宿主目录键作为文件路径读取 */
	path?: never;
});

/** 主线程发给解析线程的加载、按行读取或搜索命令 */
export type TQuery = TLoad | {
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

/** 每种命令成功后返回的数据 */
interface IResults {
	/** 加载完成的内部快照 */
	load: TWorkerLoaded;

	/** 按行读取的正文，不带内容块下标 */
	record: TRecordLine;

	/** 首个匹配行号，按时间线条目键索引 */
	search: Record<string, number>;
}

/** 由请求的命令标识决定成功结果 */
export type TResult<Q extends TQuery> = IResults[Q["action"]];

/** 解析线程对单次命令的回复 */
export type TReply<T> = {
	/** 命令成功 */
	ok: true;

	/** 与命令匹配的结果 */
	value: T;

	/** 成功时不能携带错误码 */
	error?: never;
} | {
	/** 命令失败 */
	ok: false;

	/** 可传递的错误码，如 `expired` */
	error: string;

	/** 失败时不能携带查询结果 */
	value?: never;
};

/** 按来源短名和行号索引的可见记录，同一行的各内容块共用一个键，如 `A:12` */
const lines = new Map<string, TRecordLine>();

/** 当前解析线程供后续查询使用的回放快照 */
let model: TReplay | undefined;

/**
 * 依次提供已核验的 Codex 会话来源并登记文件版本
 * @param query 已确认末端文件的 Codex 加载命令
 * @param stamps 本次快照的来源版本表
 */
function* sources(query: Extract<TLoad, {
	/** 只接受 Codex 加载参数 */
	provider: "codex";
}>, stamps: Map<string, string>): Generator<ISourceFile> {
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

/**
 * 在读取前记录来源范围，按产品重建时间线
 * @param query 含已核准的文件路径或宿主目录键的加载命令
 */
function assemble(query: TLoad): TWorkerLoaded {
	const stamps = new Map<string, string>();
	switch (query.provider) {
		case "codex":
			return { provider: "codex", replay: buildReplay(sources(query, stamps)), stamps };
		case "ued":
			return { provider: "ued", replay: buildHostReplay(query.sources, query.id, query.sessions, query.claudeHome, stamps), stamps };
		case "claude": {
			// 先取摘要，避免错过解析期间新增的子文件
			const children = query.id.includes("~") ? undefined : childStamp(query.path);
			const replay = buildClaudeReplay(query.claudeHome, query.id, query.path, stamps);
			if (replay.standaloneAgent) return { provider: "claude", replay: { ...replay, standaloneAgent: true }, stamps };
			if (children === undefined) throw new ReadFailure("identity-conflict");
			return { provider: "claude", replay: { ...replay, standaloneAgent: false }, stamps, children };
		}
	}
}

/**
 * 关联来源并缓存当前快照可查询的原始记录
 * @param query 当前线程唯一一次加载的命令
 */
function load(query: TLoad): TWorkerLoaded {
	const result = assemble(query);
	const { replay, stamps } = result;

	// 已读取选定的原生分支后，再附加与该分支关联的宿主证据
	if (query.provider !== "ued" && replay.provider !== "ued") {
		if (!stamps.has(query.path)) throw new ReadFailure("missing-rollout");
		if (query.sources) observeNative(replay, query.sources, query.provider, query.id, stamps);
	}

	// 只缓存回放条目引用的记录，向主线程返回时间线时移除行正文
	for (const round of replay.rounds) {
		for (const item of round.entries) {
			for (const line of item.lines) {
				// 同行多个工具共用完整原文，分块下标仅属于各自的时间线条目
				const key = (line.source ?? round.source) + ":" + line.line;
				if (!lines.has(key)) lines.set(key, line.sourceKind === "claude" ? { ...line, block: undefined } : { ...line });
				line.raw = "";
			}
		}
	}
	model = replay;
	return result;
}

/**
 * 判断指定条目引用的记录内容是否匹配关键词
 * @param row 包含遮盖后原文的物理行
 * @param ref 当前条目对该行的引用
 * @param needle 小写查询词
 */
function contains(row: TRecordLine | undefined, ref: TRecordLine, needle: string): boolean {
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
function search(replay: TReplay, term: string): Record<string, number> {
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
function answer(query: TQuery): TReply<TResult<TQuery>> {
	// 每个 Worker 只装载一个快照，保持后续查询使用同一版本
	if (query.action === "load" && !model) return { ok: true, value: load(query) };
	if (!model) return { ok: false, error: "expired" };

	// 只在已加载的快照中检索和取行，避免将查询参数解释为磁盘路径
	if (query.action === "search") return { ok: true, value: search(model, query.term) };
	if (query.action === "record") {
		const value = lines.get(query.file + ":" + query.line);
		if (value) return { ok: true, value };
	}
	return { ok: false, error: "not-found" };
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
		port.postMessage({ ok: false, error: code(error) } satisfies TReply<never>);
	} finally {
		// 每个端口只服务一次请求，回复后立即释放
		port.close();
	}
}

parentPort?.on("message", handle);
