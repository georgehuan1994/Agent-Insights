import type { IPage, IRow, IRowEndpoint } from "./protocol.js";
import type { IEndpoint, IOperationQuery } from "./operation-query.js";

/** 在内存页和宿主索引间共享的最小归属信息，不包括正文、命令或路径 */
export type TReadingRow = Pick<IRow, "id" | "sequence" | "scope" | "actor" | "endpoints" | "clock" | "start" | "outcome" | "kind">;

/** 选择分页单位前作用于完整入口的条件 */
export interface IReadingFilter {
	/** 分页和排序单位 */
	unit: NonNullable<IOperationQuery["unit"]>;

	/** 分支历史范围，缺省只选当前 */
	history?: string;

	/** 仅选指定参与者 */
	actor?: string;

	/** 是否仅返回异常 */
	issues?: boolean;

	/** 窗口时间域，sequence 使用来源序号 */
	clock?: string;

	/** 半开窗口起点 */
	start?: number;

	/** 半开窗口终点 */
	end?: number;

	/** 有查询时按完整快照行号返回实际命中，空数组表示正文命中 */
	matches?: ReadonlyMap<number, readonly IEndpoint[]>;

	/** 结构条件限定的独立执行身份，避免同组的其他尝试借用命中 */
	executions?: ReadonlySet<string>;
}

/** 同一分页单位下的全部载体，按来源顺序引用轻量索引 */
interface IUnit {
	/** 操作、尝试或原始行的唯一身份 */
	id: string;

	/** 原始行在快照中的零基位置 */
	rows: number[];

	/** 窗口与排序使用的锚点位置 */
	anchor: number;

	/** 首个可核实的异常载体 */
	issue?: number;

	/** 异常请求与其回执共享的导航身份 */
	issueKey?: string;
}

/**
 * 按角色自身的时点判窗，只有顺序轴可以使用无时间记录
 * @param row 所属载体
 * @param point 所选的独立尝试或操作锚点
 * @param window 用户选中的时钟及半开区间
 */
export function within(row: TReadingRow, point: IRowEndpoint | undefined, window: Pick<IReadingFilter, "clock" | "start" | "end">) {
	const { clock, start, end } = window;
	if (start === undefined || end === undefined) return true;
	const at = point?.role === "execution" ? point.start : point?.at;
	const value = clock === "sequence" ? row.sequence : point ? at && at.clock === clock ? at.ms : undefined :
		(row.clock ?? "unix") === clock ? row.start : undefined;
	return value !== undefined && value >= start && value < end;
}

/**
 * 计算全入口上的分页边界和分项计数，推断边只进入独立计数
 * @param rows 发布时固定顺序的紧凑行
 * @param filter 原始查询与作用范围，不依赖视图当前折叠状态
 */
