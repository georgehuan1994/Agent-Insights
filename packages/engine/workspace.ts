import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContractError, type IDecodedEntryPoint, type IDecodedSessionDescriptor } from "@agent-insights/sdk";
import { identity, IndexStore, readings } from "./index-store.js";
import { ImageError, readImage } from "./images.js";
import { jointProjection } from "./joint.js";
import type { IProjection } from "./projection.js";
import { visibleRecord } from "./redact.js";
import { changed, editorLocation, type TStamps } from "./resources.js";
import { BuildError, run, type IInstallation, type IManifest, type IReport } from "./process.js";
import type { IBuildStatus, ICatalog, TChanges, IDetail, IOverview, IPluginInfo, ISessionRow, ISnapshot } from "./protocol.js";

/** 已启用插件的本次发现结果 */
interface ISource {
	/** 安装位置及根目录 */
	config: IInstallation;

	/** 可公开状态 */
	info: IPluginInfo;

	/** 已核对的能力 */
	meta?: IManifest;

	/** 原始会话及发现它的数据根，绝对路径仅供宿主定位 */
	sessions: Map<IDecodedSessionDescriptor, string>;
}

/** 浏览器可用的入口对应的私有解析参数 */
interface ITarget {
	/** 来源实例 */
	source: ISource;

	/** 该入口的只读数据根，解析和打开证据时使用同一目录 */
	root: string;

	/** 所属逻辑会话 */
	session: IDecodedSessionDescriptor;

	/** 原生分支 */
	entry: IDecodedEntryPoint;

	/** 跨进程稳定的公开入口标识 */
	key: string;
}

/** 已发布且仍可查询的版本 */
interface ICached {
	/** 公开版本 */
	snap: ISnapshot;

	/** 查询连接 */
	store: IndexStore;

	/** 发布时的资源版本，证据定位和跨来源关联始终使用原始记录 */
	stamps: TStamps;

	/** 发布时的会话内容摘要 */
	version: string;

	/** 最近一次成功核对的依赖和结论，包含打开后才出现的分支 */
	checked: {
		/** 目录提供的解析入口 */
		entry: IDecodedEntryPoint;

		/** 本次核对实际访问的资源版本 */
		stamps: TStamps;

		/** 相对发布时内容的变化 */
		result: TChanges;
	};

	/** 共享同一快照的并发检查 */
	checking?: Promise<TChanges>;

	/** 临时文件位置 */
	file: string;

	/** 文件大小 */
	bytes: number;

	/** 上次访问时刻，毫秒 */
	used: number;

	/** 目录代次 */
	generation: number;

	/** 尚未结束的读取请求数 */
	readers: number;

	/** 每个独立分析器的结果，尚在运行时为 undefined */
	analyses: Map<string, IReport["analysis"]>;
}

/** 同一入口共享的构建任务 */
interface ITask {
	/** 最后一位消费者取消时终止解析 */
	controller: AbortController;

	/** 原子发布后才兑现的结果 */
	promise: Promise<ISnapshot>;

	/** 仍在等候的请求数 */
	active: number;
}

/**
 * 判断从一端声明的关联键是否受另一端支持
 * @param a 发起查询的插件
 * @param b 另一端插件
 * @param name 命名空间
 */
function supports(a: IManifest, b: IManifest, name: string) {
	return (a.provides?.includes(name) && b.consumes?.includes(name))
		|| (a.consumes?.includes(name) && b.provides?.includes(name));
}

/**
 * 根据完整来源范围生成固定格式的浏览器入口键，隐藏宿主绑定的绝对路径
 * @param plugin 数据来源插件标识
 * @param root 已发现会话的实际数据根目录
 * @param session 插件给出的逻辑会话标识
 * @param entry 可打开的分支标识
 */
export function entryKey(plugin: string, root: string, session: string, entry: string) {
	return createHash("sha256").update(JSON.stringify([plugin, root, session, entry])).digest("base64url");
}

/** 管理目录代次、不可变快照及跨来源关联的本机工作区 */
export class Workspace {
	/** 仅本次进程使用的索引目录 */
	private readonly folder = mkdtempSync(join(tmpdir(), "agent-insights-"));

	/** 包含可回看的旧版本 */
	private readonly cache = new Map<string, ICached>();

