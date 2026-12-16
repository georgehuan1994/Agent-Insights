import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { ReadFailure } from "../../shared/node/errors.js";
import { childStamp } from "../../claude/source.js";
import { sourceStamp } from "../../shared/node/source.js";
import { sessionKey, type TSelectedTarget } from "../../shared/catalog.js";
import type { TDisplayLine } from "../../shared/replay.js";
import { projectLine, projectReplay } from "../../shared/projection.js";
import type { ILoaded } from "../protocol.js";
import type { TWorkerLoaded, TQuery, TReply, TResult } from "./worker.js";
import type { HostDirectory, IHostSources } from "../../ued/catalog.js";

/** 解析任务在加载中、查询可用及失效后的互斥状态 */
type TSlotState = {
	/** 同分支的并发请求共享加载过程 */
	kind: "loading";

	/** 首次加载的解析任务 */
	task: Promise<TWorkerLoaded>;
} | {
	/** 解析已完成，允许按令牌查询 */
	kind: "ready";

	/** 含内部回放及来源版本的解析结果 */
	loaded: TWorkerLoaded;
} | {
	/** 线程已退出或任务已被淘汰 */
	kind: "failed";

	/** 用于区分主动淘汰、内存超限和解析失败的错误码 */
	reason: string;
};

/** 单个会话分支的解析任务及其快照缓存状态 */
interface ISlot {
	/**
	 * 服务端区分产品的会话或窗口缓存键
	 * Codex 直接使用逻辑线程 ID，Claude Code 加 `claude:` 前缀，如 `claude:123e4567-e89b-12d3-a456-426614174000`
	 * UED 在宿主目录键前加 `ued:` 前缀，如 `ued:claude~demo01`
	 */
	id: string;

	/** 目录核准的分支和所属产品 */
	target: TSelectedTarget;

	/** 用于比较宿主来源变化的 JSON 字符串，未启用 UED 时省略 */
	scope?: string;

	/** 唯一标识这份快照的随机 UUID，作为 `snapshot` 返回给浏览器 */
	token: string;

	/** 保存快照原始记录并处理查询的解析线程 */
	worker: Worker;

	/** 解析任务的当前状态 */
	state: TSlotState;

	/** 当前等待加载结果的请求数 */
	waiters: number;
}

/**
 * 根据已核验的目标选择缓存键，宿主复用唯一的分支 ID
 * @param target 核准的回放目标
 */
function cacheKey(target: TSelectedTarget): string {
	return sessionKey(target.provider, target.provider === "ued" ? target.branch.id : target.id);
}

/**
 * 比较同一会话内的分支，文件需同时匹配物理 ID 和路径
 * @param a 已缓存的目标
 * @param b 新请求的目标
 */
function sameBranch(a: TSelectedTarget, b: TSelectedTarget): boolean {
	if (a.provider !== b.provider || a.branch.id !== b.branch.id) return false;
	if (a.branch.kind === "host") return b.branch.kind === "host";
	return b.branch.kind === "file" && a.branch.path === b.branch.path;
}

/**
 * 向解析线程发送一条命令并等待结果
 * @param worker 持有快照的 Worker
 * @param query 本次内部请求
 */
function ask<Q extends TQuery>(worker: Worker, query: Q): Promise<TResult<Q>> {
	// 每条命令使用独立的端口对，避免并发响应相互干扰
	const { port1, port2 } = new MessageChannel();

	/**
	 * 发送命令并将端口事件转换为查询结果
	 * @param resolve 接收查询结果的回调
	 * @param reject 接收查询错误的回调
	 */
	function send(resolve: (result: TResult<Q>) => void, reject: (reason: Error) => void): void {
		let answered = false;

		/**
		 * 根据解析线程的响应完成或拒绝查询
		 * @param message Worker 回应
		 */
		function receive(message: TReply<TResult<Q>>): void {
			answered = true;
			if (message.ok) resolve(message.value);
			else reject(new ReadFailure(message.error));
			port1.close();
		}

		/** 以快照失效为由拒绝查询 */
		function expired(): void {
			reject(new ReadFailure("expired"));
		}

		/** 处理尚未收到回复就关闭的端口 */
		function ended(): void {
			if (answered) return;

			// 内存超限时端口可能先关闭，等主线程记录退出原因后再拒绝查询
			if (worker.threadId === -1) expired();
			else worker.once("exit", expired);
		}

		// 先监听回复与关闭事件，再把另一端交给解析线程
		port1.once("message", receive);
		port1.once("close", ended);
		worker.postMessage({ query, port: port2 }, [port2]);
	}
	return new Promise<TResult<Q>>(send);
}

