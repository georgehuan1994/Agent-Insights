import { ContractError, type IEntityV2, type IOperation, type IRequestResolution,
	type ITime, type TFact, type TRef, type TResolution } from "@agent-insights/sdk";
import type { TStagedTrace } from "./staging.js";
import { resolveIdentity, type IIdentityGraph } from "./identity-v3.js";

export type { IRequestResolution } from "@agent-insights/sdk";

/** 一个不可变入口或一次显式联合查询的完整身份与操作，所有过滤共享同一份关联 */
export interface IProjection {
	/** 逐条保留的原始声明 */
	trace: TStagedTrace;

	/** 收齐引用并处理冲突后的规范图 */
	graph: IIdentityGraph;

	/** 按锚点来源顺序排列的操作 */
	operations: IOperation[];

	/** 每个原始事实 ID 到唯一主操作 ID 的映射 */
	owners: Map<string, string>;

	/** 每个原始事实 ID 对应的证据实体 */
	entities: Map<string, IEntityV2>;

	/** 规范请求或提议 ID 对应的独立响应 */
	requests: Map<string, IRequestResolution>;

	/** 联合查询中的实体 ID 到来源实例标识，单入口可为空 */
	sources: Map<string, string>;
}

/**
 * 仅当同一主体所有已知时间相容时保留原始时点
 * @param points 各份证据对同一时点的声明
 */
export function uniqueTime(points: (ITime | undefined)[]) {
	const first = points.find(point => point !== undefined);
	return first && points.every(point => !point || point.ms === first.ms && point.clock === first.clock) ? first : undefined;
}

/**
 * 计算同一时钟的正向跨度，保留零和小数毫秒
 * @param start 已确认的起点
 * @param end 已确认的终点
 */
function elapsed(start?: ITime, end?: ITime) {
	if (!start || !end || start.clock !== end.clock || end.ms < start.ms) return;
	const duration = end.ms - start.ms;
	if (Number.isFinite(duration)) return duration;
}

/**
 * 按同一主体的不同终态判断冲突，未知值不否决明确证据
 * @param outcomes 已由插件明确判定的结果
 */
export function resolveOutcome(outcomes: (TResolution | undefined)[]): TResolution {
	const known = new Set(outcomes.filter(outcome => outcome && outcome !== "unknown"));
	return known.size > 1 ? "conflict" : known.values().next().value ?? "unknown";
}

/**
 * 聚合同一次执行的开始和结束，回执与宿主观察不提供执行结果
 * @param id 规范尝试 ID
 * @param facts 证明同一尝试的各阶段
 */
function attempt(id: string, facts: TFact[]): IOperation["attempts"][number] {
	const rows = facts.filter(row => row.role === "execution");
	const start = uniqueTime(rows.map(row => row.start));
	const end = uniqueTime(rows.map(row => row.end));
	const outcome = resolveOutcome(rows.map(row => row.lifecycle === "ended" ? row.result?.outcome : undefined));
	return { fact: id, start, end, executionMs: elapsed(start, end), outcome };
}

/**
 * 核对请求主通道的终回执，权限响应和模型响应均不得替代工具结果
 * @param id 规范请求或提议 ID
 * @param graph 已收齐同角色成员的规范图
 * @param receipts 通过确认的直接响应关系找到的规范回执
 */
function response(id: string, graph: IIdentityGraph, receipts: string[]): IRequestResolution {
	const members = graph.facts.get(id)!;
	const owner = members[0]!;
	const channel = owner.role === "invocation" ? owner.response.channel : "model";
	// 终回执是交付身份的属性，副本可分别提供终态标记、结果和时点
	const terminals = receipts.map(receipt => graph.facts.get(receipt)!.filter(row => row.role === "receipt" && row.channel === channel))
		.filter(rows => rows.some(row => row.role === "receipt" && row.finalForRequest === true));
	const terminal = terminals.length === 1 ? terminals[0] : undefined;
	const outcomes: (TResolution | undefined)[] = members.map(row => row.role === "invocation" ? row.decision : undefined);
	for (const rows of terminals) for (const row of rows) if (row.role === "receipt") outcomes.push(row.result?.outcome);
	const outcome = resolveOutcome(outcomes);
	const disputed = terminal?.some(row => row.role === "receipt" && row.finalForRequest === false);
	const conflict = outcome === "conflict" || terminals.length > 1 || !!disputed;

	// 只有唯一终回执才有响应跨度，不用观察时点、实体跨度或上报耗时填补
	const durationMs = !disputed && terminal ? elapsed(uniqueTime(members.map(row => row.at)), uniqueTime(terminal.map(row => row.at))) : undefined;
	const terminalReceipt = !disputed && terminal ? graph.canonical.get(terminal[0]!.id) : undefined;
	return { fact: id, receipts, terminalReceipt, durationMs, outcome: conflict ? "conflict" : outcome, conflict };
}

