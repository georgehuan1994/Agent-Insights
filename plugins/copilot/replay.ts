import { localized, phrase } from "./translations.js";
import type { IDiagnostic, IEvidenceRef } from "@agent-insights/sdk";
import { argumentsOf } from "./sdk-display.js";

/** 工作台存储的无固定模式对象，仅在逐项校验后解释字段 */
export type TRecordData = Record<string, any>;

/** 工作台操作路径中的对象字段或从 0 开始的数组下标，如 `["requests", 0, "response"]` 中的各段 */
type TKey = string | number;

/** 单次有效写入引起的字段变化，响应状态和队列长度默认使用数值 */
export interface IStateChange<T = number> {
	/** 写入前的读数、标记或标题 */
	previousValue: T;

	/** 写入后的读数、标记或标题 */
	currentValue: T;

	/** 触发变化的日志行和字段位置，如 `/v/value` */
	ref: IEvidenceRef;
}

/** 待处理队列的长度变化，只保留可核对的投递方式 */
export interface IQueueChange extends IStateChange {
	/** 增减的条目是否全部标记为补充输入，如 `steering`，混合修改时省略 */
	delivery?: "steering";
}

/**
 * 读取任意工作台对象，避免把数组当作结构化字段
 * @param value 已解析的 JSON 值
 * @returns 原始对象，其他输入返回空对象
 */
export function record(value: unknown): TRecordData {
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
 * 提取非负的有限数值，保留时间戳、耗时或用量的原始单位
 * @param value 源记录中的数值
 * @returns 合法数值，缺失或无效时返回 undefined
 */
export function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 从允许展示的字段中排除界面生成的解释和分类，证据仅包含来源记录的投影
 * @param attributes 已限定范围的活动字段
 */
export function projected(attributes: TRecordData) {
	const { displayName, sourceType, explanation, preview, track, masked, confirmationLabel, responseStatus, reviewStatus,
		displayNameKey, explanationKey, explanationArgs, previewKey, previewOriginal, previewGenerated, responseStatusKey, confirmationLabelKey,
		inputSourceKey, outputSourceKey, parameterSourceKey, inputFromHost, reviewStatusKey, availabilityKey,
		inputSource, outputSource, parameterSource, availability, editCount, editGroups, callEntity, timingEntity,
		questionCount, responseCount, buttonCount, progressCount, workspaceEditCount, oldResourceCount, newResourceCount,
		timingSource, undoCheckpointId, nextCheckpointId, ...fields } = attributes;
	return fields;
}

/**
 * 将 JSON Pointer 的一段附到已知证据之后
 * @param base 最近一次整体赋值的路径
 * @param key 相对该路径的字段或从 0 开始的数组下标
 */
function child(base: IEvidenceRef, key: TKey): IEvidenceRef {
	return { ...base, pointer: (base.pointer ?? "") + "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1") };
}

/** 还原本地工作台快照，同时跟踪当前值在原始操作中的位置 */
export class Replay {
	/** 最后一条有效操作之后的状态 */
	public state?: TRecordData;

	/** 最早的无效操作，后续操作不再执行 */
	public issue?: IDiagnostic;

	/** 会话级待处理请求数量的变化，不保存队列里的输入内容 */
	public readonly queue: IQueueChange[] = [];

	/** 工作台待处理编辑标记的切换，不据此判定审阅结果 */
	public readonly pendingEdits: IStateChange<boolean>[] = [];

	/** 明确写入或清除的会话标题，省略表示无标题 */
	public readonly titles: IStateChange<string | undefined>[] = [];

	/** 按最终请求对象查找其等待和恢复历史，已被替换的请求不再参与回放 */
	public readonly transitions = new WeakMap<object, IStateChange[]>();

	/** 原地更换标识后需要先读到新请求的初始状态，不能拿旧状态推断恢复 */
	private readonly reset = new WeakSet<object>();

	/** 正在回放的会话文件及本次授权版本 */
	public readonly file: IEvidenceRef;

	/** 初始快照证据 */
	private base: IEvidenceRef;

	/** 每个对象字段最后一次替换的位置 */
	private locations = new WeakMap<object, Map<TKey, IEvidenceRef>>();

	/** 保留同一张卡片或提问的较早位置，区分首次出现与交互后的重写 */
	private history = new WeakMap<object, IEvidenceRef[]>();