/**
 * 判断快照依赖的文件或子代理目录是否发生变化
 * @param slot 待检查的快照或加载任务
 */
function changed(slot: ISlot): boolean {
	// 加载中的任务还没有版本信息，同一分支的请求可继续等待该任务
	if (slot.state.kind !== "ready") return false;
	const { loaded } = slot.state;

	// 主文件停止追加后仍可能出现新的 Claude 子代理文件
	if (loaded.provider === "claude" && loaded.children !== undefined && slot.target.provider === "claude"
		&& childStamp(slot.target.branch.path) !== loaded.children) return true;

	// 比较每个依赖文件的元数据，省去重新读取和解压正文的开销
	for (const [path, stamp] of loaded.stamps) {
		if (sourceStamp(path) !== stamp) return true;
	}
	return false;
}

/**
 * 等待共享快照加载完成并响应当前请求的取消信号
 * @param slot 正在加载的快照
 * @param signal 当前 HTTP 请求的取消信号
 */
async function waitFor(slot: ISlot, signal?: AbortSignal): Promise<TWorkerLoaded> {
	if (slot.state.kind === "failed") throw new ReadFailure(slot.state.reason);
	if (slot.state.kind === "ready") return slot.state.loaded;
	const { task } = slot.state;
	if (!signal) return task;
	const controller = signal;

	/**
	 * 将当前请求的等待结果绑定到快照任务和取消事件
	 * @param resolve 接收加载结果的回调
	 * @param reject 接收加载错误或取消通知的回调
	 */
	function wait(resolve: (result: TWorkerLoaded) => void, reject: (reason: Error) => void): void {
		/** 结束当前请求的等待并报告取消 */
		function cancel(): void { reject(new ReadFailure("aborted")); }

		/** 移除当前请求的取消监听器 */
		function release(): void { controller.removeEventListener("abort", cancel); }

		// 单个标签页断开只取消自己的等待，其他请求仍可接收同一任务的结果
		controller.addEventListener("abort", cancel, { once: true });
		void task.then(resolve, reject).finally(release);
	}
	return new Promise<TWorkerLoaded>(wait);
}

/** 管理回放快照、解析线程和按快照发起的查询 */
export class ReplayCache {
	/** 本机 Codex 会话根目录，如 `D:\.codex\sessions` */
	private readonly sessions: string;

	/** 启用 Claude Code 时的配置根目录，如 `D:\.claude` */
	private readonly claudeHome?: string;

	/** 服务共享的只读宿主目录索引 */
	private readonly host?: HostDirectory;

	/** 按最近使用顺序排列的快照和加载任务，键为快照 ID */
	private readonly slots = new Map<string, ISlot>();

	/** 缓存是否已关闭 */
	private closed = false;

	/**
	 * 初始化应用持有的快照缓存
	 * @param home 本机 Codex 根目录，如 `D:\.codex`
	 * @param claudeHome 启用 Claude Code 时的配置根目录，如 `D:\.claude`
	 * @param host 启用 UED 时的目录服务
	 */
	public constructor(home: string, claudeHome?: string, host?: HostDirectory) {
		this.sessions = join(home, "sessions");
		this.claudeHome = claudeHome;
		this.host = host;
	}

