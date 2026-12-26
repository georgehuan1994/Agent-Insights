import { ContractError, type IEntityV2, type ILink, type IOperation, type IRequestResolution, type IResourceTarget, type IRevisionV2, type IScope,
	type ITime, type TCoverage, type TFact, type TFactOf, type TRef, type TResolution } from "@agent-insights/sdk";
import { measurements, type IMeasurementGroup } from "./measurements.js";
import { uniqueTime, type IProjection } from "./projection.js";

/** 对已经完成身份消歧与关联的快照选择范围，不改变投影 */
export interface IStatsOptions {
	/** 历史范围，默认只取当前有效部分 */
	history?: IScope["history"][];

	/** 已确认的原始参与者 ID，不按观察者或显示名匹配 */
	actors?: string[];

	/** 原始执行流 ID */
	streams?: string[];

	/** 联合快照的来源实例名 */
	sources?: string[];

	/** 指定操作 ID，包含自身与全部已确认后代 */
	subtree?: string;

	/** 单一时钟内的半开区间，单位为毫秒 */
	window?: {
		/** 时间基准及代际 */
		clock: string;

		/** 包含的起点 */
		start: number;

		/** 不包含的终点 */
		end: number;
	};
}

/** 六种证据角色各自去重后的基数 */
type TCounts = Record<TFact["role"], number>;

/** 执行单位，禁止将工具与命令合并计算成功率 */
type TUnit = TFactOf<"execution">["unit"];

/** 去重后各对象可观察程度 */
type TAvailability = "observable" | "partial" | "unavailable" | "conflict";

/** 有明确分母和排除项的比例 */
interface IRate {
	/** 满足条件的身份数 */
	numerator: number;

	/** 有资格参与计算的身份数 */
	denominator: number;

	/** 未舍入的比值，分母为零时无数据 */
	value: number | null;

	/** 参与计算的数据是否完整 */
	coverage: TAvailability;

	/** 未计入分母的各类身份数 */
	excluded: Record<string, number>;
}

/** 一种关系在不同置信度下各自的数量 */
interface IRelationCount {
	/** 已确认的关系数 */
	confirmed: number;

	/** 推断关系数，不参与确定归属或计数抵扣 */
	inferred: number;
}

/** 有效统计范围与全量快照确认的证据，归属与时点分开选择 */
export interface ISelected {
	/** 规范事实 ID */
	id: string;

	/** 所选范围内该身份的原始成员 */
	members: TFact[];

	/** 已确认的操作归属 */
	operation: string;

	/** 已解析的执行状态及起止时点 */
	attempt?: IOperation["attempts"][number];

	/** 已解析的主请求或模型响应 */
	response?: IRequestResolution;

	/** 是否存在无法确认身份唯一性的争议 */
	disputed: boolean;
}

/** 工作台已在完整快照上确认的命中端点和按需下钻入口 */
export interface IStatisticsSelection {
	/** 原始实体筛选结果，省略表示未按搜索条件缩小范围 */
	entities?: ReadonlySet<string>;

	/** 事实查询命中的原始端点，避免将同一实体的其他角色带入统计 */
	facts?: ReadonlySet<string>;

	/** 仅通知实际计入分母的规范身份，供明细和文件定位使用 */
	visit?: (item: ISelected) => void;

	/** 传递已经限定到当前查询窗口的原始载体，独立于事实的时钟 */
	carriers?: (ids: ReadonlySet<string>) => void;
}

/** 绑定到规范事实的原始目标，保留线索类型、请求范围和实际返回范围 */
interface ITarget extends IResourceTarget {
	/** 明确提供该目标的事实 */
	fact: string;

	/** 目标所在操作 */
	operation: string;

	/** 目标所在业务阶段 */
	role: TFact["role"];

	/** 请求或尝试自身的状态 */
	outcome?: TResolution;
}

/** 能够独立检索的三类时间值 */
interface IDuration {
	/** 具有该时间值的规范事实 */
	fact: string;

