import type { Diagnostic, EvidenceRef } from "@agent-insights/sdk";

/** 工作台存储的无固定模式对象，仅在逐项校验后解释字段 */
export type RecordData = Record<string, any>;

/** 操作日志 k 中的对象字段或数组下标 */
type Key = string | number;

/**
 * 读取任意工作台对象，避免把数组当作结构化字段
 * @param value 已解析的 JSON 值
 */
export function record(value: unknown): RecordData {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * 读取列表，有缺失时返回空数组
 * @param value 可选的工作台数组字段
 */
export function list(value: unknown): any[] {
	return Array.isArray(value) ? value : [];
}

/**
 * 只接受可用的时间戳、耗时及读数
 * @param value 源记录中的数值
 */
export function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 将 JSON Pointer 的一段附到已知证据之后
 * @param base 最近一次整体赋值的路径
 * @param key 相对该路径的字段
 */
function child(base: EvidenceRef, key: Key): EvidenceRef {
	return { ...base, pointer: (base.pointer ?? "") + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1") };
}

/** 还原本地工作台快照，同时跟踪当前值在原始操作中的位置 */
export class Replay {
	/** 最后一条有效操作之后的状态 */
	public state?: RecordData;

	/** 最早的无效操作，后续操作不再执行 */
	public issue?: Diagnostic;

	/** 初始快照证据 */
	private base: EvidenceRef;

	/** 每个对象字段最后一次替换的位置 */
	private locations = new WeakMap<object, Map<Key, EvidenceRef>>();

	/** 保留同一张卡片的较早版本，排查进度更新和结果覆盖 */
	private history = new WeakMap<object, EvidenceRef[]>();

	/**
	 * 依次执行 JSONL 操作或读取一次性的 JSON 对象
	 * @param path 会话文件
	 * @param raw 原始文本，允许最后一行没有换行符
	 */
	public constructor(path: string, raw: string) {
		this.base = { path };
		if (path.endsWith(".json")) {
			try {
				const state = JSON.parse(raw.replace(/^\uFEFF/, ""));
				if (state !== record(state)) throw new Error();
				this.state = state;
			} catch {
				this.issue = { message: "无法读取工作台快照", evidence: [this.base] };
			}
			return;
		}

		// 有损路径操作可能改变此后所有下标，遇到首个错误停在有效前缀
		let line = 0, offset = 0;
		for (let start = 0; start < raw.length;) {
			const end = raw.indexOf("\n", start);
			const row = raw.slice(start, end < 0 ? raw.length : end);
			const ref: EvidenceRef = { path, line: ++line, offset, pointer: "/v" };
			offset += Buffer.byteLength(row) + 1;
			start = end < 0 ? raw.length : end + 1;
			if (!row || row === "\r") continue;
			try {
				const op = JSON.parse(line === 1 ? row.replace(/^\uFEFF/, "") : row);
				if (op.kind === 0 && !this.state && op.v === record(op.v)) {
					this.state = op.v;
					this.base = ref;
				} else this.apply(op, ref);
			} catch {
				this.issue = { message: "第 " + line + " 行操作无效，仅还原此前的有效前缀", evidence: [{ path, line, offset }] };
				break;
			}
		}
		if (!this.state && !this.issue) this.issue = { message: "缺少初始对象", evidence: [{ path }] };
	}

	/**
	 * 校验整条路径和操作参数后再修改状态，禁止沿原型或越界下标访问
	 * @param op 一条 Set、Push 或 Delete
	 * @param ref 当前操作的 v 值位置
	 */
	private apply(op: RecordData, ref: EvidenceRef): void {
		const keys = op.k;
		if (!this.state || !Array.isArray(keys) || !keys.length || ![1, 2, 3].includes(op.kind)) throw new Error();
		let node = this.state;
		let location = this.base;
		for (const [pos, key] of keys.entries()) {
			if (Array.isArray(node)) {
				if (!Number.isSafeInteger(key) || key < 0 || key >= node.length) throw new Error();
			} else if (node !== record(node) || typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) {
				throw new Error();
			}
			const old = Object.hasOwn(node, key) ? (node as RecordData)[key] : undefined;
			const source = this.locations.get(node)?.get(key) ?? child(location, key);
			if (pos < keys.length - 1) {
				node = old;
				location = source;
				continue;
			}

			// 删除数组元素保持后续槽位稳定，删除对象属性不影响同名继承属性
			if (op.kind === 3) {
				if (Array.isArray(node)) node[key] = null;
				else delete node[key];
				this.locations.get(node)?.delete(key);
			} else if (op.kind === 1) {
				if (!Object.hasOwn(op, "v")) throw new Error();
				this.set(node, key, op.v, ref, source);
			} else {
				const target = old ?? [];
				const keep = Object.hasOwn(op, "i") ? op.i : target.length;
				const values = Object.hasOwn(op, "v") ? op.v : [];
				if (!Array.isArray(target) || !Array.isArray(values) || !Number.isSafeInteger(keep) || keep < 0 || keep > target.length) throw new Error();
				for (const [offset, value] of values.entries()) {
					const at = keep + offset;
					const before = this.locations.get(target)?.get(at) ?? child(source, at);
					this.set(target, at, value, child(ref, offset), before);
				}
				target.length = keep + values.length;
				(node as RecordData)[key] = target;
			}
		}
	}

	/**
	 * 原位替换完整值，只为同槽位且标识不变的卡片保留旧证据
	 * @param node 父对象
	 * @param key 目标键
	 * @param value 新值
	 * @param ref 新值来源
	 * @param before 旧值来源
	 */
	private set(node: RecordData, key: Key, value: any, ref: EvidenceRef, before: EvidenceRef): void {
		const old = node[key];
		if (value?.kind === "toolInvocationSerialized" && value.toolCallId && old?.toolCallId === value.toolCallId && old.toolId === value.toolId) {
			const previous = this.history.get(old) ?? [];
			previous.push({ ...before, label: "已替换的卡片" });
			this.history.set(value, previous);
		}
		const fields = this.locations.get(node) ?? new Map<Key, EvidenceRef>();
		fields.set(key, ref);
		this.locations.set(node, fields);
		node[key] = value;
	}

	/**
	 * 定位最终值对应的原操作，正文仅附加当前字段的可展示投影
	 * @param keys 最终快照内的访问路径
	 * @param projection 限定字段后的安全正文，省略时仅记录位置
	 */
	public evidence(keys: Key[], projection?: unknown): EvidenceRef[] {
		let node: any = this.state;
		let ref = this.base;
		for (const key of keys) {
			ref = this.locations.get(node)?.get(key) ?? child(ref, key);
			node = node?.[key];
		}
		const result: EvidenceRef[] = [{ ...ref, projected: true, raw: JSON.stringify(projection) }];
		if (node && typeof node === "object") {
			for (const value of this.locations.get(node)?.values() ?? []) result.push(value);
			result.push(...this.history.get(node) ?? []);
		}
		return result;
	}
}