	/**
	 * 从缓存移除快照并终止对应的解析线程
	 * @param slot 待释放的快照或加载任务
	 */
	private async release(slot: ISlot): Promise<void> {
		// 先移除快照入口，让并发查询立即失效并避免重复终止线程
		if (!this.slots.delete(slot.token)) return;
		if (slot.state.kind !== "failed") slot.state = { kind: "failed", reason: "expired" };
		await slot.worker.terminate();
	}

	/**
	 * 按核准目标组装解析命令，宿主只传目录键，原生产品必须提供文件路径
	 * @param target 已选定的分支
	 * @param sources 宿主索引提供的关联范围
	 */
	private command(target: TSelectedTarget, sources?: IHostSources): Extract<TQuery, {
		/** 仅生成加载命令 */
		action: "load";
	}> {
		switch (target.provider) {
			case "codex":
				return { action: "load", provider: "codex", id: target.id, path: target.branch.path, sessions: this.sessions, sources };
			case "claude":
				if (!this.claudeHome) throw new ReadFailure("not-found");
				return { action: "load", provider: "claude", id: target.id, path: target.branch.path, claudeHome: this.claudeHome, sources };
			case "ued":
				if (!sources) throw new ReadFailure("not-found");
				return { action: "load", provider: "ued", id: target.branch.id, sessions: this.sessions, claudeHome: this.claudeHome, sources };
		}
	}

	/**
	 * 为选定分支启动解析线程并登记快照加载任务
	 * @param target 目录核准的加载目标
	 * @param sources 当前来源涉及的窗口和宿主历史
	 */
	private create(target: TSelectedTarget, sources?: IHostSources): ISlot {
		const query = this.command(target, sources);

		// 同时保留的加载任务和快照总计最多三份，满额时淘汰最久未使用的一份
		const oldest: ISlot | undefined = this.slots.values().next().value;
		if (this.slots.size >= 3 && oldest) void this.release(oldest);

		// 使用独立入口和内存上限，避免解析线程继承主进程的调试或测试参数
		const worker = new Worker(new URL("./worker-entry.mjs", import.meta.url), {
			execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 1536 },
		});

		// 共享同一任务，首次成功后再为快照登记版本
		const slot: ISlot = { id: cacheKey(target), target, scope: JSON.stringify(sources), worker, token: randomUUID(), waiters: 0,
			state: { kind: "loading", task: ask(worker, query) } };
		const all = this.slots;

		/**
		 * 记录解析线程的失败原因
		 * @param error 线程错误
		 */
		function failed(error: NodeJS.ErrnoException): void {
			// 单独标记内存超限，其他异常统一隐藏系统路径和调用栈
			slot.state = { kind: "failed", reason: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "size" : "worker" };
		}