	/** 所在操作，包含控制请求的归属 */
	operation: string;

	/** 查询字段名 */
	kind: "duration" | "executionDuration" | "reportedDuration";

	/** 经验证的毫秒数，零有效 */
	ms: number;

	/** 上报值的原字段名 */
	source?: string;

	/** 上报值的原生单位 */
	unit?: string;

	/** 上报值换算前的数值 */
	value?: number;
}

/** 当前查询的全部数字共享同一份来源范围与筛选条件 */
export interface IStatistics {
	/** 实际生效的范围和时间窗 */
	filters: IStatsOptions;

	/** 可追溯的六类事实数，仅代表有证据的身份 */
	facts: TCounts;

	/** 各角色的计量单位、可用值与覆盖情况 */
	metrics: ReturnType<typeof metrics>;

	/** 已选范围内没有自身时点的各类事实，不以载体时间补齐 */
	noTime: TCounts;

	/** 已确定的各参与者小计，跨参与者的同一身份不重复加入全局合计 */
	byActor: Record<string, TCounts>;

	/** 原始材料没有明确归属参与者的事实 */
	unassigned: TCounts;

	/** 其余条件不变时，各历史分栏分别可见的事实数 */
	byHistory: Record<IScope["history"], TCounts>;

	/** 原始时序载体数 */
	entities: number;

	/** 按已确认发言身份去重的消息数 */
	messages: number;

	/** 根操作、子操作和仅有部分证据的条目 */
	operations: ReturnType<typeof operationCounts>;

	/** 请求用途分布 */
	modes: Record<TFactOf<"invocation">["mode"], number>;

	/** 不同执行单位的尝试数 */
	units: Record<TUnit, number>;

	/** 观察方式分布 */
	phases: Record<NonNullable<IEntityV2["phase"]>, number>;

	/** 交付通道分布 */
	channels: Record<TFactOf<"receipt">["channel"], number>;

	/** 交付阶段分布 */
	stages: Record<TFactOf<"receipt">["stage"], number>;

	/** 明确结束当前通道请求的交付数 */
	terminalReceipts: number;

	/** 至少有一份确认回执的请求数，按请求时点选取 */
	requestsWithReceipt: number;

	/** 只计已确认且后继身份不同的重试 */
	retries: ReturnType<typeof retries>;

	/** 已解关系及未能定位的引用数量 */
	relations: ReturnType<typeof relationCounts>;

	/** 请求结果的独立分布 */
	requestOutcomes: ReturnType<typeof outcomes>;

	/** 执行结果的独立分布 */
	executionOutcomes: ReturnType<typeof outcomes>;

	/** 各执行单位的结果分布 */
	outcomesByUnit: Record<TUnit, ReturnType<typeof outcomes>>;

	/** 可观测请求主通道的终回执覆盖率 */
	requestCoverage: IRate;

	/** 可观测提议模型通道的终回执覆盖率 */
	modelCoverage: IRate;

	/** 请求成功率 */
	requestSuccess: IRate;

	/** 各种执行单位各自的成功率 */
	executionSuccess: Record<TUnit, IRate>;

	/** 各主体独立的响应、执行和上报耗时，不裁剪 */
	durations: IDuration[];

	/** 按时钟域拆分的工时与忙碌时间 */
	work: ReturnType<typeof work>;

	/** 原始目标、实际影响与文件版本 */
	files: ReturnType<typeof fileCounts>;

	/** 按来源与口径隔离的有效读数 */
	measurements: IMeasurementGroup[];
}

/** 创建互不共享的角色计数器 */
function counts(): TCounts {
	return { proposal: 0, invocation: 0, execution: 0, observation: 0, receipt: 0, effect: 0 };
}

/**
 * 为有证据的计数补充覆盖说明，不把执行证据缺失显示为实际运行零次
 * @param facts 当前选择内可直接计数的事实
 * @param disputed 其中存在身份争议的数量
 * @param filters 该组指标共享的历史、来源和筛选条件
 */
