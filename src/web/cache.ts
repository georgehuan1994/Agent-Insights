import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { ReadFailure } from "../codex/rollout.js";
import { childStamp } from "../claude/source.js";
import { sourceStamp } from "../codex/source.js";
import type { IRecordLine, IReplay } from "../replay/model.js";
import type { ILoaded, TQuery, IReply } from "./worker.js";
import type { HostDirectory, IHostSources } from "../ued/catalog.js";

interface ISnapshot {
	/** 服务端临时标识，不接受外部路径 */
	snapshot: string;
	/** 仅含定位和展示数据，原文按行查询 */
	replay: IReplay;
}

interface ISlot {
	/** 线程 ID */
	id: string;
	/** 物理末端路径，同线程的不同分支不能混用 */
	path: string;
	/** 选定宿主窗口和元数据的版本，不包含协议正文 */
	scope?: string;
	/** 此实例持有的不可变快照 */
	token: string;
	/** 持有可见行正文的唯一 Worker */
	worker: Worker;
	/** 同一物理分支的并发读取共享一次解析 */
	ready: Promise<ILoaded>;
	/** 当前等待解析的请求数 */
	waiters: number;
	/** 就绪后写入快照对应的来源标识 */
	stamps?: Map<string, string>;
	/** Claude 主文件可能不再追加，但新派发的子文件刚刚落盘 */
	children?: string;
	/** 关闭或 Worker 异常退出的原因 */
	failure?: string;
}

/**
 * 单次命令独占一对消息端口，查询响应无需复制其它记录
 * @param worker 持有快照的 Worker
 * @param query 本次内部请求
 */
function ask<T>(worker: Worker, query: TQuery): Promise<T> {
	const { port1, port2 } = new MessageChannel();
	/**
	 * 在投递消息前绑定响应与关闭事件
	 * @param resolve 查询结果
	 * @param reject 数据或 Worker 错误
	 */
	function send(resolve: (result: T) => void, reject: (reason: Error) => void): void {
		let answered = false;
		/**
		 * 仅接收 Worker 已转换的错误码
		 * @param message Worker 回应
		 */
		function receive(message: IReply): void {
			answered = true;
			if (message.error) reject(new ReadFailure(message.error));
			else resolve(message.value as T);
			port1.close();
		}
		/** 服务端会根据 Worker 的退出原因区分资源不足和普通淘汰 */
		function expired(): void {
			reject(new ReadFailure("expired"));
		}
		/** V8 超限时对端先关闭，等 Worker 的 error 和 exit 事件记录原因后再拒绝 */
		function ended(): void {
			if (answered) return;
			if (worker.threadId === -1) expired();
			else worker.once("exit", expired);
		}
		port1.once("message", receive);
		port1.once("close", ended);
		worker.postMessage({ query, port: port2 }, [port2]);
	}
	return new Promise<T>(send);
}

/**
 * 检查所有关联来源的元数据，不重新读取或解压正文
 * @param slot 已装配的文件快照
 */
function changed(slot: ISlot): boolean {
	if (!slot.stamps) return false;
	if (slot.children !== undefined && childStamp(slot.path) !== slot.children) return true;
	for (const [path, stamp] of slot.stamps) {
		if (sourceStamp(path) !== stamp) return true;
	}
	return false;
}

/**
 * 单独取消消费者，避免一个标签页断开使其他标签页的同次读取失败
 * @param slot 正在加载的快照
 * @param signal 当前 HTTP 请求的取消信号
 */
async function waitFor(slot: ISlot, signal?: AbortSignal): Promise<ILoaded> {
	if (!signal) return slot.ready;
	const controller = signal;
	/**
	 * 取消事件总是以稳定的错误码结束等待
	 * @param resolve 本次消费者的完成函数
	 * @param reject 本次消费者的取消函数
	 */
	function wait(resolve: (result: ILoaded) => void, reject: (reason: Error) => void): void {
		/** 取消属于一个消费者，不直接停止 Worker */
		function cancel(): void { reject(new ReadFailure("aborted")); }
		/** 结束后删除监听，避免请求连带持有快照 */
		function release(): void { controller.removeEventListener("abort", cancel); }
		controller.addEventListener("abort", cancel, { once: true });
		void slot.ready.then(resolve, reject).finally(release);
	}
	return new Promise<ILoaded>(wait);
}

/** 限制常驻快照及解析任务总数，最近使用的快照保留在队尾 */
export class ReplayCache {
	/** 本机正常会话目录 */
	private readonly sessions: string;
	/** 由启动参数指定的 Claude Code 根目录 */
	private readonly claudeHome?: string;
	/** 服务共享的只读宿主目录 */
	private readonly host?: HostDirectory;
	/** 包含正在解析任务的 LRU */
	private readonly slots = new Map<string, ISlot>();
	/** 关闭后不再创建新的任务 */
	private closed = false;

	/**
	 * 初始化应用持有的快照缓存
	 * @param home 本机 Codex 数据目录
	 * @param claudeHome 启用 Claude Code 时的配置根目录
	 * @param host 启用 UED 时的目录服务
	 */
	public constructor(home: string, claudeHome?: string, host?: HostDirectory) {
		this.sessions = join(home, "sessions");
		this.claudeHome = claudeHome;
		this.host = host;
	}