		/** 移除已退出线程的快照并保留原有失败原因 */
		function exited(): void {
			if (slot.state.kind !== "failed") slot.state = { kind: "failed", reason: "worker" };
			all.delete(slot.token);
		}
		worker.once("error", failed);
		worker.once("exit", exited);
		this.slots.set(slot.token, slot);
		return slot;
	}

	/**
	 * 获取指定会话的有效快照并更新使用顺序
	 * @param id 待核对的会话或窗口缓存键，如 `ued:claude~demo01`
	 * @param token 服务端签发的快照 ID
	 */
	private current(id: string, token: string): ISlot {
		// 只允许查询属于该会话且已成功加载的快照
		const slot = this.slots.get(token);
		if (slot?.state.kind !== "ready" || slot.id !== id) throw new ReadFailure("expired");

		// 利用 Map 的插入顺序将刚访问的快照移到队尾
		this.slots.delete(token);
		this.slots.set(token, slot);
		return slot;
	}

	/**
	 * 加载指定会话分支的回放快照
	 * @param target 由目录选出的原生会话文件或宿主目录项
	 * @param signal 请求中断信号
	 */
	public async load(target: TSelectedTarget, signal?: AbortSignal): Promise<ILoaded> {
		// 等宿主索引就绪，确定本次回放关联的窗口与历史记录
		if (this.host) await this.host.ready();
		const id = cacheKey(target);
		const sources = this.host?.sources(id);
		const scope = JSON.stringify(sources);
		if (signal?.aborted) throw new ReadFailure("aborted");
		if (this.closed) throw new ReadFailure("expired");

		// 会话、分支、宿主范围和来源版本均匹配时复用快照或正在运行的任务
		let slot: ISlot | undefined;
		for (const item of this.slots.values()) {
			if (item.id === id && sameBranch(item.target, target) && item.scope === scope && item.state.kind !== "failed" && !changed(item)) {
				slot = item;
				break;
			}
		}
		slot ??= this.create(target, sources);

		// 每个请求独立等待，加载完成后再次核验取消状态和快照有效性
		slot.waiters++;
		try {
			const loaded = await waitFor(slot, signal);
			if (signal?.aborted) throw new ReadFailure("aborted");
			if (slot.state.kind === "loading") slot.state = { kind: "ready", loaded };
			this.current(id, slot.token);

			// 新快照可用后再清理同一分支的旧版本
			for (const old of this.slots.values()) {
				if (old !== slot && old.id === id && sameBranch(old.target, target) && old.state.kind === "ready") void this.release(old);
			}
			return { snapshot: slot.token, replay: projectReplay(loaded.replay) };
		} catch (error) {
			// 优先返回已记录的线程失败原因，区分资源不足和普通淘汰
			if (slot.state.kind === "failed") throw new ReadFailure(slot.state.reason);
			throw error;
		} finally {
			// 最后一个等待者离开时，回收尚未成功加载的解析任务
			slot.waiters--;
			if (!slot.waiters && slot.state.kind !== "ready") void this.release(slot);
		}
	}

	/**
	 * 按来源短名和行号读取快照中的一条展示记录
	 * @param id 该快照所属的会话或窗口缓存键，如 `ued:claude~demo01`
	 * @param snapshot 加载时返回的快照 UUID
	 * @param file 快照中的来源文件短名，如 `A`、`S1`、`W1`
	 * @param line 从 1 开始的物理行号或快照内记录序号
	 */
	public async record(id: string, snapshot: string, file: string, line: number): Promise<TDisplayLine> {
		return projectLine(await ask(this.current(id, snapshot).worker, { action: "record", file, line }));
	}

	/**
	 * 搜索快照并返回各条目的首个匹配行号
	 * @param id 该快照所属的会话或窗口缓存键，Claude Code 如 `claude:123e4567-e89b-12d3-a456-426614174000`
	 * @param snapshot 加载时返回的快照 UUID
	 * @param term 字面搜索词或行号定位表达式，如 `L12`、`A:12[1]`
	 * @returns 条目定位键到首个匹配行号的映射，如 `{"A-12-1":12}`
	 */
	public async search(id: string, snapshot: string, term: string): Promise<Record<string, number>> {
		return ask(this.current(id, snapshot).worker, { action: "search", term });
	}

	/**
	 * 判断快照的来源文件或宿主记录范围是否已变化
	 * @param id 该快照所属的会话或窗口缓存键，如 `ued:claude~demo01`
	 * @param snapshot 加载时返回的快照 UUID
	 */
	public async changes(id: string, snapshot: string): Promise<boolean> {
		const slot = this.current(id, snapshot);
		if (changed(slot)) return true;

		// 文件版本未变时，宿主索引仍可能发现与当前会话关联的新记录
		if (this.host) await this.host.ready();
		return slot.scope !== JSON.stringify(this.host?.sources(id));
	}

	/** 关闭缓存和宿主目录并等待所有解析线程退出 */
	public async close(): Promise<void> {
		this.closed = true;
		this.host?.close();
		const pending: Promise<void>[] = [];
		for (const slot of this.slots.values()) pending.push(this.release(slot));
		await Promise.all(pending);
	}
}
