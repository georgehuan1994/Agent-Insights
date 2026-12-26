import { ContractError, type ICorrelationKey, type IDecodedSessionDescriptor, type IDecodedTraceBatch } from "@agent-insights/sdk";

/** 归并后所有集合始终可枚举 */
export type TTrace = Required<IDecodedTraceBatch>;

/** 建立空的解析区，提交之前不对客户端可见 */
export function emptyTrace(): TTrace {
	return { actors: [], entities: [], artifacts: [], revisions: [], relations: [], measurements: [], diagnostics: [] };
}

/**
 * 合并当前批次，不限制关系在对应对象之前出现
 * @param trace 正在构建的追踪
 * @param batch 当前插件生成的事实
 */
export function merge(trace: TTrace, batch: IDecodedTraceBatch): void {
	for (const [key, values] of Object.entries(batch)) {
		if (!Object.hasOwn(trace, key) || !Array.isArray(values)) throw new Error("数据批次的结构无效");
		for (const value of values) (trace[key as keyof TTrace] as unknown[]).push(value);
	}
}

/**
 * 检查标识在其作用域内的唯一性
 * @param rows 具有本地身份的集合
 * @param label 用于说明冲突的对象类别
 */
function ids(rows: {
	/** 插件内的局部标识 */
	id: string;
}[], label: string): Set<string> {
	const set = new Set<string>();
	for (const row of rows) {
		if (typeof row.id !== "string" || !row.id || set.has(row.id)) throw new Error(label + "标识无效或重复");
		set.add(row.id);
	}
	return set;
}

/**
 * 拒绝缺少作用域或稳定身份的关联键
 * @param keys 目录或对象声明的关联
 */
function validateKeys(keys: ICorrelationKey[] = []) {
	for (const key of keys) {
		if (!/^[a-z][\w.-]*$/i.test(key.namespace) || typeof key.scope !== "string" || !key.value || typeof key.value !== "string"
			|| !Number.isSafeInteger(key.version ?? 1) || (key.version ?? 1) < 1) throw new Error("关联键无效");
	}
}

/**
 * 核对目录变体及首选分支
 * @param rows 同一来源发现的所有入口
 */
export function validateDecodedSessions(rows: IDecodedSessionDescriptor[]): void {
	ids(rows, "会话");
	for (const row of rows) {
		const entries = ids(row.entries, "入口");
		validateKeys(row.keys);
		validateKeys(row.originKeys);
		if (typeof row.title !== "string" || row.preferred && !entries.has(row.preferred)) throw new Error("目录项无效");
	}
}

/**
 * 对完整事实集合进行统一校验，禁止失效关联和证据越界
 * @param trace 已结束扫描的结果
 */
export function validateTrace(trace: TTrace): void {
	const objects = ids(trace.entities, "对象");
	const files = ids(trace.artifacts, "资源");
	const actors = ids(trace.actors, "参与者");
	ids(trace.revisions, "版本");
	for (const row of trace.entities) {
		validateKeys(row.keys);
		if (row.previewMessages && row.previewMessages.filter(item => item.primary).length > 1) throw new ContractError("message.duplicatePrimary");
		if (row.actor !== undefined && !actors.has(row.actor)) throw new Error("活动缺少参与者");
		if (!["event", "observation", "span"].includes(row.type) || !row.kind || typeof row.title !== "string"
			|| !Number.isSafeInteger(row.sequence) || !Array.isArray(row.evidence)) throw new Error("执行对象无效");
		if ([row.start, row.end, row.duration].some(n => n !== undefined && !Number.isFinite(n)) || (row.duration ?? 0) < 0) throw new Error("时间无效");
	}
	for (const set of [trace.entities, trace.relations, trace.revisions, trace.measurements, trace.diagnostics]) {
		for (const row of set) for (const ref of row.evidence ?? []) {
			if (!ref.path || /^(?:[/\\]|[a-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(ref.path)
				|| ref.offset !== undefined && !(Number.isSafeInteger(ref.offset) && ref.offset >= 0)
				|| ref.line !== undefined && !(Number.isSafeInteger(ref.line) && ref.line >= 1)
				|| ref.block !== undefined && !(Number.isInteger(ref.block) && ref.block >= 0)) throw new Error("证据位置无效");
		}
	}
	// 归属边必须构成有向无环图，允许引用和其他非归属关系形成环
	const children = new Map<string, string[]>();
	const degree = new Map<string, number>();
	for (const r of trace.relations) {
		if (![r.from, r.to].every(id => objects.has(id) || files.has(id))) throw new ContractError("contract.relationTarget");
		if (!r.kind || !["confirmed", "inferred"].includes(r.confidence)) throw new Error("关系缺少判定");
		if (r.kind !== "contains" || r.confidence !== "confirmed") continue;
		const group = children.get(r.from) ?? [];
		group.push(r.to);
		children.set(r.from, group);
		if (!degree.has(r.from)) degree.set(r.from, 0);
		degree.set(r.to, (degree.get(r.to) ?? 0) + 1);
	}
	const roots = [...degree.keys()].filter(id => degree.get(id) === 0);
	for (const id of roots) for (const to of children.get(id) ?? []) {
		const remaining = degree.get(to)! - 1;
		degree.set(to, remaining);
		if (!remaining) roots.push(to);
	}
	if (roots.length !== degree.size) throw new Error("确认的归属关系形成循环");
	for (const r of trace.revisions) if (!files.has(r.artifact) || !objects.has(r.entity)) throw new Error("版本缺少文件或活动");
	for (const m of trace.measurements) if (!Number.isFinite(m.value) || !m.metric || !m.unit || !m.scope || !objects.has(m.subject)
		|| !["delta", "cumulative", "gauge", "estimate"].includes(m.mode)) throw new Error("读数无效");
	for (const d of trace.diagnostics) if (d.entity !== undefined && !objects.has(d.entity)) throw new Error("诊断引用了未知活动");
}