	/**
	 * 释放实例并禁止再次从快照 ID 找到该实例
	 * @param slot 被淘汰或取消的对象
	 */
	private async release(slot: ISlot): Promise<void> {
		if (!this.slots.delete(slot.token)) return;
		slot.failure ??= "expired";
		await slot.worker.terminate();
	}

	/**
	 * 在独立的 TypeScript 加载器中解析，禁止继承主进程的调试和测试参数
	 * @param id 选定的线程 ID
	 * @param path 服务器核准的物理路径
	 * @param sources 当前来源涉及的窗口和宿主历史
	 */
	private create(id: string, path: string, sources?: IHostSources): ISlot {
		const oldest: ISlot | undefined = this.slots.values().next().value;
		if (this.slots.size >= 3 && oldest) void this.release(oldest);
		const worker = new Worker(new URL("./worker-entry.mjs", import.meta.url), {
			execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 1536 },
		});
		const provider = id.startsWith("ued:") ? "ued" : id.startsWith("claude:") ? "claude" : "codex";
		const slot: ISlot = { id, path, scope: JSON.stringify(sources), worker, token: randomUUID(), waiters: 0,
			ready: ask<ILoaded>(worker, { action: "load", provider, id: id.slice(id.indexOf(":") + 1), path,
				sessions: this.sessions, claudeHome: this.claudeHome, sources }) };
		const all = this.slots;
		/**
		 * 隐藏系统异常附带的路径和执行栈，仅暴露资源类错误
		 * @param error 线程错误
		 */
		function failed(error: NodeJS.ErrnoException): void {
			slot.failure = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "size" : "worker";
		}
		/** 异常退出不能留下指向已关闭端口的快照 */
		function exited(): void {
			slot.failure ??= "worker";
			all.delete(slot.token);
		}
		worker.once("error", failed);
		worker.once("exit", exited);
		this.slots.set(slot.token, slot);
		return slot;
	}

	/**
	 * 只有 ID 与不可变快照同时匹配才能查询
	 * @param id 线程 ID
	 * @param token 服务端签发的快照 ID
	 */
	private current(id: string, token: string): ISlot {
		const slot = this.slots.get(token);
		if (!slot?.stamps || slot.id !== id || slot.failure) throw new ReadFailure("expired");
		this.slots.delete(token);
		this.slots.set(token, slot);
		return slot;
	}

	/**
	 * 加载或复用同一分支的快照，更新成功之后才丢弃旧快照
	 * @param id 逻辑线程 ID
	 * @param path 服务端目录给出的物理分支
	 * @param signal 请求中断信号
	 */
	public async load(id: string, path: string, signal?: AbortSignal): Promise<ISnapshot> {
		if (this.host) await this.host.ready();
		const sources = this.host?.sources(id);
		const scope = JSON.stringify(sources);
		if (signal?.aborted) throw new ReadFailure("aborted");
		if (this.closed) throw new ReadFailure("expired");
		let slot: ISlot | undefined;
		for (const item of this.slots.values()) {
			if (item.id === id && item.path === path && item.scope === scope && !item.failure && !changed(item)) {
				slot = item;
				break;
			}
		}
		slot ??= this.create(id, path, sources);
		slot.waiters++;
		try {
			const { replay, stamps, children } = await waitFor(slot, signal);
			if (signal?.aborted) throw new ReadFailure("aborted");
			slot.stamps = stamps;
			slot.children = children;
			this.current(id, slot.token);
			for (const old of this.slots.values()) {
				if (old !== slot && old.id === id && old.path === path && old.stamps) void this.release(old);
			}
			return { snapshot: slot.token, replay };
		} catch (error) {
			if (slot.failure) throw new ReadFailure(slot.failure);
			throw error;
		} finally {
			slot.waiters--;
			if (!slot.waiters && !slot.stamps) void this.release(slot);
		}
	}

	/**
	 * 按已展示的标签和物理行号调取原记录
	 * @param id 线程 ID
	 * @param snapshot 快照 ID
	 * @param file 文件标签
	 * @param line 从 1 开始的物理行号
	 */
	public async record(id: string, snapshot: string, file: string, line: number): Promise<IRecordLine> {
		return ask(this.current(id, snapshot).worker, { action: "record", file, line });
	}

	/**
	 * 按条目键返回命中的行号
	 * @param id 线程 ID
	 * @param snapshot 快照 ID
	 * @param term 字面搜索词或行号
	 */
	public async search(id: string, snapshot: string, term: string): Promise<Record<string, number>> {
		return ask(this.current(id, snapshot).worker, { action: "search", term });
	}

	/**
	 * 比较当前文件与快照中原始读取时的元数据
	 * @param id 线程 ID
	 * @param snapshot 快照 ID
	 */
	public async changes(id: string, snapshot: string): Promise<boolean> {
		const slot = this.current(id, snapshot);
		if (changed(slot)) return true;
		if (this.host) await this.host.ready();
		return slot.scope !== JSON.stringify(this.host?.sources(id));
	}

	/** 应用退出时回收所有解析线程 */
	public async close(): Promise<void> {
		this.closed = true;
		this.host?.close();
		const pending: Promise<void>[] = [];
		for (const slot of this.slots.values()) pending.push(this.release(slot));
		await Promise.all(pending);
	}
}