/**
 * 将多个候选保留在集合内，避免对重复边计数或选取第一个争议对象
 * @param map 有向多值映射
 * @param key 当前端点
 * @param value 一项可核验的直接目标
 */
function add(map: Map<string, Set<string>>, key: string, value: string) {
	const items = map.get(key) ?? new Set<string>();
	items.add(value);
	map.set(key, items);
}

/**
 * 构造唯一主归属，明确区分因果、响应与报告关系
 * @param graph 只读取完整图上的确认关系
 */
function membership(graph: IIdentityGraph) {
	const candidates = new Map<string, Set<string>>();
	const replies = new Map<string, Set<string>>();
	for (const edge of graph.relations) {
		if (edge.confidence !== "confirmed" || edge.from.type !== "fact" || edge.to.type !== "fact") continue;
		const from = edge.from.id;
		const to = edge.to.id;
		const source = graph.facts.get(from)![0]!;
		switch (edge.kind) {
			case "respondsTo":
				add(replies, to, from);
				add(candidates, from, to);
				break;
			case "executes": case "observes": case "submittedAs":
				add(candidates, from, to);
				break;
			case "produces":
				add(candidates, to, from);
				break;
			case "continues":
				if (source.role === "invocation" && source.mode === "poll") add(candidates, from, to);
				break;
		}
	}

	// 仅轮询之间的延续无法证明同一运行实例，须能沿唯一链追溯到原提交或执行
	const verified = new Map<string, boolean>();
	for (const [id, facts] of graph.facts) {
		const fact = facts[0]!;
		if (fact.role !== "invocation" || fact.mode !== "poll" || verified.has(id)) continue;
		const path = new Set<string>();
		let cursor = id;
		let valid = false;
		while (!verified.has(cursor)) {
			if (path.has(cursor)) throw new ContractError("operation.cycle");
			const current = graph.facts.get(cursor)![0]!;
			if (current.role !== "invocation" || current.mode !== "poll") {
				valid = current.role === "execution" || current.role === "invocation" && current.mode === "submit";
				break;
			}
			path.add(cursor);
			const next = candidates.get(cursor);
			if (next?.size !== 1) break;
			cursor = next.values().next().value!;
		}
		for (const member of path) verified.set(member, verified.get(cursor) ?? valid);
	}
	for (const [id, valid] of verified) if (!valid && candidates.get(id)?.size === 1) candidates.delete(id);

	// 只沿唯一的直接归属前进，禁止把 reports、重试、容器或视觉候选当成同一操作
	const anchors = new Map<string, string>();
	for (const id of graph.facts.keys()) {
		if (anchors.has(id)) continue;
		const path = new Set<string>();
		let cursor = id;
		while (!anchors.has(cursor)) {
			if (path.has(cursor)) throw new ContractError("operation.cycle");
			path.add(cursor);
			const targets = candidates.get(cursor);
			if (targets?.size !== 1) break;
			cursor = targets.values().next().value!;
		}
		const anchor = anchors.get(cursor) ?? cursor;
		for (const member of path) anchors.set(member, anchor);
	}
	return { anchors, candidates, replies };
}

/**
 * 对规范事实按锚点所属的实体序号排序，同序以稳定 ID 消歧
 * @param entities 原始事实到所属实体的索引
 * @param a 第一个规范事实 ID
 * @param b 第二个规范事实 ID
 */
