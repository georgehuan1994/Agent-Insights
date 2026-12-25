import type { IOperationQuery } from "./operation-query.js";
import type { IProjection } from "./projection.js";
import { coverageOf, factTime, outcomeOf, statistics, type ISelected, type IStatistics } from "./statistics.js";

/** 取所选范围内的原始成员导航，历史副本不借用范围外的代表实体 */
export interface IStatReference {
	/** 快照内的实体 ID */
	entity: string;

	/** 所选成员的原始事实 ID */
	fact: string;

	/** 证据下标，从零开始 */
	record: number;

	/** 实体的来源序号 */
	sequence: number;
}

/** 统计成员定位与独立计时 */
interface IMember extends IStatReference {
	/** 仅适用于请求和执行的状态 */
	outcome: ReturnType<typeof outcomeOf>;

	/** 请求响应耗时，单位毫秒 */
	durationMs?: number;

	/** 尝试从开始到结束的真实耗时，单位毫秒 */
	executionMs?: number;
}

/**
 * 下钻使用与统计器相同的身份、状态、资格与通道，不能把一个分母重新解释为文本查询
 * @param item 当前规范事实
 * @param params 统计项、结果分组和分子或分母选择
 * @param projection 保留原始阶段和时钟归属的只读投影
 */
function drill(item: ISelected, params: URLSearchParams, projection: IProjection) {
	const fact = item.members[0]!;
	if (params.get("role") !== fact.role) return false;
	if (params.has("unassigned") && item.members.some(f => projection.entities.get(f.id)?.actor !== undefined)) return false;
	if (params.has("attempt") && (fact.role !== "execution" || fact.unit !== params.get("attempt"))) return false;
	if (params.has("mode") && (fact.role !== "invocation" || fact.mode !== params.get("mode"))) return false;
	if (params.has("channel") && (fact.role !== "receipt" || fact.channel !== params.get("channel"))) return false;
	if (params.has("stage")) {
		const receipts = item.members.filter(f => f.role === "receipt");
		const stage = receipts.find(f => f.stage !== "unknown")?.stage ?? "unknown";
		if (fact.role !== "receipt" || stage !== params.get("stage")) return false;
	}
	if (params.has("phase") && (fact.role !== "observation" ||
		(projection.entities.get(fact.id)?.phase ?? "unknown") !== params.get("phase"))) return false;
	if (params.has("undated") && factTime(projection, item.id)) return false;
	if (params.has("answered") && !item.response?.receipts.length) return false;
	if (params.has("terminal") && !item.members.some(f => f.role === "receipt" && f.finalForRequest)) return false;
	if (params.has("change") && (fact.role !== "effect" || fact.change !== params.get("change"))) return false;
	if (params.has("state") && outcomeOf(item) !== params.get("state")) return false;

	// 观察覆盖与成功率各有资格限制，排除项依然可以逐项定位
	const portion = params.get("portion");
	switch (params.get("rate")) {
		case "coverage": {
			const coverage = coverageOf(item);
			if (coverage.excluded) return portion === coverage.excluded;
			return portion === "denominator" || portion === "numerator" && coverage.covered;
		}
		case "success": {
			const state = outcomeOf(item);
			return portion === "denominator" ? state === "success" || state === "failed" :
				portion === "numerator" ? state === "success" : state === portion;
		}
		default: return true;
	}
}

/**
 * 原始载体跨度与执行工时分开，前者包含嵌套请求和观察卡片，只采用真实两端或同钟响应
 * @param projection 快照的已确认关系与请求结果
 * @param subjects 依据历史、查询和子树选中的载体
 * @param clock 本次查看的时钟
 * @param window 选区边界，缺省不裁剪
 */
function spans(projection: IProjection, subjects: ReadonlySet<string>, clock: string, window: IOperationQuery["window"]) {
	const ranges: [number, number][] = [];
	let first = Infinity, last = -Infinity, sum = 0;
	for (const row of projection.trace.entities) {
		if (!subjects.has(row.id) || (row.clock ?? "unix") !== clock || row.start === undefined) continue;
		let end = row.end;
		if (end === undefined) {
			const requests = row.facts?.filter(f => f.role === "invocation" && f.at?.ms === row.start && f.at?.clock === clock);
			const response = requests?.length === 1 ? projection.requests.get(projection.graph.canonical.get(requests[0]!.id)!) : undefined;
			if (response && !response.conflict && response.durationMs !== undefined) end = row.start + response.durationMs;
		}
		const lo = Math.max(row.start, window?.start ?? -Infinity);
		const hi = Math.min(end ?? row.start, window?.end ?? Infinity);
		if (lo > hi) continue;
		first = Math.min(first, lo);
		last = Math.max(last, hi);
		if (end !== undefined) {
			ranges.push([lo, hi]);
			sum += hi - lo;
		}
	}
	let merged = 0, until = -Infinity;
	for (const [lo, hi] of ranges.sort(([a], [b]) => a - b)) {
		merged += Math.max(0, hi - Math.max(lo, until));
		until = Math.max(until, hi);
	}
	return { clock, span: first < last ? last - first : undefined, known: ranges.length,
		sum: ranges.length ? sum : undefined, merged: ranges.length ? merged : undefined };
}

/**
 * 为文件面板附上来源端点，确认的目标、影响、版本与提示保持独立
 * @param projection 读取请求与文件影响之间已确认的归属
 * @param files 已按统一范围过滤的资源与版本
 * @param origins 规范事实到实际证据的映射
 */