function metrics(facts: TCounts, disputed: TCounts, filters: IStatsOptions) {
	return (Object.keys(facts) as TFact["role"][]).map(unit => {
		const coverage: TAvailability = disputed[unit] ? "conflict" : !facts[unit] ? "unavailable"
			: filters.history?.includes("unknown") ? "partial" : "observable";
		return { unit, scope: filters.history, filters, value: coverage === "unavailable" ? null : facts[unit], coverage, disputed: disputed[unit] };
	});
}

/**
 * 将分子、分母和排除项转为可直接展示的比例
 * @param numerator 命中的唯一身份数
 * @param denominator 满足统计口径的身份数
 * @param excluded 无资格加入分母的原因及数量
 * @param conflict 是否存在相互矛盾的证据
 */
function rate(numerator: number, denominator: number, excluded: Record<string, number>, conflict: boolean): IRate {
	const coverage = conflict ? "conflict" : !denominator ? "unavailable" : Object.values(excluded).some(Boolean) ? "partial" : "observable";
	return { numerator, denominator, value: denominator ? numerator / denominator : null, coverage, excluded };
}

/**
 * 按声明判定模型或请求的终回执口径，窗口外的确认终回执仍可计入
 * @param item 当前选中的提议或调用身份
 */
export function coverageOf({ members, response, disputed }: ISelected) {
	const coverage = new Set<TCoverage>();
	for (const row of members) {
		const value = row.role === "invocation" ? row.response.coverage : row.role === "proposal" ? row.modelResponse : undefined;
		if (value && value !== "unknown") coverage.add(value);
	}
	if (coverage.size !== 1) return { excluded: "unknown" as const, conflict: coverage.size > 1 };
	if (coverage.has("unavailable")) return { excluded: "unavailable" as const, conflict: false };
	return { covered: !disputed && !!response?.terminalReceipt, conflict: disputed || !!response?.conflict };
}

/**
 * 按声明的可观测能力选择分母，确认的终回执可以在窗口之外
 * @param selected 指定通道主体的全部提议或请求
 */
function responseCoverage(selected: ISelected[]) {
	let numerator = 0;
	let denominator = 0;
	let conflict = false;
	const excluded = { unknown: 0, unavailable: 0 };
	for (const item of selected) {
		const result = coverageOf(item);
		if (result.conflict) conflict = true;
		if (result.excluded) excluded[result.excluded]++;
		else {
			denominator++;
			if (result.covered) numerator++;
		}
	}
	return rate(numerator, denominator, excluded, conflict);
}

/**
 * 核定请求与执行的独立状态，身份争议和运行中单列
 * @param item 已按归属和时点选中的规范身份
 */
export function outcomeOf({ attempt, response, disputed, members }: ISelected) {
	if (disputed) return "unresolved";
	const state = attempt?.outcome ?? response?.outcome ?? "unknown";
	if (state === "unknown" && members.some(f => f.role === "execution" && f.lifecycle === "running")
		&& !members.some(f => f.role === "execution" && f.lifecycle === "ended")) return "running";
	return state;
}

/**
 * 逐个主体分别核定结果，不把未知结果自动解释成正在运行
 * @param selected 请求或执行集合
 */
function outcomes(selected: ISelected[]) {
	const totals = { success: 0, failed: 0, cancelled: 0, denied: 0, unknown: 0, conflict: 0, running: 0, unresolved: 0 };
	for (const item of selected) totals[outcomeOf(item)]++;
	return totals;
}

/**
 * 只在确认成功和失败之间计算同单位成功率
 * @param distribution 同一单位的结果分布
 */
function success(distribution: ReturnType<typeof outcomes>) {
	const { success, failed, ...excluded } = distribution;
	return rate(success, success + failed, excluded, !!(excluded.conflict || excluded.unresolved));
}

