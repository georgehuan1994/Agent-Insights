import {
	ContractError, type ICorrelationKey, type IEntityV2, type IEvidenceRefV2, type IKeyReference,
	type ILink, type TFact, type TRef,
} from "@agent-insights/sdk";
import { validateRelationCycles, type TStagedTrace } from "./staging.js";

/** 身份或原生引用的局部争议，不包含原生键值和证据原文 */
export interface IIdentityDiagnostic {
	/** 区分身份冲突、原生目标缺失及多候选的稳定规则码 */
	code: string;

	/** 涉及的本地 ID，引用问题首项为来源，后续为规范候选 */
	ids: string[];
}

/** 完整入口上的身份与关系，查询、分页和展示不能修改归并结果 */
export interface IIdentityGraph {
	/** 规范事实 ID 到全部原始成员，首项是代表，成员保留自己的证据下标 */
	facts: Map<string, TFact[]>;

	/** 每条本地事实到代表 ID 的映射，未合并的事实指向自身 */
	canonical: Map<string, string>;

	/** 每条发言实体到代表实体的映射，与同名事实完全独立 */
	messages: Map<string, string>;

	/** 替换为规范端点后的本地关系与已解析原生引用，保留置信度 */
	relations: ILink[];

	/** 原始引用，保留给诊断和绑定快照版本的跨来源查询 */
	unresolved: IKeyReference[];

	/** 不阻止其他独立记录使用的局部诊断 */
	diagnostics: IIdentityDiagnostic[];
}

/** 候选身份对应的原始记录，发言没有附属事实 */
interface IMember {
	/** 本地事实或发言实体标识 */
	id: string;

	/** 原始归属和证据的载体 */
	row: IEntityV2;

	/** 本次归并的事实，发言按实体独立处理 */
	fact?: TFact;
}

/** 确认的重试前驱按本地 ID 或原生键保留，两端不得折叠为同一次行为 */
type TRetries = Map<string, (string | ICorrelationKey)[]>;

/**
 * 保留原生四元组与角色边界，缺省版本与显式版本 1 相同
 * @param role 该身份自身的角色或引用声明的目标角色
 * @param key 未遮盖的原生身份，仅用于本次关联
 */
export function nativeIdentity(role: TFact["role"], key: ICorrelationKey) {
	return JSON.stringify([role, key.namespace, key.version ?? 1, key.scope, key.value]);
}

/**
 * 按码元比较内部键，排序不随用户语言或操作系统改变
 * @param a 左侧内部键
 * @param b 右侧内部键
 */
