import { ContractError, type IKeyReference, type ILink, type TFact, type TRef } from "@agent-insights/sdk";
import { linkGraph, nativeIdentity, type IIdentityGraph } from "./identity-v3.js";
import { project, type IProjection } from "./projection.js";
import type { TStagedTrace } from "./staging.js";

/** 按本次联合查询锁定的来源声明核验原生命名空间 */
type TDeclaration = (source: string, namespace: string) => boolean;

/** 一端快照的候选身份及未能在本地确定的引用 */
interface ISide {
	/** 本端的来源实例标识 */
	source: string;

	/** 完整原生身份到本端规范事实的候选集合 */
	keys: Map<string, Set<string>>;

	/** 已经附加来源前缀的本地未决引用 */
	pending: IKeyReference[];
}

/**
 * 为一个来源的局部 ID 增加独立作用域，保留原生身份、历史归属、版本和证据位置
 * @param projection 已发布并经确认的单入口投影
 * @param source 调用方核对过的来源标识
 * @param trace 联合查询保留的所有原始记录
 * @param graph 两端既有身份与本地关系
 * @param sources 联合实体到来源的映射
 */
function append(projection: IProjection, source: string, trace: TStagedTrace, graph: IIdentityGraph, sources: Map<string, string>): ISide {
	const id = (local: string) => JSON.stringify([source, local]);
	const endpoint = (ref: TRef): TRef => ({ type: ref.type, id: id(ref.id) });
	const relation = (edge: ILink) => ({ ...edge, from: endpoint(edge.from), to: endpoint(edge.to) });
	const reference = (ref: IKeyReference) => ({ ...ref, from: endpoint(ref.from) });
	const facts = new Map<string, TFact>();
	const input = projection.trace;

	// 仅变更局部引用，观察者、原生进程代际和工作目录这些来源值不按本地对象重写
	for (const actor of input.actors) trace.actors.push({ ...actor, id: id(actor.id) });
	for (const item of input.artifacts) trace.artifacts.push({ ...item, id: id(item.id) });
	for (const row of input.entities) {
		const entity = { ...row, id: id(row.id) };
		sources.set(entity.id, source);
		if (row.actor !== undefined) entity.actor = id(row.actor);
		if (row.facts) entity.facts = row.facts.map(original => {
			const fact = { ...original, id: id(original.id) };
			if (fact.role === "effect") {
				fact.artifact = id(fact.artifact);
				if (fact.previousArtifact !== undefined) fact.previousArtifact = id(fact.previousArtifact);
			}
			if (fact.action?.targets) {
				const targets = fact.action.targets.map(target => target.artifact === undefined ? target : { ...target, artifact: id(target.artifact) });
				fact.action = { ...fact.action, targets };
			}
			facts.set(original.id, fact);
			return fact;
		});
		trace.entities.push(entity);
	}
	for (const item of input.revisions) trace.revisions.push({ ...item, id: id(item.id), artifact: id(item.artifact), entity: id(item.entity) });
	for (const item of input.measurements) trace.measurements.push({ ...item, id: id(item.id), subject: id(item.subject) });
	for (const issue of input.diagnostics) {
		const copy = { ...issue };
		if (issue.entity !== undefined) copy.entity = id(issue.entity);
		if (issue.candidates) copy.candidates = issue.candidates.map(id);
		trace.diagnostics.push(copy);
	}
	for (const edge of input.relations) trace.relations.push(relation(edge));
	for (const ref of input.references) trace.references.push(reference(ref));

	// 已归并的别名、阶段和冲突边界直接取自原快照，禁止在联合范围按同键再次折叠
	const keys = new Map<string, Set<string>>();
	const original = projection.graph;
	for (const [local, canonical] of original.canonical) graph.canonical.set(id(local), id(canonical));
	for (const [local, canonical] of original.messages) graph.messages.set(id(local), id(canonical));
	for (const [canonical, members] of original.facts) {
		const representative = id(canonical);
		graph.facts.set(representative, members.map(member => facts.get(member.id)!));
		for (const fact of members) {
			if (!fact.identity) continue;
			const key = nativeIdentity(fact.role, fact.identity);
			const candidates = keys.get(key) ?? new Set<string>();
			candidates.add(representative);
			keys.set(key, candidates);
		}
	}
	for (const edge of original.relations) graph.relations.push(relation(edge));
	for (const issue of original.diagnostics) {
		if (issue.code !== "identity.missingReference") graph.diagnostics.push({ code: issue.code, ids: issue.ids.map(id) });
	}
	return { source, keys, pending: original.unresolved.map(reference) };
}

/**
 * 在两端已授权且版本有效的前提下，仅为原先缺少本地候选的引用补充跨来源关系
 * @param a 左侧完整快照
 * @param b 右侧完整快照
 * @param left 左侧来源标识
 * @param right 右侧来源标识
 * @param provides 在目标来源的提供者声明中核对命名空间
 * @param consumes 在引用来源的消费者声明中核对命名空间
 */
export function jointProjection(a: IProjection, b: IProjection, left: string, right: string,
	provides: TDeclaration, consumes: TDeclaration): IProjection {
	if (left === right) throw new ContractError("joint.sameSource");
	const sources = new Map<string, string>();
	const trace: TStagedTrace = {
		actors: [], entities: [], relations: [], references: [], artifacts: [], revisions: [], measurements: [], diagnostics: [],
	};
	const graph: IIdentityGraph = { facts: new Map(), canonical: new Map(), messages: new Map(), relations: [], unresolved: [], diagnostics: [] };
	const first = append(a, left, trace, graph, sources);
	const second = append(b, right, trace, graph, sources);
	const targets = new Map<IKeyReference, string[]>();
	for (const [local, external] of [[first, second], [second, first]] as const) {
		for (const ref of local.pending) {
			const key = nativeIdentity(ref.targetRole, ref.key);
			if (local.keys.has(key)) {
				// 本地歧义和直接关系冲突有原快照诊断，不得借外部的唯一命中解除争议
				graph.unresolved.push(ref);
				continue;
			}
			const namespace = ref.key.namespace;
			const allowed = consumes(local.source, namespace) && provides(external.source, namespace);
			const ids = allowed ? [...external.keys.get(key) ?? []].sort() : [];
			if (ref.kind === "sameAs" && ids.length === 1) {
				// 两个独立快照不修改彼此的身份等价类，保留候选，不能发布未执行的确认归并
				graph.unresolved.push(ref);
				graph.diagnostics.push({ code: "identity.externalSameAs", ids: [ref.from.id, ...ids] });
			} else targets.set(ref, ids);
		}
	}

	// 已核验的本地关系优先，跨来源关系仍需核对唯一响应目标、证据并集和归属环路
	const links = linkGraph({ relations: graph.relations, references: [...targets.keys()] },
		graph.canonical, graph.messages, ref => targets.get(ref)!, graph.diagnostics);
	graph.relations = links.relations;
	for (const ref of links.unresolved) graph.unresolved.push(ref);
	return project(trace, sources, graph);
}