/**
 * 循已确认的操作父链选择一个子树，避免把共享观察或候选关联视为父子关系
 * @param operations 全量投影
 * @param root 指定的操作 ID
 */
export function descendants(operations: IOperation[], root: string) {
	const children = new Map<string, string[]>();
	for (const op of operations) {
		if (!op.parent) continue;
		const list = children.get(op.parent) ?? [];
		list.push(op.id);
		children.set(op.parent, list);
	}
	const result = new Set([root]);
	for (const id of result) for (const child of children.get(id) ?? []) result.add(child);
	return result;
}

/**
 * 只按各操作的锚点自身计数，窗口中的回执不会把窗外请求变成新操作
 * @param projection 未过滤的操作投影
 * @param selected 命中的规范事实
 */
function operationCounts(projection: IProjection, selected: Set<string>) {
	const rows = projection.operations.filter(op => selected.has(op.anchor));
	const children = rows.filter(op => op.parent).length;
	const partial = rows.filter(op => op.basis !== "invocation" && op.basis !== "execution").length;
	return { total: rows.length, roots: rows.length - children, children, partial };
}

/**
 * 按可见后继身份计数，不要求前一次尝试也在当前窗口中
 * @param projection 已消歧的全量关系
 * @param selected 命中的规范事实
 */
function retries(projection: IProjection, selected: Set<string>) {
	const ids = new Set<string>();
	const totals = { invocation: 0, execution: 0 };
	for (const link of projection.graph.relations) {
		const id = link.from.id;
		if (link.kind !== "retries" || link.confidence !== "confirmed" || !selected.has(id) || ids.has(id) || id === link.to.id) continue;
		ids.add(id);
		const role = projection.graph.facts.get(id)?.[0]?.role;
		if (role === "invocation" || role === "execution") totals[role]++;
	}
	return totals;
}

/**
 * 只统计两端均命中的已解边，未解引用按发起端另列
 * @param projection 已消歧的关系图
 * @param matches 各类端点的可见性检查
 */
function relationCounts(projection: IProjection, matches: (ref: TRef) => boolean) {
	const kinds = new Map<string, IRelationCount>();
	for (const link of projection.graph.relations) {
		if (!matches(link.from) || !matches(link.to)) continue;
		const item = kinds.get(link.kind) ?? { confirmed: 0, inferred: 0 };
		item[link.confidence]++;
		kinds.set(link.kind, item);
	}
	return { kinds: Object.fromEntries(kinds), unresolved: projection.graph.unresolved.filter(ref => matches(ref.from)).length };
}

/**
 * 独立保留控制请求的响应耗时、每次执行跨度和各字段提供的有效上报值
 * @param selected 当前可见的规范事实
 */
function durations(selected: ISelected[]) {
	const rows: IDuration[] = [];
	for (const { id: fact, operation, attempt, response, members } of selected) {
		if (response?.durationMs !== undefined && members[0]!.role === "invocation") {
			rows.push({ fact, operation, kind: "duration", ms: response.durationMs });
		}
		if (attempt?.executionMs !== undefined) rows.push({ fact, operation, kind: "executionDuration", ms: attempt.executionMs });
		const seen = new Set<string>();
		for (const member of members) {
			for (const reported of member.reported ?? []) {
				const { source, unit, value, ms } = reported;
				if (ms === undefined) continue;
				const key = JSON.stringify([source, unit, value, ms]);
				if (seen.has(key)) continue;
				seen.add(key);
				rows.push({ fact, operation, kind: "reportedDuration", ms, source, unit, value });
			}
		}
	}
	return rows;
}

/**
 * 按时钟分别裁剪执行跨度，工时允许重叠，忙碌时间只取并集
 * @param scoped 已按历史、参与者及子树筛选但尚未按起点裁剪的尝试
 * @param window 同一时钟内的半开观察窗
 */
