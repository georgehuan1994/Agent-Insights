import { lstatSync, readFileSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import type { ICatalog, ISessionInfo } from "../codex/catalog.js";
import { sourceStamp } from "../codex/source.js";
import { ReadFailure } from "../codex/rollout.js";
import { protectLine } from "../replay/privacy.js";
import { listChanges } from "./changes.js";
import { parseProtocol } from "./protocol.js";

/** 历史索引只保留回放关联需要的字段 */
export interface IHistoryRow {
	/** 后端与外层会话组成的目录键 */
	id: string;
	/** 索引实际来源 */
	path: string;
	/** 枚举并读取该记录时的文件版本 */
	stamp: string;
	/** 原数组下标 */
	index: number;
	/** 已遮盖的会话名 */
	name: string;
	/** 工作目录，仅用于显示和分组 */
	cwd: string;
	/** 最近使用时刻，毫秒 */
	updated: number;
	/** 仅用于与枚举出的合法原生文件名比较 */
	transcript?: string;
}

export interface IWindowLog {
	/** 宿主启动范围和窗口的组合 */
	id: string;
	/** 快照内来源短名 */
	label: string;
	/** 按固定目录枚举的日志 */
	path: string;
	/** 文件身份和版本 */
	stamp: string;
	/** 最后修改时间，毫秒 */
	updated: number;
	/** 外层会话键以及同连接内层会话键 */
	sessions?: string[];
	/** 读失败时保留窗口入口 */
	missing?: boolean;
}

export interface IHostSources {
	/** 本机 UED 根目录 */
	home: string;
	/** 工作区及全局历史条目 */
	history: IHistoryRow[];
	/** 只含该次加载相关窗口 */
	logs: IWindowLog[];
	/** 已找到变更清单的完整会话标识 */
	changes: string[];
}

interface IObservationIndex {
	/** 枚举未变化时允许复用窗口 */
	logs: IWindowLog[];
	/** 会话对应的跟踪索引，找不到后端身份时单独显示 */
	changes: { session: string; path: string; updated: number }[];
}

/**
 * 只允许可以安全进入本地会话 URL 的完整编号
 * @param id 记录报告的标识
 */
export function validId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9_-]{1,140}$/.test(id);
}

/**
 * 每级均从实际目录枚举，不接受日志或浏览器提供的任意路径
 * @param root 受信任的固定层级目录
 */
function children(root: string): Dirent[] {
	try {
		if (lstatSync(root).isDirectory()) return readdirSync(root, { withFileTypes: true });
	} catch { /* 某个窗口已轮转时仍保留其余窗口 */ }
	return [];
}

/**
 * 读取前后校验封闭根目录与版本，避免目录在枚举后被换成链接
 * @param home 数据根
 * @param path 已枚举文件
 * @param stamp 目录阶段记录的文件代次
 * @param limit 可读取的最大字节数
 */
function read(home: string, path: string, stamp: string, limit: number): string {
	const tail = relative(home, path);
	let cursor = home;
	if (!tail || tail.startsWith("..") || !lstatSync(cursor).isDirectory()) throw new ReadFailure("invalid-source");
	for (const name of tail.split(sep)) {
		cursor = join(cursor, name);
		if (lstatSync(cursor).isSymbolicLink()) throw new ReadFailure("invalid-source");
	}
	if (cursor !== path || relative(join(realpathSync(home), tail), realpathSync(path)) || lstatSync(path).nlink !== 1) {
		throw new ReadFailure("invalid-source");
	}
	if (!stamp || sourceStamp(path) !== stamp) throw new ReadFailure("changed");
	if (lstatSync(path).size > limit) throw new ReadFailure("size");
	const raw = readFileSync(path, "utf8");
	if (sourceStamp(path) !== stamp) throw new ReadFailure("changed");
	return raw;
}

/**
 * 仅处理换行闭合的前缀，写入中的末行留给下一次快照
 * @param home UED 根目录
 * @param log 受信任的窗口描述
 */
export function windowFrames(home: string, log: IWindowLog): ReturnType<typeof parseProtocol> {
	const raw = read(home, log.path, log.stamp, 64 * 1024 * 1024);
	return parseProtocol(raw.slice(0, raw.lastIndexOf("\n") + 1));
}

/**
 * 在索引 Worker 中一次只处理一份窗口，释放日志正文后只返回身份范围
 * @param home UED 根目录
 * @param log 版本发生变化的窗口
 */