	/** 各入口最近发布的版本 */
	private readonly latest = new Map<string, ICached>();

	/** 只保留最近一对显式打开的版本，避免为目录中所有组合常驻构图 */
	private joint?: {
		/** 两个快照按查询顺序组成的键 */
		key: string;

		/** 两边本地投影之外的联合索引 */
		value: IProjection;
	};

	/** 正在构建的快照 */
	private readonly builds = new Map<string, ITask>();

	/** 仅保留本次目录中每个入口最后一次构建的状态 */
	private readonly progress = new Map<string, IBuildStatus>();

	/** 本轮无法打开的关联方，防止不断重试 */
	private readonly failures = new Set<string>();

	/** 当前可打开的入口 */
	private readonly targets = new Map<string, ITarget>();

	/** 按完整发现键查找可能关联的原生或宿主入口 */
	private readonly peers = new Map<string, ITarget[]>();

	/** 各插件独立的发现进度 */
	private sources: ISource[] = [];

	/** 当前目录的取消信号 */
	private controller = new AbortController();

	/** 识别过期发现与构建请求的序号 */
	private generation = 0;

	/** 可立即读取的目录投影 */
	private catalog: ICatalog = { plugins: [], sessions: [] };

	/** 上次刷新时启用的插件及数据根 */
	private configs: IInstallation[];

	/** 源码构建脚本使用的解析入口，缺省时从应用目录加载 */
	private readonly worker?: URL;

	/**
	 * 启动并行发现，不让慢插件阻塞其他来源
	 * @param configs 本机明确启用的插件
	 * @param worker 构建时使用的 Worker 入口，应用运行时由宿主定位
	 */
	constructor(configs: IInstallation[], worker?: URL) {
		this.configs = configs;
		this.worker = worker;
		this.refresh();
	}

	/** 停止旧任务，避免热重载期间过期数据被提交 */
	private stop() {
		this.generation++;
		this.controller.abort();
		for (const task of this.builds.values()) task.controller.abort();
		this.builds.clear();
		this.progress.clear();
		this.latest.clear();
		this.joint = undefined;
		this.failures.clear();
	}

	/** 通知所有解析进程结束并清理本次进程的索引 */
	close() {
		this.stop();
		for (const cached of this.cache.values()) cached.store.close();
		this.cache.clear();
		rmSync(this.folder, { recursive: true, force: true, maxRetries: 4 });
	}

	/** 是否有未完成的发现、解析、依赖检查或快照读取 */
	busy() {
		return this.builds.size > 0 || this.sources.some(source => source.info.status === "loading")
			|| [...this.cache.values()].some(item => item.readers > 0 || item.checking !== undefined);
	}

	/**
	 * 重新读取已启用的模块，保留当前正在阅读的历史快照
	 * @param configs 最新安装配置，省略时沿用现有列表
	 */
	refresh(configs = this.configs) {
		this.stop();
		this.configs = configs;
		const { signal } = this.controller = new AbortController();
		this.sources = this.configs.map((config, i) => {
			const id = config.id ?? "dev-" + i;
			return { config, sessions: new Map(), info: { id, name: id, version: "", status: "loading" } };
		});
		this.project();
		for (const source of this.sources) {
			const start = performance.now();

			// 所有授权根交给同一个插件上下文，缺失的可选根由发现结果单独报告
			void run(source.config, signal, this.worker).then(report => {
				if (signal.aborted) return;
				const { meta, missing, unavailable } = report;
				const { id, name, version, diagnostic, contributes } = meta;
				if (this.sources.some(s => s !== source && s.meta?.id === id)) throw new ContractError("plugin.identity");
				for (const session of report.sessions) source.sessions.set(session, source.config.root);
				source.meta = meta;
				source.info = { id, name, version, diagnostic, contributes, status: missing ? "missing" : "ready",
					messages: meta.declaration.messages, unavailable: unavailable?.length ? unavailable : undefined,
					count: source.sessions.size, elapsed: Math.round(performance.now() - start) };
				this.project();
			}).catch(error => {
				if (signal.aborted) return;
				source.info.status = "error";
				if (error instanceof ContractError) {
					source.info.code = error.code;
					source.info.args = error.args;
				}
				source.info.message = "source.directory";
				source.sessions.clear();
				this.project();
			});
		}
	}