function work(scoped: ISelected[], window?: IStatsOptions["window"]) {
	const intervals = new Map<string, [number, number][]>();
	for (const { attempt, disputed } of scoped) {
		const { start, end } = attempt ?? {};
		if (disputed || !start || !end || start.clock !== end.clock || end.ms < start.ms) continue;
		if (window && (start.clock !== window.clock || start.ms >= window.end || end.ms < window.start)) continue;
		const list = intervals.get(start.clock) ?? [];
		list.push([Math.max(start.ms, window?.start ?? start.ms), Math.min(end.ms, window?.end ?? end.ms)]);
		intervals.set(start.clock, list);
	}
	return [...intervals.keys()].sort().map(clock => {
		let workMs = 0;
		let busyMs = 0;
		let end = -Infinity;
		for (const [a, b] of intervals.get(clock)!.sort(([a], [b]) => a - b)) {
			workMs += b - a;
			busyMs += Math.max(0, b - Math.max(end, a));
			end = Math.max(end, b);
		}
		return { clock, workMs, busyMs };
	});
}

/**
 * 核对原始实体的归属，不用规范代表的物理分段替代实际选中的历史
 * @param entity 实际声明事实或发言的实体
 * @param options 已选择的历史、参与者和执行流
 */
export function inScope(entity: IEntityV2, options: IStatsOptions) {
	return (options.history ?? ["current"]).includes(entity.scope.history)
		&& (!options.actors || entity.actor !== undefined && options.actors.includes(entity.actor))
		&& (!options.streams || options.streams.includes(entity.scope.stream));
}

/**
 * 获取规范事实自身的时点，尝试按真实执行起点，观察不为其他角色补时
 * @param projection 完整操作投影
 * @param canonicalId 规范事实 ID
 */
export function factTime(projection: IProjection, canonicalId: string): ITime | undefined {
	const rows = projection.graph.facts.get(canonicalId) ?? [];
	return uniqueTime(rows.map(row => row.role === "execution" ? row.start : row.at));
}

/**
 * 将同钟时点归入半开区间，不指定窗口时保留无时点记录
 * @param at 查询对象本身的时刻
 * @param options 可选的时钟及窗口
 */
export function inWindow(at: ITime | undefined, { window }: IStatsOptions) {
	return !window || !!at && at.clock === window.clock && at.ms >= window.start && at.ms < window.end;
}

/**
 * 分别保留动作目标、确证影响和原始版本，不凭目标或快照推断访问成功
 * @param projection 已确认归属与关系
 * @param selected 选中的规范事实
 * @param revisions 所选范围内以实体为来源的修订
 */