function compare(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 给候选集合按标识追加成员，保留相同键上的全部声明
 * @param groups 当前分组表
 * @param key 分组键
 * @param value 待追加的成员
 */
function add<T>(groups: Map<string, T[]>, key: string, value: T) {
	const group = groups.get(key);
	if (group) group.push(value);
	else groups.set(key, [value]);
}

const history = { current: 0, inherited: 1, superseded: 2, unknown: 3 };

/**
 * 优先选择有效历史中的代表，再按证据位置和本地 ID 排序，不使用批次顺序或时间
 * @param a 左侧原始成员
 * @param b 右侧原始成员
 */
function byLocation(a: IMember, b: IMember) {
	const x = a.row.evidence[a.fact?.evidence[0] ?? 0];
	const y = b.row.evidence[b.fact?.evidence[0] ?? 0];
	return history[a.row.scope.history] - history[b.row.scope.history]
		|| compare(x?.root ?? "", y?.root ?? "")
		|| compare(x?.path ?? "", y?.path ?? "")
		|| (x?.line ?? 0) - (y?.line ?? 0)
		|| (x?.offset ?? 0) - (y?.offset ?? 0)
		|| (x?.block ?? 0) - (y?.block ?? 0)
		|| compare(x?.pointer ?? "", y?.pointer ?? "")
		|| compare(a.id, b.id);
}

/**
 * 提取能反驳同一身份的已知字段，绝不据此建立缺少原生键或协议确证的身份
 * @param member 当前候选身份的原始成员
 */
function invariants(member: IMember) {
	const { row, fact } = member;
	const fields = new Map<string, string | number>();
	fields.set("stream", row.scope.stream);
	if (row.actor !== undefined) fields.set("actor", row.actor);
	if (row.scope.turn !== undefined) fields.set("turn", row.scope.turn);
	if (row.scope.origin) {
		const { namespace, version = 1, scope, value } = row.scope.origin;
		fields.set("origin:" + namespace, JSON.stringify([version, scope, value]));
	}
	if (!fact) {
		fields.set("speaker", row.message!.speaker);
		if (row.message!.stage !== "unknown") fields.set("stage", row.message!.stage);
		return fields;
	}

	// 不同命名空间可由协议明确声明别名，同一命名空间内不能经无键对象桥接互斥身份
	fields.set("role", fact.role);
	if (fact.identity) fields.set("identity:" + fact.identity.namespace, nativeIdentity(fact.role, fact.identity));
	const action = fact.action;
	if (action) {
		const { command, pattern, glob, script } = action;
		fields.set("action", action.kind);
		if (command) {
			fields.set("command", command.raw);
			if (command.cwd !== undefined) fields.set("cwd", command.cwd);
			if (command.shell !== undefined) fields.set("shell", command.shell);
			if (command.argv) fields.set("argv", JSON.stringify(command.argv));
		}
		if (script) fields.set("script", script.raw);
		if (pattern !== undefined) fields.set("pattern", pattern);
		if (glob !== undefined) fields.set("glob", glob);

		// 只比较实际传入的目标参数，静态提示和后续观测不能反驳请求身份
		const argumentsOnly = action.targets?.filter(target => target.basis === "argument");
		if (argumentsOnly?.length) fields.set("targets", JSON.stringify(argumentsOnly.map(target => [target.kind, target.value])));
	}

	// 进度和终态允许演变或冲突，原始执行起点仅在同钟明确给出时可作为反证
	switch (fact.role) {
		case "invocation":
			fields.set("mode", fact.mode);
			fields.set("channel", fact.response.channel);
			break;
		case "execution":
			fields.set("unit", fact.unit);
			if (fact.start) fields.set("start:" + fact.start.clock, fact.start.ms);
			break;
		case "receipt":
			fields.set("channel", fact.channel);
			if (fact.stage !== "unknown") fields.set("stage", fact.stage);
			if (fact.part !== undefined) fields.set("part", fact.part);
			break;
		case "observation":
			fields.set("observer", fact.observer);
			if (row.phase && row.phase !== "unknown") fields.set("phase", row.phase);
			break;
		case "effect":
			fields.set("change", fact.change);
			fields.set("artifact", fact.artifact);
			if (fact.previousArtifact) fields.set("previousArtifact", fact.previousArtifact);
	}
	return fields;
}

/**
 * 核对整组约束，不能让缺字段的中间成员将两个不同实例连成一项
 * @param members 已有身份依据的候选集合
 * @param representatives 原始 ID 到当前代表的映射
 * @param diagnostics 本次关联的争议说明
 * @param retries 确认独立的重试后继与其前驱
 * @param native 是否为同一原生键上的候选，只有这种情况允许按冲突维度拆分
 */
function reconcile(members: IMember[], representatives: Map<string, string>, diagnostics: IIdentityDiagnostic[],
	retries: TRetries, native: boolean) {
	const profiles = members.map(invariants);
	const seen = new Map<string, string | number>();
	const conflicts = new Set<string>();
	for (const profile of profiles) {
		for (const [name, value] of profile) {
			if (seen.has(name) && seen.get(name) !== value) conflicts.add(name);
			seen.set(name, value);
		}
	}

	// 不可变字段全组一致时才采用代表，终态结果一律留给状态投影核对
	const ids = new Set(members.map(item => item.id));
	const keys = new Set(members.flatMap(({ fact }) => fact?.identity ? [nativeIdentity(fact.role, fact.identity)] : []));
	const distinct = members.some(item => retries.get(item.id)?.some(target => typeof target === "string"
		? ids.has(target) : keys.has(nativeIdentity(item.fact!.role, target))));
	if (!conflicts.size && !distinct) {
		for (const member of members) representatives.set(member.id, members[0]!.id);
		return;
	}
	diagnostics.push({ code: members[0]!.fact ? "identity.conflict" : "identity.messageConflict", ids: [...ids] });
	if (!native || distinct) return;

	// 同键出现另一代实例时保留仍可证实的阶段归并，缺少区分字段者不得按先后顺序分派
	const columns = [...conflicts];
	const groups = new Map<string, string>();
	for (const [index, profile] of profiles.entries()) {
		if (columns.some(name => !profile.has(name))) continue;
		const key = JSON.stringify(columns.map(name => profile.get(name)));
		const id = members[index]!.id;
		if (!groups.has(key)) groups.set(key, id);
		representatives.set(id, groups.get(key)!);
	}
}

/**
 * 收齐已确认的同一身份声明后，逐个连通分量核对不可变字段，拒绝整条矛盾桥接
 * @param members 已按稳定原始位置排序的全部事实或全部发言
 * @param representatives 同原生键初步归并后的代表
 * @param claims 来自直接引用和唯一原生引用的同一身份声明
 * @param retries 已知独立的重试身份
 * @param diagnostics 身份冲突记录
 */
function aliases(members: IMember[], representatives: Map<string, string>, claims: [string, string][],
	retries: TRetries, diagnostics: IIdentityDiagnostic[]) {
	if (!claims.length) return;
	const neighbors = new Map<string, string[]>();
	for (const [from, to] of claims) {
		const a = representatives.get(from)!;
		const b = representatives.get(to)!;
		if (a === b) continue;
		add(neighbors, a, b);
		add(neighbors, b, a);
	}

	// 只遍历显式身份边，普通操作关系和推断关系均不能将两个身份合并
	const components = new Map<string, string>();
	for (const id of neighbors.keys()) {
		if (components.has(id)) continue;
		const queue = [id];
		components.set(id, id);
		for (const current of queue) {
			for (const next of neighbors.get(current)!) {
				if (components.has(next)) continue;
				components.set(next, id);
				queue.push(next);
			}
		}
	}
	const groups = new Map<string, IMember[]>();
	for (const member of members) {
		const root = components.get(representatives.get(member.id)!);
		if (root !== undefined) add(groups, root, member);
	}
	for (const group of groups.values()) reconcile(group, representatives, diagnostics, retries, false);
}

/**
 * 按每个规范事实的全部原生别名建立候选集合，重复阶段不会制造第二个目标
 * @param groups 按原生身份收齐的原始成员
 * @param canonical 当前全部本地事实的规范身份
 */
function indexKeys(groups: Map<string, IMember[]>, canonical: Map<string, string>) {
	const index = new Map<string, string[]>();
	for (const [key, members] of groups) {
		const ids = new Set(members.map(member => canonical.get(member.id)!));
		index.set(key, [...ids].sort(compare));
	}
	return index;
}

/**
 * 区分同一位置上具有不同截取内容或展示名称的证据，忽略定位字段的插入顺序
 * @param ref 某条直接关系或原生引用附带的定位
 */
function evidenceKey(ref: IEvidenceRefV2) {
	return JSON.stringify([ref.root, ref.path, ref.resourceVersion, ref.line, ref.offset, ref.block,
		ref.pointer, ref.logicalPointer, ref.masked, ref.projected, ref.raw, ref.label]);
}

/**
 * 同一规范关系的证据取并集，依据码按稳定顺序选代表，原始依据随暂存记录保留
 * @param edges 已通过直接目标基数校验并替换端点的关系
 */
function deduplicate(edges: ILink[]) {
	const groups = new Map<string, ILink[]>();
	for (const edge of edges) {
		const { kind, from, to, confidence } = edge;
		add(groups, JSON.stringify([kind, from.type, from.id, to.type, to.id, confidence]), edge);
	}
	const result: ILink[] = [];
	for (const key of [...groups.keys()].sort(compare)) {
		const group = groups.get(key)!;
		let representative = group[0]!;
		if (group.length === 1 && (representative.evidence?.length ?? 0) < 2) {
			result.push(representative);
			continue;
		}
		const evidence = new Map<string, IEvidenceRefV2>();
		for (const edge of group) {
			if (compare(edge.basis, representative.basis) < 0) representative = edge;
			for (const item of edge.evidence ?? []) evidence.set(evidenceKey(item), item);
		}
		const { from, to, kind, confidence, basis } = representative;
		const relation: ILink = { from, to, kind, confidence, basis };
		if (evidence.size) relation.evidence = [...evidence.keys()].sort(compare).map(id => evidence.get(id)!);
		result.push(relation);
	}
	return result;
}

/**
 * 筛出只允许一个确认直接目标的关系，推断和间接报告均不参与排他判定
 * @param edge 使用规范端点的关系
 */
function exclusive(edge: ILink) {
	return edge.confidence === "confirmed" && (edge.kind === "executes" || edge.kind === "respondsTo");
}

/**
 * 在全部身份稳定后统一解析原生引用并核对归一后的基数和循环
 * @param trace 通过暂存校验的直接关系和仍需解析的引用
 * @param canonical 事实代表
 * @param messages 发言代表
 * @param candidates 在本入口或显式授权的联合范围内查找规范候选
 * @param diagnostics 争议和缺失目标的记录
 */
export function linkGraph(trace: Pick<TStagedTrace, "relations" | "references">, canonical: Map<string, string>, messages: Map<string, string>,
	candidates: (ref: IKeyReference) => string[], diagnostics: IIdentityDiagnostic[]) {
	const accepted: ILink[] = [];
	const explicit = new Map<string, string>();
	const pending = new Map<string, [IKeyReference, ILink][]>();
	const unresolved: IKeyReference[] = [];

	/**
	 * 仅替换可归并的端点，参与者、文件及修订不复用事实或实体的同名标识
	 * @param ref 原始本地端点
	 */
	function endpoint(ref: TRef): TRef {
		const id = ref.type === "fact" ? canonical.get(ref.id) : ref.type === "entity" ? messages.get(ref.id) : undefined;
		return { type: ref.type, id: id ?? ref.id };
	}

	// 显式的互斥目标不同于原生键复用，确认指向两个独立请求属于来源契约错误
	for (const edge of trace.relations) {
		const from = endpoint(edge.from);
		const to = endpoint(edge.to);
		if (edge.kind === "sameAs" && edge.confidence === "confirmed" && from.id !== to.id) continue;
		if (exclusive(edge)) {
			const prior = explicit.get(from.id);
			if (prior !== undefined && prior !== to.id) throw new ContractError("stage.ambiguousTarget", { collection: "relations" });
			explicit.set(from.id, to.id);
		}
		accepted.push({ ...edge, from, to });
	}

	// 目标角色是查找条件，禁止跨角色共享一枚请求键或把推断提升为确认
	for (const ref of trace.references) {
		const from = endpoint(ref.from);
		const ids = candidates(ref);
		if (ids.length !== 1) {
			unresolved.push(ref);
			diagnostics.push({ code: ids.length ? "identity.ambiguousReference" : "identity.missingReference", ids: [from.id, ...ids] });
			continue;
		}
		const to: TRef = { type: "fact", id: ids[0]! };
		if (ref.confidence === "confirmed" && (ref.kind === "sameAs" && from.id !== to.id || ref.kind === "retries" && from.id === to.id)) {
			unresolved.push(ref);
			diagnostics.push({ code: "identity.conflict", ids: [...new Set([from.id, to.id])] });
			continue;
		}
		const { kind, confidence, basis, evidence } = ref;
		const edge: ILink = { from, to, kind, confidence, basis, ...(evidence ? { evidence } : {}) };
		if (exclusive(edge)) add(pending, from.id, [ref, edge]);
		else accepted.push(edge);
	}

	// 多枚分别唯一的原生键也可能指向不同请求，仅保留有独立本地确证的直接关系
	for (const [id, pairs] of pending) {
		const direct = explicit.get(id);
		const targets = new Set(pairs.map(([, edge]) => edge.to.id));
		if (direct !== undefined) targets.add(direct);
		if (targets.size > 1) diagnostics.push({ code: "identity.ambiguousTarget", ids: [id, ...[...targets].sort(compare)] });
		for (const [ref, edge] of pairs) {
			if (targets.size === 1 || edge.to.id === direct) accepted.push(edge);
			else unresolved.push(ref);
		}
	}

	const relations = deduplicate(accepted);
	validateRelationCycles(relations);
	unresolved.sort((a, b) => compare(a.from.type, b.from.type) || compare(a.from.id, b.from.id)
		|| compare(a.kind, b.kind) || compare(nativeIdentity(a.targetRole, a.key), nativeIdentity(b.targetRole, b.key))
		|| compare(JSON.stringify(a), JSON.stringify(b)));
	return { relations, unresolved };
}

/**
 * 从未经分页或历史筛选的完整暂存追踪解析规范身份，不改写任何原始事实和证据
 * @param trace 由暂存层核对过局部身份、端点角色和证据的完整入口
 */
export function resolveIdentity(trace: TStagedTrace): IIdentityGraph {
	const events: IMember[] = [];
	const speakers: IMember[] = [];
	const diagnostics: IIdentityDiagnostic[] = [];
	for (const row of trace.entities) {
		if (row.message) speakers.push({ id: row.id, row });
		for (const fact of row.facts ?? []) events.push({ id: fact.id, row, fact });
	}
	events.sort(byLocation);
	speakers.sort(byLocation);
	const canonical = new Map(events.map(item => [item.id, item.id]));
	const messages = new Map(speakers.map(item => [item.id, item.id]));

	// 发言不能按同文或实体级关联键合并，原生事实也不能借用别的角色所拥有的键
	const groups = new Map<string, IMember[]>();
	for (const member of events) {
		const fact = member.fact!;
		if (fact.identity) add(groups, nativeIdentity(fact.role, fact.identity), member);
	}
	const retries: TRetries = new Map();
	const factAliases: [string, string][] = [];
	const messageAliases: [string, string][] = [];
	for (const { from, to, kind, confidence } of trace.relations) {
		if (confidence !== "confirmed") continue;
		if (kind === "retries") add(retries, from.id, to.id);
		if (kind === "sameAs") (from.type === "fact" ? factAliases : messageAliases).push([from.id, to.id]);
	}

	// 原生重试引用同样证明两次行为不同，禁止先按复用的键合并再形成自重试
	for (const ref of trace.references) {
		if (ref.confidence === "confirmed" && ref.kind === "retries") add(retries, ref.from.id, ref.key);
	}
	for (const group of groups.values()) {
		if (group.length > 1) reconcile(group, canonical, diagnostics, retries, true);
	}

	// 原生同一性声明也必须指向唯一的规范候选，不能靠这条声明自身消除歧义
	const nativeAliases = trace.references.filter(ref => ref.kind === "sameAs" && ref.confidence === "confirmed");
	if (nativeAliases.length) {
		const initial = indexKeys(groups, canonical);
		for (const ref of nativeAliases) {
			const ids = initial.get(nativeIdentity(ref.targetRole, ref.key));
			if (ids?.length === 1) factAliases.push([ref.from.id, ids[0]!]);
		}
	}
	aliases(events, canonical, factAliases, retries, diagnostics);
	aliases(speakers, messages, messageAliases, new Map(), diagnostics);

	// 从完整原始成员保留所有位置和终态，后续按查询范围选成员，不能重新解释身份
	const facts = new Map<string, TFact[]>();
	for (const member of events) add(facts, canonical.get(member.id)!, member.fact!);
	const index = indexKeys(groups, canonical);
	const edges = linkGraph(trace, canonical, messages, ref => index.get(nativeIdentity(ref.targetRole, ref.key)) ?? [], diagnostics);
	diagnostics.sort((a, b) => compare(a.code, b.code) || compare(JSON.stringify(a.ids), JSON.stringify(b.ids)));
	return { facts, canonical, messages, ...edges, diagnostics };
}