function order(entities: Map<string, IEntityV2>, a: string, b: string) {
	return entities.get(a)!.sequence - entities.get(b)!.sequence || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * 为操作保留可逆的关系，只有明确归属且父项唯一时才生成父指针
 * @param projection 已完成主归属的操作
 * @param byId 操作 ID 索引
 */
function hierarchy(projection: IProjection, byId: Map<string, IOperation>) {
	const { owners, graph, entities } = projection;
	const byEntity = new Map<string, Set<string>>();
	const byActor = new Map<string, Set<string>>();
	for (const [fact, owner] of owners) {
		const entity = entities.get(fact)!;
		add(byEntity, entity.id, owner);
		if (entity.actor) add(byActor, entity.actor, owner);
	}

	/**
	 * 通过有类型端点定位操作，避免同名文件与实体串联
	 * @param ref 规范图中的局部端点
	 */
	function targets(ref: TRef): Iterable<string> {
		if (ref.type === "fact") return [owners.get(ref.id)!];
		if (ref.type === "entity") return byEntity.get(ref.id) ?? [];
		if (ref.type === "actor") return byActor.get(ref.id) ?? [];
		return [];
	}
	const parents = new Map<string, Set<string>>();
	for (const edge of graph.relations) {
		const from = targets(edge.from);
		const to = targets(edge.to);
		for (const id of new Set([...from, ...to])) byId.get(id)!.related.push(edge);
		if (edge.confidence !== "confirmed" || edge.kind !== "contains" && edge.kind !== "delegates") continue;
		for (const child of to) for (const parent of from) if (child !== parent) add(parents, child, parent);
	}

	for (const [id, options] of parents) {
		const operation = byId.get(id)!;
		if (options.size === 1) operation.parent = options.values().next().value!;
		else operation.diagnostics.push("operation.ambiguousParent");
	}

	// 规范化后的不同事实仍可能归入同一操作，收缩后的父子图需再核验一次
	const completed = new Set<string>();
	for (const node of byId.keys()) {
		const path = new Set<string>();
		let cursor: string | undefined = node;
		while (cursor !== undefined && !completed.has(cursor)) {
			if (path.has(cursor)) throw new ContractError("operation.parentCycle");
			path.add(cursor);
			cursor = byId.get(cursor)!.parent;
		}
		for (const id of path) completed.add(id);
	}
}

/**
 * 在完整入口上构建一次操作与所有端点的双向定位
 * @param trace 收尾校验完成的批次
 * @param sources 跨来源联合时实体到来源实例的映射
 * @param graph 联合查询时复用两端已核验的规范图，单入口按完整批次建图
 */
export function project(trace: TStagedTrace, sources = new Map<string, string>(), graph = resolveIdentity(trace)): IProjection {
	const { anchors, candidates, replies } = membership(graph);
	const entities = new Map<string, IEntityV2>();
	for (const row of trace.entities) for (const fact of row.facts ?? []) entities.set(fact.id, row);
	const owners = new Map<string, string>();
	const requests = new Map<string, IRequestResolution>();
	const byId = new Map<string, IOperation>();
	const compare = (a: string, b: string) => order(entities, a, b);

	// 按主身份建操作，每个成员只入账一次，所有原始端点仍然可反查
	for (const id of [...graph.facts.keys()].sort(compare)) {
		const facts = graph.facts.get(id)!;
		const role = facts[0]!.role;
		const anchor = anchors.get(id)!;
		const key = JSON.stringify(["operation", anchor]);
		let operation = byId.get(key);
		if (!operation) {
			operation = { id: key, anchor, basis: graph.facts.get(anchor)![0]!.role,
				members: {}, attempts: [], responses: [], related: [], diagnostics: [] };
			byId.set(key, operation);
		}
		for (const row of facts) owners.set(row.id, key);
		(operation.members[role] ??= []).push(id);
		if ((candidates.get(id)?.size ?? 0) > 1) operation.diagnostics.push("operation.ambiguousOwner");
		if (role === "execution") {
			const execution = attempt(id, facts);
			operation.attempts.push(execution);
			if (execution.outcome === "conflict") operation.diagnostics.push("operation.executionConflict");
		}
		if (role !== "invocation" && role !== "proposal") continue;
		const request = response(id, graph, [...replies.get(id) ?? []].sort(compare));
		requests.set(id, request);
		operation.responses.push(request);
		if (request.conflict) operation.diagnostics.push("operation.responseConflict");
		if (id === anchor && role === "invocation") {
			operation.requestOutcome = request.outcome;
			operation.terminalReceipt = request.terminalReceipt;
			operation.durationMs = request.durationMs;
		}
	}

	for (const issue of graph.diagnostics) {
		// 发言的实体 ID 与事实 ID 属于不同空间，同名诊断不能落在无关请求上
		if (issue.code === "identity.messageConflict") continue;
		for (const id of issue.ids) {
			const key = owners.get(id);
			if (key) byId.get(key)!.diagnostics.push(issue.code);
		}
	}
	const operations = [...byId.values()].sort((a, b) => compare(a.anchor, b.anchor));
	const projection = { trace, sources, graph, entities, operations, owners, requests };
	hierarchy(projection, byId);
	for (const operation of operations) operation.diagnostics = [...new Set(operation.diagnostics)].sort();
	return projection;
}
