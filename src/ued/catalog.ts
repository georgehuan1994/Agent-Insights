import { lstatSync, readFileSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import type { THostCatalog, THostSession } from "../shared/catalog.js";
import { sourceStamp } from "../shared/node/source.js";
import { ReadFailure } from "../shared/node/errors.js";
import { protectLine } from "../shared/privacy.js";
import { listChanges } from "./changes.js";
import { parseProtocol } from "./protocol.js";

/** 从 UED 历史记录提取的单条会话目录信息 */
export interface IHistoryRow {
	/** 由后端名称和外层会话 ID 组成的目录键，如 `claude~demo01` */
	id: string;

	/** 历史记录所在的状态文件路径，如 `D:\Universe Editor\state.json` */
	path: string;

	/** 读取历史时的状态文件版本标记，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamp: string;

	/** 历史记录在原数组中的下标，从 0 开始 */
	index: number;

	/** 过滤敏感内容后的会话标题 */
	name: string;

	/** 用于显示和分组的工作目录，如 `D:\Projects\demo` */
	cwd: string;

	/** 最近活动的时间戳，单位为毫秒 */
	updated: number;

	/** 历史记录中的原生会话路径，仅用于核对文件名，Claude 文件名如 `123e4567-e89b-12d3-a456-426614174000.jsonl` */
	transcript?: string;
}

/** 枚举窗口日志时取得的文件元数据 */
interface IWindowInfo {
	/** 由启动时间和窗口名组成的窗口标识，如 `window~20260102T030405~window-3` */
	id: string;

	/** 按快照内枚举顺序分配的日志简称，如 `W1` */
	label: string;

	/** 窗口协议日志的文件路径，如 `D:\Universe Editor\logs\20260102T030405\window-3\acpProtocol.log` */
	path: string;

	/** 日志文件的身份和版本标记，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamp: string;

	/** 日志最后修改的时间戳，单位为毫秒 */
	updated: number;
}

/** 刚枚举到且尚未交给索引线程处理的窗口 */
interface IPendingWindow extends IWindowInfo {
	/** 当前尚无会话索引 */
	state: "pending";
}

/** 窗口索引线程返回的结果，成功读取的空窗口与不可读窗口分开处理 */
type TIndexedWindow = IWindowInfo & ({
	/** 已完成会话索引 */
	state: "ready";

	/** 外层会话和内层 SDK 会话的目录键，可为空数组，单个键如 `claude~demo01` */
	sessions: string[];

	/** 由窗口发起并收到成功新建响应的 Codex 线程 ID，不含后端前缀 */
	createdCodex: string[];
} | {
	/** 窗口日志读取或解析失败 */
	state: "failed";
});

/** 窗口日志及其当前索引状态 */
export type TWindowLog = IPendingWindow | TIndexedWindow;

/** 构建一次宿主回放所需的本地数据来源 */
export interface IHostSources {
	/** 本机 UED 根目录，如 `D:\Universe Editor` */
	home: string;

	/** 目标窗口或会话关联的历史记录 */
	history: IHistoryRow[];

	/** 本次回放涉及的窗口日志 */
	logs: TWindowLog[];

	/** 已找到变更索引或清单的会话 ID，不含后端前缀，如 `demo01` */
	changes: string[];
}

/** 宿主目录缓存的窗口日志和文件变更索引 */
interface IObservationIndex {
	/** 已枚举的窗口日志及其索引状态 */
	logs: TWindowLog[];

	/** 各会话的文件变更索引位置和更新时间 */
	changes: {
		/** 文件变更所属的会话 ID，如 `demo01` */
		session: string;

		/** 变更索引或清单的文件路径，如 `D:\Universe Editor\session-changes\global\manifest.json` */
		path: string;

		/** 索引最后修改的时间戳，单位为毫秒 */
		updated: number
	}[];
}

/**
 * 判断会话标识能否用作本地会话 URL 的一部分
 * @param id 记录中的单个会话 ID，如 `demo01`
 */
export function validId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9_-]{1,140}$/.test(id);
}

/**
 * 列出指定目录的直接子项，目录不可读时返回空数组
 * @param root 受信任的固定层级目录
 */