export function readingPlan(rows: readonly TReadingRow[], filter: IReadingFilter) {
	const { unit, actor, history = "current", matches } = filter;
	const groups = new Map<string, IUnit>();
	const ids = { proposal: new Set<string>(), invocation: new Set<string>(), execution: new Set<string>(), observation: new Set<string>() };
	const inferred = new Map<string, Set<string>>();
	const issues = new Map<string, number>();
	const positions = new Set<number>();
	const context = new Set<number>();
	const contextFacts = new Set<string>();

	// 全部候选先按完整身份分组，过滤不能把一个已经冲突的键变成唯一匹配
	for (const [n, row] of rows.entries()) {
		if (history !== "all" && (row.scope?.history ?? "current") !== history || actor && actor !== row.actor) continue;
		const points = row.endpoints ?? [];
		const targets = unit === "execution" ? points.filter(item => item.role === "execution") : points.length ? points : [undefined];
		const selected = matches?.get(n);
		for (const point of targets) {
			const id = !point || unit === "entity" ? "r:" + row.id : unit === "execution" ? "e:" + point.canonical : "o:" + point.operation;
			let group = groups.get(id);
			if (!group) {
				group = { id, rows: [], anchor: -1 };
				groups.set(id, group);
			}
			if (group.rows.at(-1) !== n) group.rows.push(n);
			if (group.anchor < 0 && (unit === "entity" ? within(row, undefined, filter) : (!point || point.anchor || unit === "execution") && within(row, point, filter))) group.anchor = n;
			if (point && !within(row, point, filter)) contextFacts.add(point.fact);
			if (point && selected?.length && !selected.some(hit => hit.fact === point.fact)) continue;
			const status = point ? point.outcome : row.outcome;
			if (group.issue === undefined && (status === "denied" || status === "failed" || status === "conflict")) {
				group.issue = n;
				group.issueKey = point ? "f:" + (point.respondsTo ?? point.canonical) : id;
			}
		}
	}

	// 只将真实命中归入目标单位，保留完整锚点与页外异常的位置
	const units: IUnit[] = [];
	for (const group of groups.values()) {
		if (group.anchor < 0) continue;
		if (unit === "execution" && filter.executions) {
			if (!filter.executions.has(group.id.slice(2))) continue;
		} else if (matches) {
			group.rows = group.rows.filter(n => {
				const hit = matches.get(n);
				return hit && (!hit.length || unit === "entity" || hit.some(p => group.id === "o:" + p.operation || group.id === "e:" + p.canonical));
			});
			if (!group.rows.length) continue;
		}
		if (group.issue !== undefined) {
			const key = group.issueKey!;
			if (!issues.has(key)) issues.set(key, group.rows.includes(group.issue) ? group.issue : group.rows[0]!);
		} else if (filter.issues) continue;
		units.push(group);
		for (const n of group.rows) {
			const hit = matches?.get(n);
			const relevant = (rows[n]!.endpoints ?? []).filter(p => unit === "entity" || (unit === "operation" ?
				group.id === "o:" + p.operation : group.id === "e:" + p.canonical));
			const included = hit?.length && unit !== "execution" ? relevant.filter(p => hit.some(item => item.fact === p.fact)) : relevant;
			if (included.length && included.every(p => contextFacts.has(p.fact))) {
				if (!positions.has(n)) context.add(n);
			} else context.delete(n);
			positions.add(n);
			for (const point of included) {
				if (point.role === "receipt" || point.role === "effect" || !within(rows[n]!, point, filter)) continue;
				ids[point.role].add(point.canonical);
				if (point.candidates) inferred.set(point.canonical, new Set(point.candidates));
			}
		}
	}
	units.sort((a, b) => a.anchor - b.anchor);
	let pairs = 0;
	for (const candidates of inferred.values()) for (const key of candidates) if (ids.proposal.has(key)) pairs++;
	const counts = { proposal: ids.proposal.size, invocation: ids.invocation.size, execution: ids.execution.size,
		observation: ids.observation.size, inferredPairs: pairs };
	return { units, positions, context, contextFacts, counts, issues: [...issues.values()].sort((a, b) => a - b) };
}

/**
 * 按规范单位切页，将多阶段执行还原为一个可选尝试
 * @param plan 已确定范围的完整结果
 * @param rows 与位置索引对应的原始行
 * @param offset 目标页起点
 * @param limit 每页单位上限
 * @param entity 反向定位的原始实体
 * @param fact 同一实体有多个操作时要保持的具体事实
 * @param ordinal 仅有持久化链接时的行内事实下标
 */
export function readingSlice(plan: ReturnType<typeof readingPlan>, rows: readonly TReadingRow[], offset: number, limit: number,
	entity?: string, fact?: string, ordinal?: number) {
	const index = entity ? plan.units.findIndex(item => item.rows.some(n => rows[n]!.id === entity && (!fact && ordinal === undefined ||
		item.id.startsWith("r:") || rows[n]!.endpoints?.some(p => (fact ? p.fact === fact : p.ordinal === ordinal) &&
			(item.id === "o:" + p.operation || item.id === "e:" + p.canonical))))) : -1;
	if (index >= 0) offset = Math.floor(index / limit) * limit;
	const page = plan.units.slice(offset, offset + limit);
	const positions = [...new Set(page.flatMap(item => item.rows))].sort((a, b) => a - b);
	const selected = new Set(positions);
	const outside = plan.issues.filter(n => !selected.has(n));
	const before = outside.filter(n => n < (positions[0] ?? 0));
	const after = outside.filter(n => n >= (positions[0] ?? 0));
	const metadata: Omit<IPage, "items"> = {
		offset, total: plan.units.length, counts: plan.counts, issues: plan.issues.length,
		issueTargets: plan.issues.filter(n => selected.has(n)).map(n => rows[n]!.id),
		issueBefore: rows[before.at(-1) ?? after.at(-1) ?? -1]?.id,
		issueAfter: rows[after[0] ?? before[0] ?? -1]?.id,
	};
	return { positions, page, metadata };
}
