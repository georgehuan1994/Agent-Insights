import type { IMeasurementV2, ITime } from "@agent-insights/sdk";
import type { IStatsOptions } from "./statistics.js";

/** 可从统计结果反查的有效读数，避免将整段原文复制到汇总中 */
type TReading = Pick<IMeasurementV2, "id" | "subject" | "value" | "sourceOrder" | "at">;

/** 一组未发生计数器重置的累计值 */
interface ICounterSegment {
	/** 该段起点的读数 ID */
	first: string;

	/** 该段末尾的读数 ID */
	last: string;

	/** 两点的差，只有一次读数时不能计算 */
	difference?: number;
}

/** 单一来源、范围、计量模式与单位内的结果，绝不跨祖先和子级求和 */
export interface IMeasurementGroup extends Pick<IMeasurementV2, "metric" | "mode" | "scope" | "unit"> {
	/** 来源实例，单来源快照可省略 */
	source?: string;

	/** 已去重并应用明确更正的读数 */
	readings: TReading[];

	/** 无可靠更正顺序或同次更正给出不同值的读数 ID，按争议身份分组 */
	conflicts: string[][];

	/** 是否具备可比较且唯一的来源顺序 */
	ordered: boolean;

	/** 增量总和，冲突项不参与 */
	sum?: number;

	/** 累计或仪表在可靠排序下的末值 */
	last?: number;

	/** 按计数器重置拆分的累计段，绝不跨段求差 */
	segments?: ICounterSegment[];

	/** 仪表读数的最小值 */
	min?: number;

	/** 仪表读数的最大值 */
	max?: number;
}

/**
 * 在同一身份内优先选取来源证明的末次更正，无序副本只能合并完全一致的值
 * @param rows 同一去重键或稳定 ID 的全部读数
 * @returns 值冲突时不选择代表项
 */
function corrected(rows: IMeasurementV2[]): TReading | undefined {
	const ordered = rows.every(row => row.sourceOrder !== undefined);
	const last = ordered ? rows.reduce((end, row) => Math.max(end, row.sourceOrder!), -1) : undefined;
	const candidates = rows.filter(row => !ordered || row.sourceOrder === last);
	const first = candidates[0]!;
	if (candidates.some(row => row.value !== first.value)) return;

	// 重复导入时出现不同时间坐标，不能挑选一个时点把该值归入窗口
	const at = candidates.every(row => row.at?.clock === first.at?.clock && row.at?.ms === first.at?.ms) ? first.at : undefined;
	return {
		id: first.id, subject: first.subject, value: first.value,
		...(at && { at }), ...(last !== undefined && { sourceOrder: last }),
	};
}

/**
 * 只按计量模式允许的口径聚合，估算值保留原读数
 * @param group 同一范围的有效读数和冲突信息
 */
function aggregate(group: IMeasurementGroup) {
	const { readings, mode } = group;
	if (!readings.length) return;
	group.ordered = !group.conflicts.length && readings.every(row => row.sourceOrder !== undefined)
		&& new Set(readings.map(row => row.sourceOrder)).size === readings.length;
	if (group.ordered) readings.sort((a, b) => a.sourceOrder! - b.sourceOrder!);
	if (mode === "delta") {
		group.sum = readings.reduce((sum, row) => sum + row.value, 0);
		return;
	}
	if (mode === "estimate") return;

	// 极值与顺序无关，末值和累计差必须有可靠顺序
	if (mode === "gauge") {
		group.min = readings.reduce((min, row) => Math.min(min, row.value), Infinity);
		group.max = readings.reduce((max, row) => Math.max(max, row.value), -Infinity);
	}
	if (!group.ordered) return;
	group.last = readings.at(-1)!.value;
	if (mode !== "cumulative") return;
	group.segments = [];
	let first = readings[0]!;
	for (const [index, row] of readings.entries()) {
		const next = readings[index + 1];
		if (next && next.value >= row.value) continue;
		group.segments.push({ first: first.id, last: row.id, ...(first !== row && { difference: row.value - first.value }) });
		if (next) first = next;
	}
}

/**
 * 对已选历史和参与者计算有效读数，先校正再按读数自身时点取窗
 * @param rows 保留原始主体的候选读数
 * @param sources 主体实体到来源实例的映射，避免不同来源偶然复用同一个去重键
 * @param window 可选的同钟半开时间区间
 * @param subjects 查询限定的原始主体，在更正之后匹配，避免重新计入已撤销的旧值
 * @param inherited 与当前分支一起查看的继承副本，具有相同计量身份时以原始记录为准
 */
export function measurements(rows: IMeasurementV2[], sources: Map<string, string>, window?: IStatsOptions["window"],
	subjects?: ReadonlySet<string>, inherited?: ReadonlySet<string>) {
	const partitions = new Map<string, Map<string, IMeasurementV2[]>>();
	for (const row of rows) {
		const key = JSON.stringify([sources.get(row.subject), row.metric, row.unit, row.mode, row.scope]);
		const group = partitions.get(key) ?? new Map<string, IMeasurementV2[]>();
		const id = row.deduplicationKey === undefined ? "id:" + row.id : "key:" + row.deduplicationKey;
		const entries = group.get(id) ?? [];
		entries.push(row);
		group.set(id, entries);
		partitions.set(key, group);
	}

	// 无可靠时点的读数在全量视图可查，不以父实体的时间替代
	const included = (at?: ITime) => !window || !!at && at.clock === window.clock && at.ms >= window.start && at.ms < window.end;
	const result: IMeasurementGroup[] = [];
	for (const key of [...partitions.keys()].sort()) {
		const partition = partitions.get(key)!;
		const { metric, mode, scope, unit, subject } = partition.values().next().value![0]!;
		const source = sources.get(subject);
		const group: IMeasurementGroup = { metric, mode, scope, unit, ...(source && { source }), readings: [], conflicts: [], ordered: false };
		for (const id of [...partition.keys()].sort()) {
			// 副本可能在较晚的物理位置出现且没有原始时刻，不能将其作为更正覆盖原值
			const candidates = partition.get(id)!;
			const originals = inherited && candidates.length > 1 ? candidates.filter(row => !inherited.has(row.subject)) : undefined;
			const entries = (originals?.length ? originals : candidates).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
			const reading = corrected(entries);
			if (reading) {
				if ((!subjects || subjects.has(reading.subject)) && included(reading.at)) group.readings.push(reading);
			} else if (entries.some(row => (!subjects || subjects.has(row.subject)) && included(row.at))) group.conflicts.push(entries.map(row => row.id));
		}
		if (!group.readings.length && !group.conflicts.length) continue;
		aggregate(group);
		result.push(group);
	}
	return result;
}