function children(root: string): Dirent[] {
	try {
		// 只从真实目录枚举子项，避免沿着符号链接进入其他位置
		if (lstatSync(root).isDirectory()) return readdirSync(root, { withFileTypes: true });
	} catch {
		// 窗口目录可能已轮转，继续枚举其余窗口
	}
	return [];
}

/**
 * 读取指定版本的 UED 文件并返回 UTF-8 文本
 * @param home UED 数据根目录
 * @param path 已枚举的文件路径，如 `D:\Universe Editor\state.json`
 * @param stamp 枚举文件时记录的版本标记
 * @param limit 可读取的最大字节数
 */
function read(home: string, path: string, stamp: string, limit: number): string {
	// 拒绝根目录本身和超出根目录的路径
	const tail = relative(home, path);
	let cursor = home;
	if (!tail || tail.startsWith("..") || !lstatSync(cursor).isDirectory()) throw new ReadFailure("invalid-source");

	// 逐级检查目录和文件，防止枚举后路径被替换成符号链接
	for (const name of tail.split(sep)) {
		cursor = join(cursor, name);
		if (lstatSync(cursor).isSymbolicLink()) throw new ReadFailure("invalid-source");
	}

	// 核对真实路径并排除具有多个硬链接的文件
	if (cursor !== path || relative(join(realpathSync(home), tail), realpathSync(path)) || lstatSync(path).nlink !== 1) {
		throw new ReadFailure("invalid-source");
	}

	// 只读取大小未超限且版本与目录快照一致的文件
	if (!stamp || sourceStamp(path) !== stamp) throw new ReadFailure("changed");
	if (lstatSync(path).size > limit) throw new ReadFailure("size");
	const raw = readFileSync(path, "utf8");

	// 丢弃读取期间发生变化的文件内容
	if (sourceStamp(path) !== stamp) throw new ReadFailure("changed");
	return raw;
}

/**
 * 读取窗口日志并把已写完的行解析为协议帧
 * @param home UED 根目录，如 `D:\Universe Editor`
 * @param log 受信任的窗口描述
 */
export function windowFrames(home: string, log: TWindowLog): ReturnType<typeof parseProtocol> {
	const raw = read(home, log.path, log.stamp, 64 * 1024 * 1024);

	// 未换行的末行可能仍在写入，留到下一次快照解析
	return parseProtocol(raw.slice(0, raw.lastIndexOf("\n") + 1));
}

/**
 * 为一个窗口建立会话目录键索引
 * @param home UED 根目录，如 `D:\Universe Editor`
 * @param log 待建立索引的窗口日志
 */
export function indexWindow(home: string, log: IPendingWindow): TIndexedWindow {
	try {
		const ids = new Set<string>();
		const createdCodex = new Set<string>();

		// 分别收集外层会话和原生会话，使用后端名称区分相同的 ID
		for (const frame of windowFrames(home, log)) {
			if (frame.type === "Gap") continue;
			if (validId(frame.session)) ids.add(frame.backend + "~" + frame.session);
			if (validId(frame.inner)) ids.add(frame.backend + "~" + frame.inner);

			// 列出或加载已有线程不能证明创建来源，只接纳配对成功的新建响应正文中的 ID
			if (frame.backend === "codex" && frame.type === "Response" && frame.direction === "receive"
				&& frame.method === "session/new" && frame.kind === "result" && frame.pair && validId(frame.data.sessionId)) {
				createdCodex.add(frame.data.sessionId);
			}
		}
		return { ...log, state: "ready", sessions: [...ids], createdCodex: [...createdCodex] };
	} catch {
		// 读取失败时保留窗口入口，并标明索引不可用
		return { ...log, state: "failed" };
	}
}

/**
 * 将 UED 历史字段整理为可显示的短文本
 * @param value 历史记录中的标题、工作目录或会话文件路径
 * @returns 处理后的文本，非字符串或含敏感信息时返回空字符串
 */