	/** 构造公开的目录条目和私有入口映射，只有经核对的创建记录可以标注客户端 */
	private project() {
		this.targets.clear();
		this.peers.clear();
		const sessions: ISessionRow[] = [];
		const origins = new Map<string, Set<string>>();
		for (const source of this.sources) for (const session of source.sessions.keys()) {
			if (!session.origin) continue;
			for (const key of session.originKeys ?? session.keys ?? []) {
				if (!source.meta?.consumes?.includes(key.namespace)) continue;
				const set = origins.get(identity(key)) ?? new Set<string>();
				set.add(session.origin);
				origins.set(identity(key), set);
			}
		}
		for (const source of this.sources) for (const [session, root] of source.sessions) {
			const { entries, keys, preferred, origin, originKeys, ...row } = session;
			const listed: ISessionRow = { ...row, plugin: source.info.id, agent: source.info.name, entries: [] };
			const verified = new Set(keys?.flatMap(k => source.meta?.provides?.includes(k.namespace) ? [...origins.get(identity(k)) ?? []] : []));
			if (verified.size === 1) listed.client = [...verified][0];
			for (const entry of entries) {
				// 授权根影响入口身份，实际读取仍交给绑定主根及各命名根的同一个上下文
				const name = "root" in entry && typeof entry.root === "string" ? entry.root : "default";
				const identityRoot = name === "default" ? root : source.config.roots?.[name] ?? root;
				const key = entryKey(source.info.id, identityRoot, session.id, entry.id);
				const target = { source, root, session, entry, key };
				this.targets.set(key, target);
				listed.entries.push({ id: key, title: entry.title, titleMessage: entry.titleMessage });
				if (preferred === entry.id) listed.preferred = key;

				// 优先关联原生来源确认的活动分支，歧义分支保留全部候选
				if (!preferred || preferred === entry.id) for (const k of keys ?? []) {
					const list = this.peers.get(identity(k)) ?? [];
					list.push(target);
					this.peers.set(identity(k), list);
				}
			}
			sessions.push(listed);
		}
		sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		this.catalog = visibleRecord({ sessions, plugins: this.sources.map(s => s.info) });
	}

	/** 返回只含公开键的目录 */
	list(): ICatalog { return this.catalog; }

	/**
	 * 查询入口进度，未开始时返回装载状态
	 * @param key 宿主签发的入口键
	 */
	status(key: string) {
		if (this.targets.has(key)) return this.progress.get(key) ?? { stage: "load", code: "build.load", args: {}, retryable: false };
	}

	/**
	 * 获取一个已发布版本，已淘汰版本由 HTTP 层报告为失效
	 * @param id 快照标识
	 */
	get(id: string) {
		const cached = this.cache.get(id);
		if (cached && !cached.store.currentSchema()) return;
		if (cached) cached.used = Date.now();
		return cached;
	}

	/**
	 * 核验旧快照，不给历史快照注入当前材料
	 * @param cached 要检查的已发布版本
	 */
	stale(cached: ICached) {
		return cached.generation !== this.generation || this.latest.get(cached.snap.entry) !== cached || !cached.store.currentSchema() || changed(cached.stamps);
	}

	/**
	 * 只为已打开且双方声明支持的会话建立联合索引，不更改任何一侧的本地统计
	 * @param cached 调用方正在读取的快照
	 * @param peerId 明确指定的第二个快照版本
	 * @returns 过期或未经双方声明的关联不可用
	 */
	union(cached: ICached, peerId: string) {
		const peer = this.get(peerId);
		if (!peer || this.stale(cached) || this.stale(peer)) return;
		const local = this.targets.get(cached.snap.entry);
		const other = this.targets.get(peer.snap.entry);
		const a = local?.source.meta, b = other?.source.meta;
		if (!local || !other || !a || !b || a.id === b.id) return;
		const keys = new Set(other.session.keys?.map(identity));
		if (!local.session.keys?.some(k => keys.has(identity(k)) && supports(a, b, k.namespace))) return;