	/**
	 * 依次执行 JSONL 操作或读取一次性的 JSON 对象
	 * @param file 已读取的会话文件及版本，相对路径如 `workspaceStorage/bookshop/chatSessions/demo.jsonl`
	 * @param raw 原始文本，允许最后一行没有换行符
	 */
	public constructor(file: IEvidenceRef, raw: string) {
		this.file = file;
		const { path } = file;
		// 旧版 JSON 保存完整会话，内部字段直接定位到快照根对象
		this.base = file;
		if (path.endsWith(".json")) {
			try {
				const state = JSON.parse(raw.replace(/^\uFEFF/, ""));
				if (state !== record(state)) throw new Error();
				this.state = state;
			} catch {
				this.issue = { ...localized("message", "cannotReadWorkbenchSnapshot"), evidence: [this.base] };
			}
			return;
		}

		// 有损路径操作可能改变此后所有下标，遇到首个错误停在有效前缀
		let line = 0, offset = 0;
		for (let start = 0; start < raw.length;) {
			const end = raw.indexOf("\n", start);
			const row = raw.slice(start, end < 0 ? raw.length : end);
			const ref: IEvidenceRef = { ...file, line: ++line, offset, pointer: "/v" };

			// CRLF 中的回车已计入行内容，只有找到换行符时才额外计入一个字节
			offset += Buffer.byteLength(row) + (end < 0 ? 0 : 1);
			start = end < 0 ? raw.length : end + 1;
			if (!row.trim()) continue;

			// 初始对象只允许出现在第一条有效操作，后续操作依次修改该对象
			try {
				const op = JSON.parse(line === 1 ? row.replace(/^\uFEFF/, "") : row);
				if (op.kind === 0 && !this.state && op.v === record(op.v)) {
					this.state = op.v;
					this.base = ref;
				} else this.apply(op, ref);
			} catch {
				this.issue = { code: "invalidOperationOnThisLineOnly",
					message: phrase("invalidOperationOnThisLineOnly", { line }), evidence: [{ ...file, line, ...(ref.offset !== undefined && { offset: ref.offset }) }] };
				break;
			}
		}
		if (!this.state && !this.issue) this.issue = { ...localized("message", "missingInitialObject"), evidence: [file] };
	}

	/**
	 * 校验整条路径和操作参数后再修改状态，禁止沿原型或越界下标访问
	 * @param op 一条 Set、Push 或 Delete
	 * @param ref 当前操作的 v 值位置
	 */
	private apply(op: TRecordData, ref: IEvidenceRef): void {
		const keys = op.k;
		if (!this.state || !Array.isArray(keys) || !keys.length || ![1, 2, 3].includes(op.kind)) throw new Error();
		let node = this.state;
		let location = this.base;
		for (const [pos, key] of keys.entries()) {
			// 数组下标只能指向已有槽位，对象路径不能穿过继承成员
			if (Array.isArray(node)) {
				if (!Number.isSafeInteger(key) || key < 0 || key >= node.length) throw new Error();
			} else if (node !== record(node) || typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) {
				throw new Error();
			}
			const old = Object.hasOwn(node, key) ? (node as TRecordData)[key] : undefined;
			const source = this.locations.get(node)?.get(key) ?? child(location, key);
			if (pos < keys.length - 1) {
				node = old;
				location = source;
				continue;
			}

			// 删除数组元素保持后续槽位稳定，删除对象属性不影响同名继承属性
			if (op.kind === 3) {
				if (keys.length === 3 && keys[0] === "requests" && key === "requestId") {
					this.transitions.delete(node);
					this.reset.add(node);
				}

				// 清除标题没有写入值，将证据定位到要删除的字段名
				if (keys.length === 1 && key === "customTitle" && typeof old === "string" && old.trim()) {
					this.titles.push({ previousValue: old, currentValue: undefined, ref: { ...ref, pointer: "/k/0" } });
				}
				if (Array.isArray(node)) node[key] = null;
				else delete node[key];
				this.locations.get(node)?.delete(key);
			} else if (op.kind === 1) {
				if (!Object.hasOwn(op, "v")) throw new Error();
				this.observe(keys, old, op.v, ref);
				this.set(node, key, op.v, ref, source);
			} else {
				// Push 中的 i 是保留长度，省略时从数组末尾追加，省略 v 时只截短数组
				const target = old ?? [];
				const keep = Object.hasOwn(op, "i") ? op.i : target.length;
				const values = Object.hasOwn(op, "v") ? op.v : [];
				if (!Array.isArray(target) || !Array.isArray(values) || !Number.isSafeInteger(keep) || keep < 0 || keep > target.length) throw new Error();

				// 仅记录能证实的长度差，单纯截短时指向保留长度而非缺省的追加值
				if (keys.length === 1 && key === "pendingRequests") {
					// 只在纯追加或纯截短时核对增减条目，不能把混合替换误作一种投递
					const changed = keep === target.length ? values : !values.length ? target.slice(keep) : undefined;
					this.queueChange(target.length, keep + values.length, values.length ? ref : { ...ref, pointer: "/i" }, changed);
				}

				// 先对照旧槽位追踪卡片被覆盖前的证据，再丢弃多余的尾部
				for (const [offset, value] of values.entries()) {
					const at = keep + offset;
					const before = this.locations.get(target)?.get(at) ?? child(source, at);
					if (keys.length === 1 && key === "requests") this.replaceRequest(target[at], value, child(ref, offset));
					this.set(target, at, value, child(ref, offset), before);
				}
				target.length = keep + values.length;
				(node as TRecordData)[key] = target;
			}
		}
	}