export function indexWindow(home: string, log: IWindowLog): IWindowLog {
	try {
		const ids = new Set<string>();
		for (const frame of windowFrames(home, log)) {
			if (validId(frame.session)) ids.add(frame.backend + "~" + frame.session);
			if (validId(frame.inner)) ids.add(frame.backend + "~" + frame.inner);
		}
		return { ...log, sessions: [...ids] };
	} catch {
		return { ...log, missing: true, sessions: [] };
	}
}

/**
 * 历史标题与目录缺失时不回退到原始提问
 * @param value 待显示字段
 */
function caption(value: unknown): string {
	if (typeof value !== "string" || protectLine(JSON.stringify({ value })).masked) return "";
	return value.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 300);
}

/**
 * 从当前工作区和应用状态中抽取最小投影，禁止将配置送到客户端
 * @param home UED 根目录
 * @param paths 元数据文件及版本
 */
function histories(home: string, paths: Map<string, string>): IHistoryRow[] {
	const rows: IHistoryRow[] = [];
	for (const [path, stamp] of paths) {
		try {
			const entries = JSON.parse(read(home, path, stamp, 8 * 1024 * 1024))?.["acp.sessionHistory"]?.entries;
			if (!Array.isArray(entries)) continue;
			for (const [index, e] of entries.entries()) {
				const backend = e?.agentId === "claude-code" ? "claude" : e?.agentId === "codex" ? "codex" : "";
				if (!backend || !validId(e.sessionIdOnAgent)) continue;
				const id = backend + "~" + e.sessionIdOnAgent;
				const time = Number(e.lastUsedAt) || Number(e.createdAt);
				rows.push({ id, index, path, stamp, name: caption(e.title).slice(0, 100), cwd: caption(e.cwd),
					updated: Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : 0, transcript: caption(e.transcriptPath) || undefined });
			}
		} catch { /* 独立损坏的状态文件不影响按日志浏览 */ }
	}
	return rows;
}

/**
 * 按目录枚举工作区、日志和变更清单，列表线程只比较文件元数据
 * @param home UED 根目录
 */