		// 即使命中缓存也要先核验两个版本和目录授权，不能把历史会话挂到新版本
		const key = JSON.stringify([cached.snap.id, peerId]);
		if (this.joint?.key === key) return this.joint.value;
		const left = cached.store.projection(), right = peer.store.projection();
		if (!left || !right) return;
		const manifests = new Map([[a.id, a], [b.id, b]]);
		const value = jointProjection(left, right, a.id, b.id,
			(source, ns) => !!manifests.get(source)?.provides?.includes(ns),
			(source, ns) => !!manifests.get(source)?.consumes?.includes(ns));
		if (this.stale(cached) || this.stale(peer)) return;
		this.joint = { key, value };
		return value;
	}

	/**
	 * 仅在依赖或入口变化后重新还原会话，按实际内容判断是否提示更新
	 * @param cached 页面正在阅读的快照
	 */
	async changes(cached: ICached): Promise<TChanges> {
		if (cached.checking) return cached.checking;
		const target = this.targets.get(cached.snap.entry);
		const { checked } = cached;

		// 重扫期间目录可能暂时为空，未变化的资源仍可沿用上次结论
		if ((!target || checked.entry === target.entry) && !changed(checked.stamps)) return checked.result;
		if (!target) throw new Error("无法核对会话入口");

		// 只复查所选入口，不发布新索引，失败时保留上次成功的检查基准供重试
		const { root, entry } = target;
		cached.checking = run({ ...target.source.config, root, entry }, this.controller.signal, this.worker).then(({ version, stamps }) => {
			if (!version) throw new Error("无法核对会话内容");
			const result: TChanges = version === cached.version ? { changed: false } : {
				changed: true, version: createHash("sha256").update(cached.snap.id).update(version).digest("base64url")
			};
			cached.checked = { entry, stamps, result };
			return result;
		}).finally(() => { cached.checking = undefined; });
		return cached.checking;
	}

	/**
	 * 按快照中的登记位置读取单张原图，快照回收和来源切换时停止读取
	 * @param snapshot 已发布的会话快照标识
	 * @param entity 图片所属的原始消息或回执
	 * @param index 同一活动内从 0 开始的图片序号
	 * @param roots 当前服务进程额外授权的图片目录
	 * @param signal 请求断开时触发的取消信号
	 */
	async image(snapshot: string, entity: string, index: number, roots: readonly string[], signal: AbortSignal) {
		const cached = this.get(snapshot);
		if (!cached) throw new ImageError(410);
		const target = this.targets.get(cached.snap.entry);
		const field = cached.store.image(entity, index);
		if (!target || !field) throw new ImageError(404);

		// 目录刷新可能撤销命名根，回读必须同时满足当前授权和发布时的文件记录
		const config = target.source.config;
		const directory = field.root === "default" ? target.root
			: config.roots && Object.hasOwn(config.roots, field.root) ? config.roots[field.root] : undefined;
		if (!directory) throw new ImageError(403);
		const active = AbortSignal.any([signal, this.controller.signal]);
		cached.readers++;
		try {
			const result = await readImage(field, directory, cached.stamps, target.source.info.id === "codex", roots, active);
			active.throwIfAborted();
			return result;
		} finally {
			cached.readers--;
		}
	}

	/**
	 * 按快照、实体和证据下标解析源文件，浏览器不能指定磁盘路径
	 * @param cached 当前检查的快照
	 * @param id 选中的实体
	 * @param index 从 0 开始的证据下标
	 */
	editor(cached: ICached, id: string, index: number) {
		const target = this.targets.get(cached.snap.entry);
		const evidence = cached.store.entity(id)?.evidence[index];
		if (!target || !evidence || this.stale(cached)) return;
		// 根别名只从已核验的快照取值，目录绑定只允许来自此次安装配置
		const alias = "root" in evidence ? evidence.root : "default";
		const roots = target.source.config.roots;
		const root = alias === "default" ? target.root : typeof alias === "string" && roots && Object.hasOwn(roots, alias) ? roots[alias] : undefined;
		if (root) return editorLocation(root, cached.stamps, evidence.path, evidence.line);
	}

