import { ContractError, type IEntityV2, type IOperation, type TFact, type TResolution } from "@agent-insights/sdk";
import type { IProjection } from "./projection.js";
import { descendants, factTime, inScope, inWindow, subtreeMembers, type IStatsOptions } from "./statistics.js";
import { searchTerms, type ISearchTerm } from "./search.js";

/** 可由检查器精确选择的原始事实，所有 ID 仅在当前快照内有效 */
export interface IEndpoint {
	/** 阅读单元 ID */
	operation: string;

	/** 原始载体 ID */
	entity: string;

	/** 原始事实 ID，内联的多个事实可各自选择 */
	fact: string;

	/** 规范身份，用于从重复证据回到同一对象 */
	canonical: string;

	/** 事实承担的角色 */
	role: TFact["role"];

	/** 引用的实体证据下标，零基 */
	evidence: number[];

	/** 所属实体的来源顺序 */
	sequence: number;

	/** 本端点的结果，未知时不借用相邻事实的状态 */
	outcome?: TResolution;

	/** 本次请求的响应耗时，毫秒 */
	durationMs?: number;

	/** 尝试的真实执行耗时，毫秒 */
	executionMs?: number;

	/** 已校验的来源耗时，毫秒 */
	reportedMs: number[];

	/** 已核验上报的原始字段、单位和数值，顺序与 reportedMs 一致 */
	reported: NonNullable<TFact["reported"]>;

	/** 是否仅作为跨时间窗的上下文 */
	context: boolean;

	/** 命中的字段、原始数值或已遮盖的短片段 */
	matches: {
		/** 查询字段 */
		field: string;

		/** 具体命中的值或片段 */
		value: string | number;

		/** 文件目标的证据分类或上报耗时的原字段名 */
		basis?: string;
	}[];
}

/** 返回单位决定分页和时间窗归属 */
export interface IOperationQuery extends IStatsOptions {
	/** 使用稳定代码的字段查询 */
	q?: string;

	/** 分页单位，默认按操作 */
	unit?: "operation" | "execution" | "entity";

	/** 第一项下标，从 0 起 */
	offset?: number;

	/** 页大小，最多 2000 */
	limit?: number;

	/** 原始时长排序，未指定时按来源顺序 */
	sort?: "duration" | "executionDuration" | "reportedDuration";

	/** 多份上报时只按指定来源的毫秒值排序 */
	reportedSource?: string;

	/** 指定原生单位，防止同名字段在不同记录中改变计量单位 */
	reportedUnit?: string;

	/** 是否降序，未知总是排最后 */
	descending?: boolean;
}

/** 直接证据和命中范围组成的一个分页项 */
export interface IOperationHit {
	/** 当前返回单位的稳定标识 */
	id: string;

	/** 包含当前命中的操作 ID，内联实体可能有多个 */
	operations: string[];

	/** 范围内首个原始载体的稳定排序序号 */
	sequence: number;

	/** 仅列出实际命中的端点，未筛选时返回该单位全部端点 */
	endpoints: IEndpoint[];

	/** 已知的排序数值，单位为毫秒 */
	sortMs?: number;
}

/**
 * 提取原始端点，不能用某一回执克隆请求或尝试
 * @param projection 已发布的完整投影
 * @param operation 主操作
 * @param options 当前归属和窗口
 */
export function endpoints(projection: IProjection, operation: IOperation, options: IStatsOptions = {}): IEndpoint[] {
	const rows: IEndpoint[] = [];
	const attempts = new Map(operation.attempts.map(row => [row.fact, row]));
	for (const canonical of Object.values(operation.members).flat()) {
		const response = projection.requests.get(canonical);
		const execution = attempts.get(canonical);
		const context = !inWindow(factTime(projection, canonical), options);
		for (const fact of projection.graph.facts.get(canonical)!) {
			const entity = projection.entities.get(fact.id)!;
			const outcome = response?.outcome ?? execution?.outcome ?? ("result" in fact ? fact.result?.outcome : undefined);
			rows.push({ operation: operation.id, entity: entity.id, fact: fact.id, canonical, role: fact.role, evidence: fact.evidence,
				sequence: entity.sequence, context, outcome, durationMs: fact.role === "invocation" ? response?.durationMs : undefined,
				executionMs: execution?.executionMs, reported: (fact.reported ?? []).filter(row => row.ms !== undefined),
				reportedMs: (fact.reported ?? []).flatMap(row => row.ms === undefined ? [] : [row.ms]), matches: [] });
		}
	}
	return rows.sort((a, b) => a.sequence - b.sequence || (a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : 0));
}