function filePanel(projection: IProjection, files: IStatistics["files"], origins: Map<string, IStatReference>) {
	const reads = new Map<string, string[]>();
	for (const edge of projection.graph.relations) {
		if (edge.kind !== "produces" || edge.confidence !== "confirmed" || !origins.has(edge.from.id)) continue;
		const effect = projection.graph.facts.get(edge.to.id)?.[0];
		if (effect?.role !== "effect" || effect.change !== "read") continue;
		const items = reads.get(edge.from.id) ?? [];
		items.push(edge.to.id);
		reads.set(edge.from.id, items);
	}

	// 请求有唯一确认读取时保留访问范围。没有自身时点的影响可作依据，不能借请求时间计入窗口
	const targets = files.targets.flatMap(item => {
		if (item.role === "effect" || item.kind === "pattern") return [];
		const links = reads.get(item.fact);
		const effect = links?.length === 1 ? projection.graph.facts.get(links[0]!)?.[0] : undefined;
		const target = effect?.action?.targets?.find(t => t.basis === "observed" && t.value === item.value);
		const read = effect?.role === "effect" && target ? {
			artifact: effect.artifact, range: target.range, context: !origins.has(effect.id),
		} : undefined;
		return [{ ...item, read, ref: origins.get(item.fact)! }];
	});
	const observed = new Map(files.targets.filter(item => item.role === "effect" && item.basis === "observed")
		.map(item => [item.fact, item.range]));
	const effects = files.effects.map(item => ({ ...item, ref: origins.get(item.fact)!, range: observed.get(item.fact) }));
	const revisions = files.revisions.map(item => ({ ...item, ref: item.facts.map(id => origins.get(id)).find(ref => ref?.entity === item.entity) }));
	return { part: "files" as const, targets, effects, revisions, paths: files.paths };
}

/**
 * 对同一投影的查询结果取统计、文件或指定统计项的成员页，不把全部事实及正文传入浏览器
 * @param projection 已发布的不可变投影
 * @param options 操作查询和统计共用的归属与区间
 * @param matches 命中的载体，省略时不增加载体约束
 * @param facts 事实条件在载体内命中的原始端点
 * @param params 当前打开的统计项及展示时钟
 */
export function workbenchStats(projection: IProjection, options: IOperationQuery, matches?: ReadonlySet<string>,
	facts?: ReadonlySet<string>, params = new URLSearchParams()) {
	const { history, actors, sources, streams, subtree, window, offset = 0, limit = 50 } = options;
	const part = params.get("part");
	const origins = new Map<string, IStatReference>();
	const page: IMember[] = [];
	let total = 0;
	let subjects: ReadonlySet<string> = new Set();

	// 序号本身没有时间单位，只限定原始载体，不能把真实计时改写成序号
	const sequence = window?.clock === "sequence";
	const entities = sequence ? new Set(projection.trace.entities.filter(row => (!matches || matches.has(row.id))
		&& row.sequence >= window.start && row.sequence < window.end).map(row => row.id)) : matches;
	const filters = { history, actors, sources, streams, subtree, window: sequence ? undefined : window };
	const result = statistics(projection, filters, {
		entities, facts, carriers: ids => { subjects = ids; },
		visit: item => {
			// 小计先在完整查询结果中去重，再选该参与者的证据，保留跨参与者的查询命中
			const participant = part === "facts" ? params.get("participant") : null;
			const member = participant === null ? item.members[0] :
				item.members.find(f => projection.entities.get(f.id)?.actor === participant);
			if (!member) return;
			if (part === "files") {
				if (member.role !== "effect" && !item.members.some(m => m.action?.targets?.length)) return;
			} else {
				if (part !== "facts" || !drill(item, params, projection)) return;
				total++;
				if (total <= offset || page.length >= limit) return;
			}
			const row = projection.entities.get(member.id)!;
			const ref = { entity: row.id, sequence: row.sequence, fact: member.id, record: member.evidence[0] ?? 0 };
			if (part === "files") origins.set(item.id, ref);
			else page.push({ ...ref, outcome: outcomeOf(item), durationMs: item.response?.durationMs, executionMs: item.attempt?.executionMs });
		},
	});
	if (part === "facts") return { part: "facts" as const, total, offset, items: page };
	if (part === "files") return filePanel(projection, result.files, origins);

	// 读数先按来源更正，分页只切分已确认的结果。正文和证据仍然按需读取
	const { files, durations, measurements, ...totals } = result;
	if (part === "readings") {
		const group = measurements[Number(params.get("group"))];
		return { part: "readings" as const, items: group?.readings.slice(offset, offset + limit) ?? [], total: group?.readings.length ?? 0, offset };
	}
	const readings = measurements.map(({ readings, conflicts, segments, ...group }) => ({
		...group, count: readings.length, conflicts: conflicts.length, segments: segments?.length,
	}));
	const times = new Map<string, number>();
	for (const point of durations) times.set(point.kind, (times.get(point.kind) ?? 0) + 1);
	const clock = filters.window?.clock ?? params.get("axis") ?? "unix";
	const activity = spans(projection, subjects, clock, filters.window);
	const scoped = projection.trace.diagnostics.flatMap(item => item.entity && subjects.has(item.entity) ? [item.entity] : []);
	return { ...totals, part: "summary" as const, activity, readings, scoped, times: Object.fromEntries(times),
		files: { changes: files.changes, resources: files.resources, revisions: files.revisions.length,
			targets: files.targets.filter(item => item.role !== "effect" && item.kind !== "pattern").length } };
}

/** 从工作台按需读取的统计、下钻或文件结果 */
export type TWorkbenchStats = ReturnType<typeof workbenchStats>;