	/**
	 * 按最近访问时间回收大索引，保留最近使用的快照供页面继续翻阅
	 * @param current 刚发布的索引
	 */
	private prune(current: ICached) {
		const ordered = [...this.cache.values()].sort((a, b) => a.used - b.used);
		let bytes = ordered.reduce((n, c) => n + c.bytes, 0);
		for (const item of ordered) {
			if (bytes < 512 * 1024 * 1024 && this.cache.size <= 32) break;
			if (item === current || item.readers > 0 || Date.now() - item.used < 15_000) continue;
			item.store.close();
			rmSync(item.file, { force: true });
			this.cache.delete(item.snap.id);
			if (this.latest.get(item.snap.entry) === item) this.latest.delete(item.snap.entry);
			bytes -= item.bytes;
		}
	}

	/**
	 * 在独立进程构建新版本，旧版本的正文始终从旧数据库读取
	 * @param target 私有解析入口
	 * @param signal 当前任务的取消信号
	 */
	private async build(target: ITarget, signal: AbortSignal) {
		const start = performance.now();
		const id = randomUUID();
		const file = join(this.folder, id + ".sqlite");
		this.progress.delete(target.key);
		const report = await run({ ...target.source.config, root: target.root, entry: target.entry, file, snapshotId: id }, signal, this.worker, {
			progress: status => {
				if (!signal.aborted && status.stage !== "ready") this.progress.set(target.key, status);
			},
		}).catch(error => {
			if (error instanceof BuildError && this.builds.get(target.key)?.controller.signal === signal) this.progress.set(target.key, error.status);
			throw error;
		});
		const { count, stamps, version, metrics } = report;
		if (signal.aborted || !version) {
			rmSync(file, { force: true });
			signal.throwIfAborted();
			throw new BuildError("read", "source.changed");
		}
		const snap = { id, entry: target.key, count, hasMessages: report.hasMessages,
			elapsed: Math.round(performance.now() - start), created: Date.now(), resources: stamps.size, metrics };
		const cached: ICached = { snap, file, stamps, store: new IndexStore(file), bytes: statSync(file).size, used: Date.now(),
			version, checked: { entry: target.entry, stamps, result: { changed: false } },
			generation: this.generation, readers: 0, analyses: new Map() };
		this.joint = undefined;
		this.latest.set(target.key, cached);
		this.progress.set(target.key, { stage: "ready", code: "build.ready", args: {}, retryable: false, metrics });
		this.cache.set(id, cached);
		this.failures.delete(target.key);
		this.prune(cached);
		return snap;
	}

	/**
	 * 首次查询时按快照派发独立分析，故障作为局部诊断返回
	 * @param cached 读取中的版本
	 * @param compact 是否只读取首屏摘要
	 */
	summary(cached: ICached, compact = false): IOverview {
		const result = cached.store.summary(compact);
		if (compact) return result;
		result.pending = this.startAnalysis(cached);
		for (const analysis of cached.analyses.values()) {
			if (analysis?.measurements) result.measurements = result.measurements.concat(analysis.measurements);
			if (analysis?.diagnostics) result.diagnostics = result.diagnostics.concat(analysis.diagnostics);
		}
		return result;
	}

	/**
	 * 完整概览和单项详情共用同一批分析任务，任务结束后集中确定读数口径
	 * @param cached 分析器持有的快照及已完成的报告
	 * @returns 是否需要等待本版分析，已过期的版本不再调度
	 */
	private startAnalysis(cached: ICached) {
		const current = () => this.latest.get(cached.snap.entry) === cached && cached.generation === this.generation;
		if (current()) {
			const owner = this.targets.get(cached.snap.entry)?.source;
			for (const source of this.sources) {
				const { config, meta } = source;
				// 附带分析器只处理自身来源，独立分析器只接收能够完整表达的同协议快照
				if (!meta || cached.analyses.has(meta.id)
					|| !(meta.analyzer || meta.analyzeOwn && source === owner)) continue;
				cached.analyses.set(meta.id, undefined);
				cached.readers++;
				void run({ ...config, input: cached.file, snapshotId: cached.snap.id }, this.controller.signal, this.worker).then(report => {
					if (!current()) return;
					const analysis = report.analysis ?? {};
					// 同名诊断键由实际运行的分析器提供，不能沿用来源插件的词典
					for (const item of analysis.diagnostics ?? []) {
						if (item.messageRef) item.messageRef = { ...item.messageRef, plugin: meta.id };
					}
					if (analysis.measurements) analysis.measurements = readings(analysis.measurements);
					cached.analyses.set(meta.id, analysis);
				}).catch(error => {
					const failure: IOverview["diagnostics"][number] = { message: "analysis.failed", analysisFailure: meta.id, severity: "warning" };
					if (error instanceof ContractError) {
						failure.code = error.code;
						failure.args = error.args;
					}
					if (current()) cached.analyses.set(meta.id, { diagnostics: [failure] });
				}).finally(() => { cached.readers--; });
			}
			return this.sources.some(s => s.info.status === "loading") || [...cached.analyses.values()].some(item => !item);
		}
	}