function fileCounts(projection: IProjection, selected: ISelected[], revisions: IRevisionV2[]) {
	const targets: ITarget[] = [];
	const changes = { read: 0, create: 0, modify: 0, delete: 0, move: 0 };
	const artifacts = new Set<string>();
	const effects = selected.flatMap(({ id, members, operation, response, attempt }) => {
		// 同一事实的多份序列化只保留一次相同位置的目标，同一操作的不同事实不可合并
		const seen = new Set<string>();
		for (const member of members) {
			for (const [index, target] of (member.action?.targets ?? []).entries()) {
				const key = JSON.stringify([index, target.kind, target.value, target.base, target.basis, target.artifact,
					target.range?.firstLine, target.range?.lineCount]);
				if (seen.has(key)) continue;
				seen.add(key);
				const outcome = response?.outcome ?? attempt?.outcome;
				targets.push({ ...target, fact: id, operation, role: member.role, ...(outcome && { outcome }) });
			}
		}
		const effect = members[0]!;
		if (effect.role !== "effect") return [];
		const { artifact, change } = effect;
		const previousArtifact = members.find(row => row.role === "effect" && row.previousArtifact);
		const previous = previousArtifact?.role === "effect" && previousArtifact.previousArtifact;
		artifacts.add(artifact);
		if (previous) artifacts.add(previous);
		changes[change]++;
		return [{ fact: id, operation, change, artifact, ...(previous && { previousArtifact: previous }) }];
	});

	// 只按显式物化关系归因，基线与独立状态保持可查，正文留在原始修订中
	const causes = new Map<string, Set<string>>();
	for (const edge of projection.graph.relations) {
		if (edge.kind !== "materializes" || edge.confidence !== "confirmed") continue;
		const ids = causes.get(edge.to.id) ?? new Set<string>();
		ids.add(edge.from.id);
		causes.set(edge.to.id, ids);
	}
	const versions = revisions.map(({ id, entity, artifact, kind, epoch, checkpoint, active }) => {
		const facts = [...causes.get(id) ?? []].sort();
		const operations = [...new Set(facts.map(fact => projection.owners.get(fact)!))];
		return { id, entity, artifact, kind, facts, operations, ...(epoch !== undefined && { epoch }),
			...(checkpoint !== undefined && { checkpoint }), ...(active !== undefined && { active }) };
	});
	const referenced = new Set([...artifacts, ...revisions.map(row => row.artifact)]);
	for (const target of targets) if (target.artifact) referenced.add(target.artifact);
	const paths = Object.fromEntries(projection.trace.artifacts.filter(row => referenced.has(row.id)).map(row => [row.id, row.path]));
	return { targets, effects, changes, resources: artifacts.size, paths, revisions: versions };
}

/**
 * 确定子树内的载体，保留明确派发给子代理的纯发言和有物化依据的独立修订
 * @param projection 带原始端点和已确认父链的完整快照
 * @param operations 指定子树中的全部操作 ID
 */
export function subtreeMembers(projection: IProjection, operations: Set<string>) {
	const entities = new Set<string>();
	const pure = new Map<string, string[]>();
	const outgoing = new Map<string, ILink[]>();
	const revisions = new Set<string>();
	const owned = (id: string) => operations.has(projection.owners.get(id)!);
	for (const row of projection.trace.entities) {
		if (row.facts?.some(fact => owned(fact.id))) entities.add(row.id);
		if (!row.actor || row.facts?.length) continue;
		const list = pure.get(row.actor) ?? [];
		list.push(row.id);
		pure.set(row.actor, list);
	}

	/**
	 * 扩展原始载体范围，明确委派的参与者只补入没有操作归属的记录
	 * @param edge 已确认属于当前子树的出边
	 */
	function follow({ kind, to }: ILink) {
		if (kind === "materializes") revisions.add(to.id);
		if (kind !== "delegates" && kind !== "contains") return;
		if (to.type === "actor") for (const id of pure.get(to.id) ?? []) entities.add(id);
		if (to.type === "entity") entities.add(to.id);
	}

	// 分开收集与遍历，避免跨批次的父级关系迟到时漏掉间接子项
	for (const edge of projection.graph.relations) {
		const { from, confidence } = edge;
		if (confidence !== "confirmed") continue;
		if (from.type === "fact" && owned(from.id)) follow(edge);
		if (from.type !== "entity") continue;
		const list = outgoing.get(from.id) ?? [];
		list.push(edge);
		outgoing.set(from.id, list);
	}
	for (const id of entities) for (const edge of outgoing.get(id) ?? []) follow(edge);
	return { entities, revisions };
}

/**
 * 在完整身份图上按范围选取成员，任何一次查询都不能用过滤结果重新配对
 * @param projection 同一版本的规范事实、关系、请求及操作
 * @param options 归属范围与半开时间窗，默认包括当前全部参与者
 * @param selection 查询命中和下钻回调，不进入序列化的统计口径
 */
