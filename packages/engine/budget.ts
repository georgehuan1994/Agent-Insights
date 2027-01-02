import type { TBindings } from "../sdk/validation/serializable.js";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { ContractError, type ITraceBatch } from "@agent-insights/sdk";
import type { IBuildMetrics, IBuildStatus, TBuildStage } from "./protocol.js";

/** 每个进程持有独立的进度、采样器和仅在大文本出现时打开的暂存文件 */
export class BuildBudget {
	/** 每个任务从零开始计数，重试时保留实际产生的总读写量 */
	readonly metrics: IBuildMetrics = {
		elapsed: {}, bytes: { read: 0, decompress: 0, parse: 0 }, ioMs: { read: 0, decompress: 0, parse: 0 },
		entities: 0, facts: 0, relations: 0, spilled: 0, heap: 0, rss: 0,
	};

	/** 当前阶段 */
	stage: TBuildStage = "load";

	/** 上次切换阶段的单调时刻 */
	private since = performance.now();

	/** 下一次允许发送普通进度的时刻 */
	private next = 0;

	/** 父进程分配的临时文件，生命周期限于本次调用 */
	private readonly path: string;

	/** 大段正文所在的文件描述符 */
	private fd?: number;

	/** 接收父任务取消的信号 */
	private readonly signal: AbortSignal;

	/**
	 * 初始化一次独立的读取或构建
	 * @param path 随任务回收的私有文件路径
	 * @param signal 父进程发出的取消信号
	 */
	constructor(path: string, signal: AbortSignal) {
		this.path = path;
		this.signal = signal;
	}

	/**
	 * 记录读取服务的净用时，原始内容和位置均不进入 IPC
	 * @param phase 单次输入处理步骤
	 * @param bytes 本步处理的字节数
	 * @param ms 本步计时，毫秒
	 */
	io(phase: keyof IBuildMetrics["bytes"], bytes: number, ms: number) {
		this.metrics.bytes[phase] += bytes;
		this.metrics.ioMs[phase] += ms;
		if (this.stage === "read" && phase === "parse") this.change("parse");
		this.sample();
	}

	/**
	 * 合并连续阶段时长，强制在边界采样
	 * @param stage 新阶段
	 */
	change(stage: TBuildStage) {
		// 来源变化会触发新一轮读取，成果数量只计算本轮，资源开销累计所有尝试
		if (stage === "read") {
			this.metrics.entities = 0;
			this.metrics.facts = 0;
			this.metrics.relations = 0;
		}

		const now = performance.now();
		const elapsed = this.metrics.elapsed;
		elapsed[this.stage] = (elapsed[this.stage] ?? 0) + now - this.since;
		this.since = now;
		this.stage = stage;
		this.sample(true);
	}

	/**
	 * 在大段同步计算前给控制通道处理取消的机会
	 * @param stage 即将开始的步骤
	 */
	async enter(stage: TBuildStage) {
		this.change(stage);
		await setImmediate();
		this.signal.throwIfAborted();
	}

	/**
	 * 定期检查任务状态并记录采样峰值，限制进度消息频率
	 * @param force 是否在阶段边界强制上报
	 */
	sample(force = false) {
		this.signal.throwIfAborted();
		const now = performance.now();
		if (!force && now < this.next) return;
		this.next = now + 150;
		this.metrics.heap = Math.max(this.metrics.heap, process.memoryUsage().heapUsed);
		this.metrics.rss = Math.max(this.metrics.rss, process.resourceUsage().maxRSS * 1024);
		const progress: IBuildStatus = { stage: this.stage, code: "build." + this.stage, args: {}, retryable: false, metrics: this.metrics };
		if (process.connected) process.send?.({ progress });
	}

	/**
	 * 从已校验的批次中迁出长字符串，原始端点和关系仍在内存中供全量消歧
	 * @param input 宿主接收的批次
	 */
	append(input: ITraceBatch) {
		for (const row of input.entities ?? []) {
			this.stageEntity(row);
			this.metrics.facts += row.facts?.length ?? 0;
		}
		for (const group of [input.revisions, input.relations, input.diagnostics, input.measurements]) {
			for (const item of group ?? []) this.spill(item);
		}
		this.metrics.entities += input.entities?.length ?? 0;
		this.metrics.relations += input.relations?.length ?? 0;
		this.sample();
	}

	/**
	 * 同一活动可能分几次补充输出，重复暂存只处理新写入的字段
	 * @param row 插件已构造的可变实体
	 * @param bindings 解析期的宿主字段登记表，校验后的私有副本无需登记
	 */
	stageEntity(row: object, bindings?: TBindings) {
		this.spill(row, 0, bindings);
		this.sample();
	}

	/**
	 * 只改写记录中占用较大的自有字符串，禁止触发插件的访问器或改变数组结构
	 * @param item 当前暂存对象
	 * @param depth 递归层级，限制异常深度和循环
	 * @param bindings 当前解析尝试内的暂存字段
	 */
	private spill(item: object, depth = 0, bindings?: TBindings) {
		if (depth > 12 || !Object.isExtensible(item)) return;
		for (const key of Object.keys(item)) {
			const field = Object.getOwnPropertyDescriptor(item, key)!;
			const value = field.value;
			if (typeof value === "object" && value) this.spill(value, depth + 1, bindings);
			if (!field.configurable || !field.writable || typeof value !== "string" || value.length < 2048) continue;
			const fd = this.fd ??= openSync(this.path, "wx+", 0o600);
			// 逐个 UTF-16 码元往返，原文中孤立代理项也必须保持原值
			const buffer = Buffer.from(value, "utf16le");
			const offset = this.metrics.spilled;
			let n = 0;
			while (n < buffer.length) {
				const size = writeSync(fd, buffer, n, buffer.length - n, offset + n);
				if (!size) throw new ContractError("resource.limit");
				n += size;
			}
			this.metrics.spilled += n;
			bind(item, key, fd, offset, n);
			if (bindings) {
				const fields = bindings.get(item) ?? new Map<string, PropertyDescriptor>();
				fields.set(key, Object.getOwnPropertyDescriptor(item, key)!);
				bindings.set(item, fields);
			}
		}
	}

	/** 关闭临时文件，父进程在进程结束后负责最终回收 */
	close() {
		if (this.fd !== undefined) closeSync(this.fd);
		this.fd = undefined;
	}
}

/**
 * 让字段只引用文件位置，不在访问器闭包中保留原始字符串或写入缓冲
 * @param item 暂存对象
 * @param key 可重新赋值的原有字段
 * @param fd 当前任务独占的暂存文件
 * @param offset 起始字节位置
 * @param length 编码后的字节数
 */
function bind(item: object, key: string, fd: number, offset: number, length: number) {
	Object.defineProperty(item, key, {
		enumerable: true, configurable: true,
		/** 按需要还原单个字段 */
		get() {
			const buffer = Buffer.allocUnsafe(length);
			let done = 0;
			while (done < length) {
				const n = readSync(fd, buffer, done, length - done, offset + done);
				if (!n) throw new ContractError("snapshot.staging");
				done += n;
			}
			return buffer.toString("utf16le");
		},
		/**
		 * 允许来源在配对后补充或覆盖当前字段
		 * @param value 新的字段值
		 */
		set(value: unknown) {
			Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
		},
	});
}