function caption(value: unknown): string {
	// 非字符串或含敏感信息的字段不显示
	if (typeof value !== "string" || protectLine(JSON.stringify({ value })).masked) return "";

	// 将控制字符和方向控制符替换为空格，最多保留 300 个 UTF-16 码元
	return value.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 300);
}

/**
 * 从全局和工作区状态文件中提取会话历史记录
 * @param home UED 根目录
 * @param paths 元数据文件及版本
 */
function histories(home: string, paths: Map<string, string>): IHistoryRow[] {
	const rows: IHistoryRow[] = [];
	for (const [path, stamp] of paths) {
		try {
			// 只提取会话历史，避免把其他应用配置传给客户端
			const entries = JSON.parse(read(home, path, stamp, 8 * 1024 * 1024))?.["acp.sessionHistory"]?.entries;
			if (!Array.isArray(entries)) continue;
			for (const [index, e] of entries.entries()) {
				// 只为可识别的后端和有效会话 ID 建立目录键
				const backend = e?.agentId === "claude-code" ? "claude" : e?.agentId === "codex" ? "codex" : "";
				if (!backend || !validId(e.sessionIdOnAgent)) continue;
				const id = backend + "~" + e.sessionIdOnAgent;

				// 优先使用最近活动时间，缺失时采用创建时间
				const time = Number(e.lastUsedAt) || Number(e.createdAt);

				// 标题缺失时保留空值，避免把原始提问作为目录标题
				rows.push({ id, index, path, stamp, name: caption(e.title).slice(0, 100), cwd: caption(e.cwd),
					updated: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : 0, transcript: caption(e.transcriptPath) || undefined });
			}
		} catch {
			// 单个状态文件损坏时仍可通过窗口日志浏览会话
		}
	}
	return rows;
}

/**
 * 收集用于检测宿主目录变化的文件元数据
 * @param home UED 根目录
 */
function scan(home: string): {
	/** 各状态文件的路径及版本标记 */
	states: Map<string, string>;

	/** 扫描到的窗口日志 */
	logs: IPendingWindow[];

	/** 用于检测变更清单和会话索引变化的名称与版本序列 */
	manifests: string[]
} {
	const states = new Map<string, string>();
	const logs: IPendingWindow[] = [];
	const manifests: string[] = [];
	const root = children(home);
	if (!root.length) return { states, logs, manifests };

	// 分别记录全局状态和各工作区状态文件的版本
	for (const path of [join(home, "state.json"), ...children(join(home, "workspaces"))
		.filter((f) => f.isFile() && f.name.endsWith(".json")).map((f) => join(home, "workspaces", f.name))]) {
		const stamp = sourceStamp(path);
		if (stamp) states.set(path, stamp);
	}

	// 按启动时间和窗口目录定位协议日志，列表扫描只读取元数据
	const base = join(home, "logs");
	for (const run of children(base)) {
		if (!run.isDirectory() || !/^\d{8}T\d{6}$/.test(run.name)) continue;
		for (const win of children(join(base, run.name))) {
			if (!win.isDirectory() || !/^window-\d+$/.test(win.name)) continue;
			const path = join(base, run.name, win.name, "acpProtocol.log");
			const stamp = sourceStamp(path);
			if (stamp) logs.push({ state: "pending", id: "window~" + run.name + "~" + win.name, path, stamp,
				updated: Number(stamp.split(":")[3]) / 1e6, label: "W" + (logs.length + 1) });
		}
	}

	// 记录各存储范围的变更清单版本
	const changes = join(home, "session-changes");
	for (const folder of children(changes)) {
		if (!folder.isDirectory()) continue;
		const scope = join(changes, folder.name);
		manifests.push(folder.name, sourceStamp(join(scope, "manifest.json")));

		// 未写入清单时也要发现会话索引的创建、迁移和轮转
		const sessions = join(scope, "sessions");
		for (const item of children(sessions)) {
			if (!/^[0-9a-f]{32}(?:\.json)?$/.test(item.name)) continue;
			const path = join(sessions, item.name);
			if (item.isDirectory() || item.isFile()) manifests.push(item.name, sourceStamp(item.isDirectory() ? join(path, "index.json") : path));
		}
	}
	return { states, logs, manifests };
}