function scan(home: string): { states: Map<string, string>; logs: IWindowLog[]; manifests: string[] } {
	const states = new Map<string, string>();
	const logs: IWindowLog[] = [];
	const manifests: string[] = [];
	const root = children(home);
	if (!root.length) return { states, logs, manifests };
	for (const path of [join(home, "state.json"), ...children(join(home, "workspaces"))
		.filter((f) => f.isFile() && f.name.endsWith(".json")).map((f) => join(home, "workspaces", f.name))]) {
		const stamp = sourceStamp(path);
		if (stamp) states.set(path, stamp);
	}
	const base = join(home, "logs");
	for (const run of children(base)) {
		if (!run.isDirectory() || !/^\d{8}T\d{6}$/.test(run.name)) continue;
		for (const win of children(join(base, run.name))) {
			if (!win.isDirectory() || !/^window-\d+$/.test(win.name)) continue;
			const path = join(base, run.name, win.name, "acpProtocol.log");
			const stamp = sourceStamp(path);
			if (stamp) logs.push({ id: "window~" + run.name + "~" + win.name, path, stamp,
				updated: Number(stamp.split(":")[3]) / 1e6, label: "W" + (logs.length + 1) });
		}
	}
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
 * 构造固定的本机逻辑入口，不将状态中的路径作为会话加载参数
 * @param id 宿主目录键
 * @param name 展示标题
 * @param cwd 显示分组
 * @param updated 活动时刻
 * @param child 独立窗口入口
 */
function row(id: string, name: string, cwd: string, updated: number, child = false): ISessionInfo {
	return { id, name, cwd, updated, child, archived: false, preferred: id, branches: [{ id, path: id }] };
}

/** 每个服务仅保留一份会话与文件版本索引，正文交给独立快照 Worker */
export class HostDirectory {
	private readonly home: string;
	private history: IHistoryRow[] = [];
	private index: IObservationIndex = { logs: [], changes: [] };
	private version = "";
	private pending?: Promise<void>;
	private worker?: Worker;
	private closed = false;

	/**
	 * 仅由服务端启用并指定宿主根
	 * @param home 允许扫描的本机数据目录
	 */
	public constructor(home: string) {
		this.home = resolve(home);
		this.refresh();
	}

	/** 非阻塞建立窗口索引，版本不变的已扫描窗口直接复用 */
	private refresh(): void {
		if (this.pending || this.closed) return;
		const { states, logs, manifests } = scan(this.home);
		const version = JSON.stringify([[...states], manifests, logs.map((log) => [log.id, log.stamp])]);
		if (this.version === version) return;
		this.version = version;
		this.history = histories(this.home, states);
		const previous = new Map(this.index.logs.map((log) => [log.path, log]));
		const queue: IWindowLog[] = [];
		for (const log of logs) {
			const prior = previous.get(log.path);
			if (prior?.stamp === log.stamp && prior.sessions) {
				log.sessions = prior.sessions;
				log.missing = prior.missing;
			} else queue.push(log);
		}
		this.index = { logs, changes: manifests.length ? listChanges(this.home) : [] };
		if (!queue.length) return;
		const worker = new Worker(new URL("./indexer.mjs", import.meta.url), {
			execArgv: [], workerData: { home: this.home, logs: queue }, resourceLimits: { maxOldGenerationSizeMb: 512 },
		});
		this.worker = worker;
		const byPath = new Map(queue.map((log) => [log.path, log]));
		this.pending = new Promise<void>((done) => {
			worker.on("message", (log: IWindowLog) => Object.assign(byPath.get(log.path)!, log));
			worker.on("error", () => { this.version = ""; });
			worker.once("exit", () => {
				this.pending = undefined;
				this.worker = undefined;
				done();
			});
		});
	}

	/** 支持先展示目录和窗口，再补齐仅在协议日志出现的会话 */
	public catalog(): ICatalog {
		this.refresh();
		const rows = new Map<string, ISessionInfo>();
		/**
		 * 同一会话出现在多个窗口时保留一次入口，实际状态证据全部进入回放
		 * @param id 后端与会话键
		 * @param time 最近活动
		 * @param name 索引标题
		 * @param cwd 工作目录
		 */
		function session(id: string, time: number, name = "", cwd = ""): void {
			const old = rows.get(id);
			const [kind, sid] = id.split("~");
			const product = kind === "codex" ? "Codex" : kind === "claude" ? "Claude Code" : "文件追踪";
			if (!old || (name && time >= old.updated)) rows.set(id, row(id, product + " · " + (name || sid!.slice(0, 8)), cwd, time));
			else old.updated = Math.max(time, old.updated);
		}
		for (const item of this.history) session(item.id, item.updated, item.name, item.cwd);
		for (const log of this.index.logs) {
			const [, run, win] = log.id.split("~");
			const title = log.label + " · " + win + (log.missing ? " · 不可读" : !log.sessions ? " · 未索引" : " · " + log.sessions.length + " 个会话");
			rows.set(log.id, row(log.id, title, run!, log.updated, true));
			for (const id of log.sessions ?? []) if (!rows.has(id)) session(id, log.updated);
		}
		for (const file of this.index.changes) {
			if (validId(file.session) && !rows.has("claude~" + file.session) && !rows.has("codex~" + file.session)) {
				session("changes~" + file.session, file.updated);
			}
		}
		return { items: [...rows.values()].sort((a, b) => b.updated - a.updated), degraded: false };
	}

	/** 首个请求命中只有日志的深链时，等待后台索引确认其归属 */
	public async ready(): Promise<void> {
		this.refresh();
		await this.pending;
	}

	/**
	 * 仅把候选窗口和元数据传给会话 Worker
	 * @param key 缓存内的产品和会话键
	 */
	public sources(key: string): IHostSources {
		const target = key.startsWith("ued:") ? key.slice(4) : key.startsWith("claude:") ? "claude~" + key.slice(7).split("~")[0] : "codex~" + key;
		const logs = this.index.logs.filter((log) => log.id === target || log.sessions?.includes(target));
		const ids = new Set([target]);
		for (const log of logs) for (const id of log.sessions ?? []) ids.add(id);
		const candidates = new Set([...ids].map((id) => id.split("~")[1]));
		return { home: this.home, logs, history: this.history.filter((item) => ids.has(item.id)),
			changes: [...new Set(this.index.changes.filter((item) => candidates.has(item.session)).map((item) => item.session))] };
	}

	/** 读取停止时回收还在扫描的 Worker */
	public close(): void {
		this.closed = true;
		void this.worker?.terminate();
	}
}