export function statistics(projection: IProjection, options: IStatsOptions = {}, selection?: IStatisticsSelection): IStatistics {
	const { graph, trace } = projection;
	const { window } = options;
	if (window && (!window.clock || !Number.isFinite(window.start) || !Number.isFinite(window.end) || window.end < window.start)) {
		throw new ContractError("statistics.window");
	}
	const filters = { ...options, history: options.history ?? ["current" as const] };
	const allHistory: IStatsOptions = { ...filters, history: ["current", "inherited", "superseded", "unknown"] };
	const selectedOperations = options.subtree === undefined ? undefined : descendants(projection.operations, options.subtree);
	const tree = selectedOperations && subtreeMembers(projection, selectedOperations);
	const sourceMatches = (row: IEntityV2) => !options.sources || options.sources.includes(projection.sources.get(row.id) ?? "");
	const scopedEntities = trace.entities.filter(row => sourceMatches(row) && inScope(row, filters));
	const matched = (row: IEntityV2) => !selection?.entities || selection.entities.has(row.id);
	const subjectIds = new Set(scopedEntities.map(row => row.id));
	// 同一历史内的更正可能更换参与者和流，必须先处理更正，再判断有效主体是否可见
	const historyIds = new Set<string>();
	const inherited = new Set<string>();
	for (const row of trace.entities) if (filters.history.includes(row.scope.history)) {
		historyIds.add(row.id);
		if (row.scope.history === "inherited") inherited.add(row.id);
	}
	const timedEntities = new Set(scopedEntities.filter(row => matched(row) && inWindow(row.start === undefined ? undefined :
		{ clock: row.clock ?? "unix", ms: row.start }, filters)).map(row => row.id));
	const revisions = trace.revisions.filter(row => timedEntities.has(row.entity) && (!tree || tree.entities.has(row.entity) || tree.revisions.has(row.id)));
	if (tree) {
		for (const id of subjectIds) if (!tree.entities.has(id)) subjectIds.delete(id);
		for (const id of timedEntities) if (!tree.entities.has(id)) timedEntities.delete(id);
	}
	selection?.carriers?.(timedEntities);
	const messages = new Set([...timedEntities].filter(id => graph.messages.has(id)).map(id => graph.messages.get(id)));
	const attempts = new Map(projection.operations.flatMap(op => op.attempts.map(item => [item.fact, item] as const)));
	const contested = new Set(graph.diagnostics.filter(d => d.code === "identity.conflict").flatMap(d => d.ids));
	const byHistory = { current: counts(), superseded: counts(), inherited: counts(), unknown: counts() };
	const actors = new Map<string, TCounts>();
	const unassigned = counts();
	const facts = counts();
	const noTime = counts();
	const disputed = counts();
	const scoped: ISelected[] = [];
	const selected: ISelected[] = [];
	const ids = new Set<string>();

	// 分栏各自按规范身份统计，联合范围只要一个原始成员入选便计一次
	for (const [id, members] of graph.facts) {
		const operation = projection.owners.get(id)!;
		if (selectedOperations && !selectedOperations.has(operation)) continue;
		const role = members[0]!.role;
		const candidates = selection?.facts ? members.filter(member => selection.facts!.has(member.id)) : members;
		const entities = candidates.map(member => projection.entities.get(member.id)!).filter(matched);
		const eligible = entities.filter(row => sourceMatches(row) && inScope(row, allHistory));
		if (!eligible.length) continue;
		const at = factTime(projection, id);
		const visible = inWindow(at, filters);
		if (visible) for (const history of new Set(eligible.map(row => row.scope.history))) byHistory[history][role]++;
		const included = candidates.filter(row => {
			const entity = projection.entities.get(row.id)!;
			return subjectIds.has(entity.id) && matched(entity);
		});
		if (!included.length) continue;
		const item = {
			id, members: included, operation, attempt: attempts.get(id), response: projection.requests.get(id),
			disputed: members.some(row => contested.has(row.id)),
		};
		scoped.push(item);
		if (!at) noTime[role]++;
		if (!visible) continue;
		selected.push(item);
		selection?.visit?.(item);
		ids.add(id);
		facts[role]++;
		if (item.disputed) disputed[role]++;
		const assigned = new Set(included.flatMap(row => projection.entities.get(row.id)!.actor ?? []));
		if (!assigned.size) unassigned[role]++;
		for (const actor of assigned) {
			const group = actors.get(actor) ?? counts();
			group[role]++;
			actors.set(actor, group);
		}
	}

	// 请求状态与执行状态分开统计，阶段、通道和观察方式均只描述各自的角色
	const modes = { submit: 0, poll: 0, input: 0, cancel: 0 };
	const units = { command: 0, tool: 0, task: 0, other: 0 };
	const phases = { live: 0, replay: 0, restore: 0, unknown: 0 };
	const channels = { tool: 0, control: 0, model: 0 };
	const stages = { accepted: 0, progress: 0, partial: 0, completed: 0, unknown: 0 };
	let terminalReceipts = 0;
	let requestsWithReceipt = 0;
	const invocations: ISelected[] = [];
	const proposals: ISelected[] = [];
	const executions: ISelected[] = [];
	for (const row of selected) {
		const fact = row.members[0]!;
		switch (fact.role) {
			case "proposal": proposals.push(row); break;
			case "invocation":
				modes[fact.mode]++;
				invocations.push(row);
				if (row.response?.receipts.length) requestsWithReceipt++;
				break;
			case "execution":
				units[fact.unit]++;
				executions.push(row);
				break;
			case "observation":
				phases[projection.entities.get(fact.id)!.phase ?? "unknown"]++;
				break;
			case "receipt": {
				const receipts = row.members.filter(item => item.role === "receipt");
				channels[fact.channel]++;
				stages[receipts.find(item => item.stage !== "unknown")?.stage ?? "unknown"]++;
				if (receipts.some(item => item.finalForRequest)) terminalReceipts++;
				break;
			}
		}
	}
	const requestOutcomes = outcomes(invocations);
	const outcomesByUnit = {} as IStatistics["outcomesByUnit"];
	const executionSuccess = {} as IStatistics["executionSuccess"];
	for (const unit of Object.keys(units) as TUnit[]) {
		outcomesByUnit[unit] = outcomes(executions.filter(row => row.members[0]?.role === "execution" && row.members[0].unit === unit));
		executionSuccess[unit] = success(outcomesByUnit[unit]);
	}

	// 显式端点按类型匹配，避免同名实体、事实或修订串入其他统计
	const revisionIds = new Set(revisions.map(row => row.id));
	const artifactIds = new Set(revisions.map(row => row.artifact));
	const files = fileCounts(projection, selected, revisions);
	for (const id of Object.keys(files.paths)) artifactIds.add(id);
	const matches = ({ id, type }: TRef) => {
		switch (type) {
			case "fact": return ids.has(graph.canonical.get(id) ?? id);
			case "entity": return timedEntities.has(id) || messages.has(graph.messages.get(id) ?? id);
			case "actor": return actors.has(id);
			case "artifact": return artifactIds.has(id);
			case "revision": return revisionIds.has(id);
		}
	};
	return {
		filters, facts, metrics: metrics(facts, disputed, filters), noTime, byActor: Object.fromEntries(actors), unassigned, byHistory,
		entities: timedEntities.size, messages: messages.size, operations: operationCounts(projection, ids),
		modes, units, phases, channels, stages, terminalReceipts, requestsWithReceipt,
		retries: retries(projection, ids), relations: relationCounts(projection, matches),
		requestOutcomes, executionOutcomes: outcomes(executions), outcomesByUnit,
		requestCoverage: responseCoverage(invocations), modelCoverage: responseCoverage(proposals),
		requestSuccess: success(requestOutcomes), executionSuccess,
		durations: durations(selected), work: work(scoped, window), files,
		measurements: measurements(trace.measurements.filter(row => historyIds.has(row.subject)), projection.sources, window,
			selection?.entities ? new Set([...subjectIds].filter(id => selection.entities!.has(id))) : subjectIds, inherited),
	};
}