/**
 * 为宿主会话或窗口构造一条目录记录
 * @param id 宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3`
 * @param name 展示标题
 * @param updated 最近活动的时间戳，单位为毫秒
 */
function row(id: string, name: string, updated: number): Omit<THostSession, "kind" | "child"> {
	// 使用逻辑目录键加载会话，避免把状态文件中的路径用作加载参数
	return { provider: "ued", id, name, updated, archived: false, preferred: id, branches: [{ kind: "host", id }] };
}

/** 维护 UED 会话目录并为回放筛选相关数据来源 */
export class HostDirectory {
	/** 服务端指定的 UED 数据根目录绝对路径，如 `D:\Universe Editor` */
	private readonly home: string;

	/** 最近一次扫描得到的会话历史记录 */
	private history: IHistoryRow[] = [];

	/** 当前窗口日志和文件变更索引 */
	private index: IObservationIndex = { logs: [], changes: [] };

	/** 状态文件、变更清单与索引、窗口日志的版本组合，扫描结果为空时为 `[[],[],[]]` */
	private version = "";

	/** 当前窗口索引任务的完成通知，空闲时缺省 */
	private pending?: Promise<void>;

	/** 正在解析窗口日志的后台线程 */
	private worker?: Worker;

	/** 目录是否已关闭 */
	private closed = false;

	/**
	 * 初始化宿主目录并启动首次扫描
	 * @param home 允许扫描的 UED 数据根目录，如 `D:\Universe Editor`
	 */
	public constructor(home: string) {
		this.home = resolve(home);
		this.refresh();
	}

	/** 刷新发生变化的目录记录和窗口索引 */
	private refresh(): void {
		// 索引任务运行期间避免重复扫描，目录关闭后停止刷新
		if (this.pending || this.closed) return;

		// 比较状态、变更索引和日志版本，跳过未变动的目录
		const { states, logs: windows, manifests } = scan(this.home);
		const version = JSON.stringify([[...states], manifests, windows.map((log) => [log.id, log.stamp])]);
		if (this.version === version) return;
		this.version = version;
		this.history = histories(this.home, states);

		// 复用路径和版本均未改变的窗口索引，其余窗口加入解析队列
		const previous = new Map(this.index.logs.map((log) => [log.path, log]));
		const queue: IPendingWindow[] = [];
		const byPath = new Map<string, number>();
		const logs: TWindowLog[] = windows.map((log, index) => {
			const prior = previous.get(log.path);
			if (prior?.stamp === log.stamp && prior.state !== "pending") return { ...prior, label: log.label };
			byPath.set(log.path, index);
			queue.push(log);
			return log;
		});

		// 先发布现有目录，新增窗口的会话列表由后台线程逐个补齐
		this.index = { logs, changes: manifests.length ? listChanges(this.home) : [] };
		if (!queue.length) return;

		// 将日志正文的解析限制在独立线程内
		const worker = new Worker(new URL("./indexer.mjs", import.meta.url), {
			execArgv: [], workerData: { home: this.home, logs: queue }, resourceLimits: { maxOldGenerationSizeMb: 512 },
		});
		this.worker = worker;
		this.pending = new Promise<void>((done) => {
			// 按日志路径把每个窗口的结果写回当前索引
			worker.on("message", (log: TIndexedWindow) => { logs[byPath.get(log.path)!] = log; });

			// 线程出错时清空版本，允许下一次请求重新扫描
			worker.on("error", () => { this.version = ""; });

			// 线程退出后解除等待，使后续刷新可以启动新任务
			worker.once("exit", () => {
				this.pending = undefined;
				this.worker = undefined;
				done();
			});
		});
	}