	/**
	 * 捕获会话改名、整段替换和局部赋值中的状态变化，跳过不可比的读数
	 * @param keys 操作目标，如 `["requests", 0, "modelState", "value"]`
	 * @param old 目标字段的旧值
	 * @param value 即将写入的完整值
	 * @param ref 写入值在原始日志中的位置
	 */
	private observe(keys: TKey[], old: any, value: any, ref: IEvidenceRef): void {
		const [root, row, field, leaf] = keys;
		if (root === "pendingRequests" && keys.length === 1 && Array.isArray(old) && Array.isArray(value)) {
			this.queueChange(old.length, value.length, ref);
		}
		if (root === "hasPendingEdits" && keys.length === 1 && typeof old === "boolean" && typeof value === "boolean" && old !== value) {
			this.pendingEdits.push({ previousValue: old, currentValue: value, ref });
		}
		if (root === "customTitle" && keys.length === 1 && (typeof value === "string" || value === null)) {
			const previousValue = typeof old === "string" && old.trim() ? old : undefined;
			const currentValue = value?.trim() ? value : undefined;
			if (previousValue !== currentValue) this.titles.push({ previousValue, currentValue, ref });
		}
		if (root !== "requests") return;

		// 整份数组和单个槽位替换都需要重新核对身份，不能把同位置当作同一请求
		if (keys.length === 1) {
			for (const [i, request] of list(value).entries()) this.replaceRequest(old?.[i], request, child(ref, i));
		} else if (keys.length === 2) {
			this.replaceRequest(old, value, ref);
		} else if (typeof row === "number") {
			const request = this.state?.requests?.[row];
			if (field === "requestId" && keys.length === 3 && old !== value) {
				this.transitions.delete(request);
				this.reset.add(request);
			}
			if (field !== "modelState") return;
			if (keys.length === 3) this.transition(request, old?.value, value?.value, child(ref, "value"));
			if (keys.length === 4 && leaf === "value") this.transition(request, old, value, ref);
		}
	}

	/**
	 * 仅在相同请求标识且时间不冲突时将同槽位的历史转交给新对象
	 * @param old 替换前的请求
	 * @param next 新请求，追加或改用其他请求时从当前状态开始
	 * @param ref 新请求的写入位置
	 */
	private replaceRequest(old: any, next: any, ref: IEvidenceRef): void {
		if (typeof old?.requestId !== "string" || !old.requestId || old.requestId !== next?.requestId
			|| old.timestamp !== undefined && next.timestamp !== undefined && old.timestamp !== next.timestamp) return;
		if (this.reset.has(old)) return;
		const history = this.transitions.get(old);
		if (history) this.transitions.set(next, history);
		this.transition(next, old.modelState?.value, next.modelState?.value, child(child(ref, "modelState"), "value"));
	}