/**
 * 对未舍入的毫秒值比较，缺值和不合法表达式都不参与命中
 * @param ms 对应时间维度的原始毫秒值
 * @param term 查询表达式，如 `>13s`
 */
function duration(ms: number | undefined, term: string) {
	const match = /^(>=|<=|>|<|=)?(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(term);
	if (ms === undefined || !match) return false;
	const value = Number(match[2]) * (match[3] === "m" ? 60_000 : match[3] === "s" ? 1000 : 1);
	switch (match[1]) {
		case ">": return ms > value;
		case "<": return ms < value;
		case ">=": return ms >= value;
		case "<=": return ms <= value;
		default: return ms === value;
	}
}

/**
 * 从当前事实自身的字段中取匹配值，避免读取同一实体所带的其他事实
 * @param row 本次检查的原始端点
 * @param fact 对应的原始事实
 * @param entity 证据所在的实体
 * @param term 当前单项查询
 * @param files 实际资源 ID 到路径的映射
 */
function match(row: IEndpoint, fact: TFact, entity: IEntityV2, term: ISearchTerm, files: Map<string, string>) {
	const { field, value } = term;
	const action = fact.action;
	const result = "result" in fact ? fact.result : undefined;
	const paths = (action?.targets ?? []).flatMap(item => [item.value, item.artifact && files.get(item.artifact)]);
	const steps = action?.command?.analysis?.steps ?? [];
	const intents = steps.flatMap(step => [step.kind, step.operation]);
	const patterns = [action?.pattern, action?.glob, ...steps.flatMap(step => [step.pattern, step.glob])];
	if (fact.role === "effect") {
		paths.push(files.get(fact.artifact) ?? fact.artifact);
		if (fact.previousArtifact) paths.push(files.get(fact.previousArtifact) ?? fact.previousArtifact);
	}
	if (term.line !== undefined) {
		for (const index of fact.evidence) {
			const ref = entity.evidence[index]!;
			if (ref.line === term.line && (term.block === undefined || term.block === ref.block) && ref.path.toLowerCase().includes(value)) return ref.path;
		}
		return;
	}
	const exact = (item?: string) => item?.toLowerCase() === value ? item : undefined;
	let candidates: (string | undefined)[];
	switch (field) {
		case "duration": return duration(row.durationMs, value) ? row.durationMs : undefined;
		case "executionduration": return duration(row.executionMs, value) ? row.executionMs : undefined;
		case "reportedduration": return row.reportedMs.find(ms => duration(ms, value));
		case "requeststatus": return fact.role === "invocation" ? exact(row.outcome) : undefined;
		case "executionstatus": return fact.role === "execution" ? exact(row.outcome) : undefined;
		case "status": return exact(row.outcome);
		case "role": return exact(fact.role);
		case "action": return exact(action?.kind) ?? intents.find(value => exact(value));
		case "effect": return fact.role === "effect" ? exact(fact.change) : undefined;
		case "actor": return exact(entity.actor);
		case "agent": candidates = [entity.actor]; break;
		case "type": return exact(entity.kind) ?? exact(entity.type);
		case "file": candidates = paths; break;
		case "intent": candidates = fact.role === "invocation" || fact.role === "proposal" ? [action?.kind, ...intents, ...paths] : []; break;
		case "step": candidates = intents; break;
		case "pattern": candidates = patterns; break;
		case "exitcode": return result?.exitCode === undefined ? undefined : exact(String(result.exitCode));
		case "input": candidates = [action?.input]; break;
		case "command": candidates = [action?.command?.raw]; break;
		case "script": candidates = [action?.script?.raw]; break;
		case "output": candidates = [result?.output]; break;
		case "tool": candidates = [action?.nativeName]; break;
		case undefined: candidates = [action?.nativeName, action?.input, action?.command?.raw, action?.script?.raw, result?.output, ...paths, ...patterns, ...intents]; break;
		default: {
			// 扩展标量与命令、结果等条件联合检索，仍限于同一个已确认的匹配组
			const attribute = entity.attributes?.[field];
			if (typeof attribute !== "string" && typeof attribute !== "number" && typeof attribute !== "boolean") return;
			candidates = [String(attribute)];
		}
	}
	for (const text of candidates) {
		const index = text?.toLowerCase().indexOf(value) ?? -1;
		if (index >= 0) return text!.slice(Math.max(0, index - 45), index + value.length + 65);
	}
}

/**
 * 按直接请求划分联合条件的可达范围，每个候选集合最多含一个执行身份
 * @param operation 已确认的直接成员及相关边
 */
export function groups(operation: IOperation) {
	const groups: string[][] = [];
	const executions = new Map<string, string[]>();
	const effects = new Map<string, string[]>();
	const reports = new Map<string, string[]>();
	const append = (map: Map<string, string[]>, key: string, id: string) => {
		const list = map.get(key) ?? [];
		list.push(id);
		map.set(key, list);
	};
	for (const link of operation.related) {
		if (link.confidence !== "confirmed" || link.from.type !== "fact" || link.to.type !== "fact") continue;
		const from = link.from.id, to = link.to.id;
		if (link.kind === "executes") append(executions, to, from);
		if (link.kind === "produces") append(effects, from, to);
		if (link.kind === "reports") append(reports, from, to);
	}
	for (const request of operation.responses) {
		// 即使条件只涉及回执，也不能把分别报告两次尝试的片段合成一次结果
		const shared = [request.fact, ...effects.get(request.fact) ?? []];
		const bound = new Map<string, string[]>();
		for (const receipt of request.receipts) {
			const targets = reports.get(receipt);
			if (!targets) shared.push(receipt);
			else for (const id of targets) append(bound, id, receipt);
		}
		const attempts = new Set(executions.get(request.fact));
		groups.push(shared);
		for (const id of new Set([...attempts, ...bound.keys()])) {
			const direct = attempts.has(id) ? [id, ...effects.get(id) ?? []] : [];
			groups.push([...shared, ...bound.get(id) ?? [], ...direct]);
		}
	}

	// 独立执行、孤立端点和观察不与相邻条目串联
	const included = new Set(groups.flat());
	for (const id of operation.members.execution ?? []) {
		if (included.has(id)) continue;
		groups.push([id, ...effects.get(id) ?? []]);
		included.add(id);
	}
	for (const id of Object.values(operation.members).flat()) if (!included.has(id)) groups.push([id]);
	return groups;
}

/**
 * 在一个操作内核对所有联合条件，内存查询和分段索引共用同一命中规则
 * @param candidates 仅由已确认关系组成的候选组
 * @param rows 当前范围内的证据端点
 * @param local 端点对应的可检索事实
 * @param entities 端点所属的原始载体
 * @param terms 当前查询的全部条件
 * @param files 文件标识与路径的映射
 * @param executions 平铺尝试时保留各自的命中组
 */
export function matchGroups(candidates: string[][], rows: IEndpoint[], local: Map<string, TFact>,
	entities: Map<string, IEntityV2>, terms: ISearchTerm[], files: Map<string, string>, executions?: Set<string>) {
	const found = new Map<string, Set<number>>();
	for (const row of rows) {
		const fact = local.get(row.fact)!;
		for (const [index, term] of terms.entries()) {
			const value = match(row, fact, entities.get(row.fact)!, term, files);
			if (value === undefined) continue;
			const basis = term.field === "reportedduration" ? row.reported.find(report => report.ms === value)?.source
				: term.field === "file" ? fact.role === "effect" ? "observed" : fact.action?.targets?.find(target =>
					target.value.toLowerCase().includes(term.value) || target.artifact && files.get(target.artifact)?.toLowerCase().includes(term.value))?.basis
				: undefined;
			row.matches.push({ field: term.field ?? "text", value, basis });
			const hits = found.get(row.canonical) ?? new Set<number>();
			hits.add(index);
			found.set(row.canonical, hits);
		}
	}
	const matched = new Set<string>();
	const attempts = new Map<string, Set<string>>();
	for (const group of candidates) {
		const hits = new Set(group.flatMap(id => [...found.get(id) ?? []]));
		if (hits.size !== terms.length) continue;
		for (const id of group) {
			matched.add(id);
			if (executions?.has(id)) attempts.set(id, new Set(group));
		}
	}
	return { matched, attempts };
}

/**
 * 在已确定的范围内筛选并按操作、执行或逐条实体分页，统计不受翻页影响
 * @param projection 同一份不可变规范图
 * @param options 作用域、时间窗、字段、排序和分页单位
 */
export function operationPage(projection: IProjection, options: IOperationQuery = {}) {
	const { unit = "operation", offset = 0, limit = 500, q = "" } = options;
	if (q.length > 1024 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000 || !Number.isSafeInteger(offset) || offset < 0) {
		throw new ContractError("query.range");
	}
	const terms = searchTerms(q);
	if (terms.length > 32) throw new ContractError("query.terms");
	const items = new Map<string, IOperationHit>();
	const files = new Map(projection.trace.artifacts.map(file => [file.id, file.path]));
	const local = new Map(projection.trace.entities.flatMap(row => (row.facts ?? []).map(fact => [fact.id, fact] as const)));
	const allowed = options.subtree === undefined ? undefined : descendants(projection.operations, options.subtree);
	const sortRows = new Map<string, IEndpoint[]>();
	const byId = new Map(projection.operations.map(operation => [operation.id, operation]));
	const eligible = (entity: IEntityV2) => inScope(entity, options) && (!options.sources || options.sources.includes(projection.sources.get(entity.id) ?? ""));
	const carriers = new Set<string>();
	if (unit === "entity") {
		// 原始时序按载体时间入窗，无条件时还包括纯发言和辅助记录
		const tree = allowed && subtreeMembers(projection, allowed);
		for (const row of projection.trace.entities) {
			const at = row.start === undefined ? undefined : { clock: row.clock ?? "unix", ms: row.start };
			if (!eligible(row) || tree && !tree.entities.has(row.id) || !inWindow(at, options)) continue;
			carriers.add(row.id);
			if (!terms.length) items.set(row.id, { id: row.id, sequence: row.sequence, operations: [], endpoints: [] });
		}
	}
	for (const operation of projection.operations) {
		if (allowed && !allowed.has(operation.id)) continue;
		if (unit === "operation" && !inWindow(factTime(projection, operation.anchor), options)) continue;
		const rows = endpoints(projection, operation, options).filter(row => eligible(projection.entities.get(row.fact)!));
		if (!rows.length || unit === "operation" && !rows.some(row => row.canonical === operation.anchor)) continue;
		const { matched, attempts } = matchGroups(groups(operation), rows, local, projection.entities, terms, files,
			unit === "execution" ? new Set(operation.members.execution) : undefined);
		if (unit === "execution") {
			for (const [id, group] of attempts) {
				const execution = rows.filter(row => row.canonical === id && !row.context);
				if (!execution.length) continue;
				const endpoints = terms.length ? rows.filter(row => group.has(row.canonical) && row.matches.length) : execution;
				items.set(id, { id, operations: [operation.id], sequence: execution[0]!.sequence, endpoints });
				if (options.sort) sortRows.set(id, execution);
			}
			continue;
		}
		for (const row of rows) {
			if (!matched.has(row.canonical) || terms.length && !row.matches.length) continue;
			if (unit === "entity" && !carriers.has(row.entity)) continue;
			const id = unit === "entity" ? row.entity : operation.id;
			const sequence = unit === "entity" ? row.sequence : projection.entities.get(operation.anchor)!.sequence;
			const item: IOperationHit = items.get(id) ?? { id, operations: [], endpoints: [], sequence };
			if (!item.operations.includes(operation.id)) item.operations.push(operation.id);
			item.endpoints.push(row);
			items.set(id, item);
			if (options.sort && unit === "operation") sortRows.set(id, rows);
		}
	}

	const sorted = [...items.values()];
	if (options.sort) {
		// 上报耗时按整个结果集核验口径，不能逐行选一个碰巧唯一的来源后混排
		const origins = new Set<string>();
		for (const item of sorted) {
			const values = new Set<number>();
			const attempts = new Set<string>();
			for (const row of sortRows.get(item.id) ?? item.endpoints) {
				if (options.sort === "reportedDuration") {
					for (const time of row.reported) {
						if (options.reportedSource && time.source !== options.reportedSource) continue;
						if (options.reportedUnit && time.unit !== options.reportedUnit) continue;
						origins.add(JSON.stringify([time.source, time.unit]));
						if (origins.size > 1) throw new ContractError("query.reportedOrigin");
						values.add(time.ms!);
					}
				} else {
					if (unit === "operation" && options.sort === "duration" && row.canonical !== byId.get(item.id)!.anchor) continue;
					if (options.sort === "executionDuration" && row.executionMs !== undefined) attempts.add(row.canonical);
					const value = options.sort === "duration" ? row.durationMs : row.executionMs;
					if (value !== undefined) values.add(value);
				}
			}
			if (values.size === 1 && attempts.size <= 1) item.sortMs = values.values().next().value;
		}
		sorted.sort((a, b) => a.sortMs === undefined ? Number(b.sortMs !== undefined)
			: b.sortMs === undefined ? -1 : (a.sortMs - b.sortMs) * (options.descending ? -1 : 1));
	} else if (unit !== "operation") {
		sorted.sort((a, b) => a.sequence - b.sequence);
	}
	return { total: sorted.length, unit, items: sorted.slice(offset, offset + limit) };
}