	/** 生成按最近活动时间倒序排列的宿主会话和窗口列表 */
	public catalog(): THostCatalog {
		this.refresh();
		const rows = new Map<string, THostSession>();

		/**
		 * 将一条会话记录合并到当前目录
		 * @param id 会话目录键，后端会话如 `claude~demo01`，仅有文件追踪时如 `changes~demo01`
		 * @param time 最近活动的时间戳，单位为毫秒
		 * @param name 索引标题
		 * @param cwd 工作目录
		 */
		function session(id: string, time: number, name = "", cwd = ""): void {
			const old = rows.get(id);
			const [kind, sid] = id.split("~");
			const product = kind === "codex" ? "Codex" : kind === "claude" ? "Claude Code" : "文件追踪";

			// 同一会话只保留一个入口，仅用时间不早于现有记录的非空标题覆盖展示信息
			if (!old || (name && time >= old.updated)) {
				const base = row(id, product + " · " + (name || sid!.slice(0, 8)), time);
				rows.set(id, kind === "changes" ? { ...base, kind, child: false } : { ...base, kind: "session", child: false, cwd });
			} else old.updated = Math.max(time, old.updated);
		}

		// 先使用历史中的会话名称和工作目录
		for (const item of this.history) session(item.id, item.updated, item.name, item.cwd);

		// 每个窗口都有独立入口，再补入只出现在日志中的会话
		for (const log of this.index.logs) {
			const [, run, win] = log.id.split("~");
			const title = log.label + " · " + win + (log.state === "failed" ? " · 不可读" : log.state === "pending" ? " · 未索引" : " · " + log.sessions.length + " 个会话");
			rows.set(log.id, { ...row(log.id, title, log.updated), kind: "window", run: run!, child: true });
			if (log.state !== "ready") continue;
			for (const id of log.sessions) if (!rows.has(id)) session(id, log.updated);
		}

		// 变更记录找不到对应后端会话时，单独列出文件追踪入口
		for (const file of this.index.changes) {
			if (validId(file.session) && !rows.has("claude~" + file.session) && !rows.has("codex~" + file.session)) {
				session("changes~" + file.session, file.updated);
			}
		}
		return { provider: "ued", items: [...rows.values()].sort((a, b) => b.updated - a.updated), degraded: false };
	}

	/** 刷新目录并等待当前窗口索引任务结束 */
	public async ready(): Promise<void> {
		this.refresh();

		// 直接打开仅见于日志的会话时，需要等待后台索引确认归属
		await this.pending;
	}

	/**
	 * 汇总各窗口中由 UED 通过 ACP 新建的 Codex 线程，跳过不可读的日志
	 * @param preview 是否允许首次列目录时跳过等待，索引仍在构建时返回 undefined
	 */
	public async createdCodexThreads(preview: boolean): Promise<ReadonlySet<string> | undefined> {
		this.refresh();
		if (preview && this.pending) return;
		await this.pending;

		// 不同窗口中的请求号可以相同，跨窗口只合并已确认的线程 ID
		const ids = new Set<string>();
		for (const log of this.index.logs) {
			if (log.state !== "ready") continue;
			for (const id of log.createdCodex) ids.add(id);
		}
		return ids;
	}

	/**
	 * 筛选指定会话或窗口所需的回放数据来源
	 * @param key 服务端缓存键，UED 如 `ued:claude~demo01`，Claude Code 带 `claude:` 前缀，Codex 直接用线程 ID
	 */
	public sources(key: string): IHostSources {
		// 把缓存键转换成窗口或会话目录键，Claude 子代理归入主会话
		const target = key.startsWith("ued:") ? key.slice(4) : key.startsWith("claude:") ? "claude~" + key.slice(7).split("~")[0] : "codex~" + key;

		// 从目标所在窗口扩展到同窗会话，以便关联内外层记录
		const logs = this.index.logs.filter((log) => log.id === target || (log.state === "ready" && log.sessions.includes(target)));
		const ids = new Set([target]);
		for (const log of logs) {
			if (log.state === "ready") for (const id of log.sessions) ids.add(id);
		}

		// 去掉后端前缀，按完整会话 ID 匹配文件变更
		const candidates = new Set([...ids].map((id) => id.split("~")[1]));
		return { home: this.home, logs, history: this.history.filter((item) => ids.has(item.id)),
			changes: [...new Set(this.index.changes.filter((item) => candidates.has(item.session)).map((item) => item.session))] };
	}

	/** 停止目录刷新并终止尚未完成的索引任务 */
	public close(): void {
		this.closed = true;
		void this.worker?.terminate();
	}
}