	/**
	 * 保留出入等待状态的明确切换，工作台可能在已完成请求上再次写入等待
	 * @param request 当前槽位的请求对象
	 * @param previousValue 原状态编号，0 为进行中，4 为等待输入
	 * @param currentValue 新状态编号
	 * @param ref 新状态编号的写入位置
	 */
	private transition(request: TRecordData, previousValue: unknown, currentValue: unknown, ref: IEvidenceRef): void {
		if (this.reset.delete(request)) return;
		if (typeof previousValue !== "number" || typeof currentValue !== "number" || previousValue === currentValue) return;
		if (previousValue !== 4 && currentValue !== 4) return;
		if (![previousValue, currentValue].every(value => Number.isInteger(value) && value >= 0 && value <= 4)) return;
		const history = this.transitions.get(request) ?? [];
		history.push({ previousValue, currentValue, ref });
		this.transitions.set(request, history);
	}

	/**
	 * 记录队列数量变化，忽略同长度的内容替换
	 * @param previousValue 操作前的请求数量
	 * @param currentValue 操作后的请求数量
	 * @param ref 队列操作的证据位置
	 * @param changed 单向追加或移除的条目，仅检查投递标记，不保留输入内容
	 */
	private queueChange(previousValue: number, currentValue: number, ref: IEvidenceRef, changed?: unknown[]): void {
		if (previousValue === currentValue) return;
		const change: IQueueChange = { previousValue, currentValue, ref };
		if (changed?.length && changed.every(item => record(item).kind === "steering")) change.delivery = "steering";
		this.queue.push(change);
	}

	/**
	 * 原位替换完整值，只为同槽位且标识不变的卡片和提问保留旧证据
	 * @param node 父对象
	 * @param key 目标键
	 * @param value 新值
	 * @param ref 新值来源
	 * @param before 旧值来源
	 */
	private set(node: TRecordData, key: TKey, value: any, ref: IEvidenceRef, before: IEvidenceRef): void {
		const old = node[key];
		const card = value?.kind === "toolInvocationSerialized" && value.toolCallId && old?.toolCallId === value.toolCallId && old.toolId === value.toolId;

		// 回答后工作台会重写整组问题，只有同一执行者的非空交互标识能用于追溯
		const question = value?.kind === "questionCarousel" && old?.kind === value.kind
			&& typeof value.resolveId === "string" && value.resolveId && value.resolveId === old.resolveId
			&& old.subAgentInvocationId === value.subAgentInvocationId;
		if (card || question) {
			const previous = this.history.get(old) ?? [];
			previous.push({ ...before, ...localized("label", question ? "previousQuestion" : "supersededCard") });
			this.history.set(value, previous);
		}
		const fields = this.locations.get(node) ?? new Map<TKey, IEvidenceRef>();
		fields.set(key, ref);
		this.locations.set(node, fields);
		node[key] = value;
	}

	/**
	 * 定位最终值对应的原操作，正文仅附加当前字段的可展示投影
	 * @param keys 最终快照内的访问路径，如 `["requests", 0, "message"]`
	 * @param projection 限定字段后的安全正文，省略时仅记录位置
	 * @returns 最终赋值位置，以及字段更新与被替换卡片或提问的证据
	 */
	public evidence(keys: TKey[], projection?: unknown): IEvidenceRef[] {
		// 标记局部替换，仍可按原始行和指针查看其余字段
		const raw = JSON.stringify(argumentsOf(projection));
		const body = { ...(raw !== undefined && { raw }), ...(raw?.includes("〔内容已遮盖〕") && { masked: true }), projected: true };

		// 逐层进入最终对象，遇到单独写入的字段时切换到该操作的来源
		let node: any = this.state;
		let ref = this.base;
		for (const key of keys) {
			// 消息等可选字段可能未写入，物理证据只能停留在已存在的父对象
			if (node == null || !Object.hasOwn(node, key)) {
				const { pointer: _pointer, ...base } = ref;
				const logicalPointer = keys.reduce<IEvidenceRef>(child, base).pointer;
				return [{ ...ref, ...(logicalPointer !== undefined && { logicalPointer }), ...body }];
			}
			ref = this.locations.get(node)?.get(key) ?? child(ref, key);
			node = node?.[key];
		}
		const result: IEvidenceRef[] = [{ ...ref, ...body }];
		if (node && typeof node === "object") {
			for (const value of this.locations.get(node)?.values() ?? []) result.push(value);
			result.push(...this.history.get(node) ?? []);
		}
		return result;
	}
}