	/**
	 * 复用未变化的索引及同入口构建任务
	 * @param key 服务签发的入口键
	 * @param signal 当前阅读请求的生命周期
	 */
	async open(key: string, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const target = this.targets.get(key);
		if (!target) throw new Error("入口无效");
		const cached = this.latest.get(key);
		if (cached && !this.stale(cached)) {
			cached.used = Date.now();
			return cached.snap;
		}
		let task = this.builds.get(key);
		if (!task || task.controller.signal.aborted) {
			const controller = new AbortController();
			const promise = this.build(target, controller.signal).finally(() => {
				if (this.builds.get(key)?.controller === controller) this.builds.delete(key);
			});
			this.builds.set(key, task = { controller, promise, active: 0 });
		}
		const shared = task;
		shared.active++;
		if (!signal) return shared.promise;

		// 单个读取者可以立即退出，最后一个读取者退出时才取消共享进程
		return new Promise<ISnapshot>((resolve, reject) => {
			const release = () => {
				if (--shared.active === 0) shared.controller.abort();
				reject(signal.reason);
			};
			signal.addEventListener("abort", release, { once: true });
			void shared.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", release));
		});
	}

	/**
	 * 在当前版本核对跨来源关系，关联方尚未解析时先返回本地详情
	 * @param cached 选中对象所在的版本
	 * @param id 对象标识
	 * @param before 是否检查执行前的状态
	 * @param compact 是否推迟读取完整材料和跨来源关联
	 */
	inspect(cached: ICached, id: string, before: boolean, compact = false): IDetail | undefined {
		const result = cached.store.detail(id, before, compact, cached.snap.count > 2000);
		if (!result || compact) return result;
		const { entity } = result;

		// 已展开的分页详情补齐分析器的读数，不把整个概览传给检查器
		if (result.materials) {
			result.pending = !!this.startAnalysis(cached);
			for (const analysis of cached.analyses.values()) {
				for (const row of analysis?.measurements ?? []) if (row.subject === id) result.materials.measurements.push(row);
			}
		}

		// 跨来源核对依赖对方支持的关联键，旧快照仍可查看自身记录
		const local = this.targets.get(cached.snap.entry);
		const keys = cached.store.keys(id);
		if (!keys.length) return result;
		if (!local || this.stale(cached)) return { ...result, notice: "snapshot.stale" };
		result.pending ||= this.sources.some(s => s.info.status === "loading");
		const candidates = new Set((local.session.keys ?? []).flatMap(k => this.peers.get(identity(k)) ?? []));
		let executions = 0;
		for (const peer of candidates) {
			if (peer.source === local.source) continue;
			const usable = keys.filter(k => supports(local.source.meta!, peer.source.meta!, JSON.parse(k)[0]));
			if (!usable.length) continue;
			if (this.failures.has(peer.key)) {
				result.notice = "association.partial";
				continue;
			}
			const other = this.latest.get(peer.key);
			if (!other || this.stale(other)) {
				result.pending = true;
				const generation = this.generation;
				if (!this.builds.has(peer.key)) void this.open(peer.key).catch(() => {
					if (generation === this.generation) this.failures.add(peer.key);
				});
				continue;
			}
			for (const match of other.store.matches(usable)) {
				const item = other.store.entity(match)!;
				if (item.type !== "observation") executions++;
				result.related.push({ entry: peer.key, snapshot: other.snap.id, entity: item, agent: peer.source.info.name, confidence: "confirmed" });
			}
		}
		// 多次展示可以指向同一执行，多个原生执行则只能作为候选
		if (executions > 1 || entity.type !== "observation" && cached.store.matches(keys).length > 1) {
			for (const row of result.related) row.confidence = "ambiguous";
		}
		return result;
	}
}
