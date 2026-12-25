import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	ICorrelationKey, IEntityV2, IEvidenceRefV2, IKeyReference, ILink, IPluginV2, TFact, TRef,
} from "@agent-insights/sdk";
import { nativeIdentity, resolveIdentity } from "./identity-v3.js";
import { TraceStage } from "./staging.js";

// 所有身份仅来自公开协议，来源和宿主使用不同的原生命名空间
const plugin: IPluginV2 = {
	id: "synthetic", apiVersion: 2, name: "Synthetic", version: "1.0.0",
	provides: ["run", "host"], consumes: ["external"],
	analyze: async function* () {},
};

/**
 * 批次故意先提交关系并依次提交单条对象，确保候选集在收尾后才建立
 * @param entities 合成证据载体
 * @param relations 有本地端点的关系
 * @param references 只有原生键的目标
 */
function stage(entities: IEntityV2[], relations: ILink[] = [], references: IKeyReference[] = []) {
	const input = new TraceStage(plugin, new AbortController().signal);
	input.append({ relations, references });
	for (const entity of entities) input.append({ entities: [entity] });
	return input.finish();
}

/**
 * 创建限定在同一原始流内的原生身份
 * @param value 当前流内的身份值
 */
function key(value: string): ICorrelationKey {
	return { namespace: "run", scope: "thread", value };
}

/**
 * 创建一条可按物理行号核对的证据
 * @param line 合成日志中从 1 起的行号
 */
function location(line: number): IEvidenceRefV2 {
	return { root: "default", path: "run.jsonl", resourceVersion: "version", line };
}

/**
 * 载体和事实有意复用局部 ID，便于验证跨类型隔离
 * @param fact 当前载体包含的唯一事实
 * @param line 稳定的原始位置，重复位置按局部 ID 排序
 */
function row(fact: TFact, line = 1): IEntityV2 {
	return {
		id: fact.id, type: "event", kind: "raw", sequence: line, evidence: [location(line)], facts: [fact],
		scope: { stream: "thread", segment: "original", history: "current" },
	};
}

/**
 * 构造内容、时刻都相同的请求，只有身份或协议可以区分它们
 * @param id 本地标识
 * @param identity 可选的原生请求身份
 */
function request(id: string, identity?: ICorrelationKey): TFact {
	return {
		id, role: "invocation", evidence: [0], mode: "submit", response: { channel: "tool", coverage: "observable" },
		action: { kind: "command.run", command: { raw: "demo" } }, at: { clock: "unix", ms: 10 },
		...(identity && { identity }),
	};
}

/**
 * 创建同一通道上的片段或独立交付
 * @param id 本地回执标识
 * @param part 从零起的片段序号，省略表示完整交付
 */
function receipt(id: string, part?: number): TFact {
	return {
		id, role: "receipt", evidence: [0], channel: "tool", identity: key(id),
		...(part === undefined ? { stage: "completed", finalForRequest: true } : { stage: "partial", part }),
	};
}

/**
 * 创建一次执行的不同阶段，真实起点用于反驳句柄复用
 * @param id 本地记录
 * @param ms 执行原始起点，单位为毫秒
 */
function execution(id: string, ms: number): TFact {
	return {
		id, role: "execution", evidence: [0], unit: "command", lifecycle: "started", identity: key("handle"),
		start: { clock: "session", ms },
	};
}

/**
 * 创建只记录宿主所见进度的观察
 * @param id 一次独立观察的本地 ID
 */
function card(id: string): TFact {
	return { id, role: "observation", evidence: [0], observer: "host", progress: "complete" };
}

/**
 * 创建可核对原始端点的协议声明
 * @param kind 标准关系名
 * @param from 起点 ID
 * @param to 终点 ID
 * @param type 两端共同的引用类型
 */
function link(kind: string, from: string, to: string, type: TRef["type"] = "fact"): ILink {
	return { kind, from: { type, id: from }, to: { type, id: to }, confidence: "confirmed", basis: "protocol" };
}

/**
 * 声明可能先于目标到达的原生引用
 * @param kind 预期关系
 * @param id 来源事实
 * @param value 声明的原生键
 * @param targetRole 身份所属角色
 */
function reference(kind: string, id: string, value: string, targetRole: TFact["role"] = "invocation"): IKeyReference {
	return { kind, from: { type: "fact", id }, targetRole, key: key(value), basis: "native", confidence: "confirmed" };
}

test("M2 G01 · 逆序回执按角色和完整四元组关联，换批次和查询顺序不改结果", () => {
	const rows = [row(request("one", key("a")), 1), row(request("two", key("b")), 2), row(receipt("a"), 3), row(receipt("b"), 4)];
	const references = [reference("respondsTo", "a", "b"), reference("respondsTo", "b", "a")];
	references[0]!.key.version = 1;
	const input = stage(rows, [], references);
	const unchanged = structuredClone(input);
	const result = resolveIdentity(input);
	assert.deepEqual(result.relations.map(edge => [edge.from.id, edge.to.id]), [["a", "two"], ["b", "one"]]);
	assert.deepEqual(result, resolveIdentity(stage(rows.toReversed(), [], references.toReversed())));
	assert.deepEqual(input, unchanged);
	assert.equal(result.canonical.size, 4);
	assert.equal(result.facts.size, 4);

	// 缺省版本等于 1，作用域、角色和版本变化都不能误配，分隔符也不能拼出同一个键
	const original = nativeIdentity("invocation", key("a"));
	assert.equal(original, nativeIdentity("invocation", { ...key("a"), version: 1 }));
	assert.notEqual(original, nativeIdentity("receipt", key("a")));
	assert.notEqual(original, nativeIdentity("invocation", { ...key("a"), version: 2 }));
	assert.notEqual(nativeIdentity("invocation", key("a:b")), nativeIdentity("invocation", { ...key("b"), scope: "thread:a" }));
});

test("M2 G02 · 独立分片与终回执副本分别计数，按规范端点合并关系证据", () => {
	const rows = [row(request("call", key("request"))), row(receipt("part0", 0)), row(receipt("part1", 1)),
		row(receipt("final"), 5), row({ ...receipt("final"), id: "copy" }, 6)];
	const links: ILink[] = [
		{ ...link("respondsTo", "copy", "call"), evidence: [location(6)] },
		{ ...link("respondsTo", "final", "call"), evidence: [location(5)] },
		{ ...link("respondsTo", "final", "call"), confidence: "inferred" },
	];
	const refs = [{ ...reference("respondsTo", "copy", "request"), evidence: [location(5)] }];
	const graph = resolveIdentity(stage(rows, links, refs));
	assert.equal(graph.facts.size, 4);
	assert.deepEqual(graph.facts.get("final")?.map(member => member.id), ["final", "copy"]);
	assert.equal(graph.canonical.get("copy"), "final");
	assert.equal(graph.relations.length, 2);
	const edge = graph.relations.find(item => item.confidence === "confirmed")!;
	assert.equal(edge.basis, "native");
	assert.deepEqual(edge.evidence?.map(item => item.line), [5, 6]);
	assert.deepEqual(graph, resolveIdentity(stage(rows.toReversed(), links.toReversed(), refs)));

	// 即使错误地用同一调用键作多份交付的身份，也不能吃掉已明确编号的分片
	const parts = [receipt("same", 0), { ...receipt("same", 1), id: "other" }].map(fact => row(fact));
	assert.equal(resolveIdentity(stage(parts)).facts.size, 2);
});

test("M2 G07 · 明确的重试、同文提交和多次执行不能按相同内容或时间合并", () => {
	const rows = [row(request("A")), row(request("B")), row(execution("first", 20)), row(execution("second", 20))];
	const graph = resolveIdentity(stage(rows, [link("retries", "second", "first")]));
	assert.equal(graph.facts.size, 4);
	assert.equal(graph.relations[0]?.to.id, "first");
	assert.deepEqual(graph.diagnostics, [{ code: "identity.conflict", ids: ["first", "second"] }]);
	const byKey = resolveIdentity(stage(rows, [], [reference("retries", "second", "handle", "execution")]));
	assert.equal(byKey.facts.size, 4);
	assert.equal(byKey.relations.length, 0);
	assert.equal(byKey.unresolved.length, 1);
});

test("M2 G08–G10 · 原生观察引用可跨来源到达，推断不升级，晚到冲突撤销唯一匹配", () => {
	const cards = ["live", "replay", "restore"].map(id => row(card(id)));
	const refs = cards.map(item => reference("observes", item.id, "handle", "execution"));
	refs[1]!.confidence = "inferred";
	const host = resolveIdentity(stage(cards, [], refs));
	assert.equal(host.relations.length, 0);
	assert.equal(host.unresolved.length, 3);
	assert.ok(host.diagnostics.every(item => item.code === "identity.missingReference"));

	// 同一执行的阶段及矛盾结果仍是一个身份，所有观察保留各自的证据
	const begin = row(execution("begin", 10), 2);
	const ended: TFact = {
		id: "end", role: "execution", evidence: [0], unit: "command", lifecycle: "ended", identity: key("handle"),
		start: { clock: "session", ms: 10 }, result: { outcome: "success" },
	};
	const rows = [...cards, row({ ...ended, id: "conflict", result: { outcome: "failed" } }, 4), row(ended, 3), begin];
	const initial = resolveIdentity(stage(rows, [], refs));
	assert.equal(initial.facts.size, 4);
	assert.deepEqual(initial.facts.get("begin")!.map(item => item.id), ["begin", "end", "conflict"]);
	assert.equal(initial.relations.filter(item => item.confidence === "inferred").length, 1);
	assert.equal(initial.unresolved.length, 0);

	// 复用同一原生句柄的另一实例进入后，阶段仍只计一次，但观察不能任意挑选实例
	const late = row(execution("late", 30), 8);
	const changed = resolveIdentity(stage([...rows, late], [], refs));
	assert.equal(changed.facts.size, 5);
	assert.equal(changed.relations.length, 0);
	assert.equal(changed.unresolved.length, 3);
	assert.deepEqual(changed.diagnostics.find(item => item.ids[0] === "live"),
		{ code: "identity.ambiguousReference", ids: ["live", "begin", "late"] });
	assert.deepEqual(changed, resolveIdentity(stage([late, ...rows.toReversed()], [], refs.toReversed())));
	assert.equal(initial.relations.length, 3);
});

test("M2 G11 · 继承副本保留历史边界，代表优先取有效历史，跨流同键不能借用身份", () => {
	const current = row(request("current", key("prefix")), 30);
	const copy = row(request("copy", key("prefix")), 1);
	copy.scope = { stream: "thread", segment: "fork", history: "inherited", origin: key("prefix") };
	const tail = row(request("tail", key("old")), 2);
	tail.scope.history = "superseded";
	const graph = resolveIdentity(stage([copy, tail, current]));
	assert.equal(graph.canonical.get("copy"), "current");
	assert.deepEqual(graph.facts.get("current")?.map(fact => fact.id), ["current", "copy"]);
	assert.equal(graph.canonical.get("tail"), "tail");
	copy.scope.stream = "other";
	assert.equal(resolveIdentity(stage([copy, current])).facts.size, 2);
	copy.scope.stream = "thread";
	current.scope.origin = key("different");
	assert.equal(resolveIdentity(stage([copy, current])).facts.size, 2);
});

test("M2 G12 · 只按已确认同一发言归并实体，不跨类型合并事实或用同文和实体键推断", () => {
	const rows = ["first", "copy", "other"].map((id, index) => {
		const item = row(request(id), index + 1);
		item.message = { speaker: "assistant", stage: "unknown" };
		item.text = "Done";
		item.keys = [key("shared")];
		return item;
	});
	const edges: ILink[] = [
		link("sameAs", "first", "copy", "entity"),
		{ ...link("sameAs", "copy", "other", "entity"), confidence: "inferred" },
	];
	const graph = resolveIdentity(stage(rows, edges));
	assert.equal(graph.messages.get("copy"), "first");
	assert.equal(graph.messages.get("other"), "other");
	assert.equal(graph.canonical.get("copy"), "copy");
	assert.equal(graph.relations.find(edge => edge.confidence === "inferred")?.from.id, "first");
	rows[1]!.message!.speaker = "user";
	const conflict = resolveIdentity(stage(rows, edges));
	assert.equal(conflict.messages.get("copy"), "copy");
	assert.equal(conflict.diagnostics[0]?.code, "identity.messageConflict");
});

test("M2 同一身份跨命名空间保留各自原生键，未知身份不能桥接互斥对象", () => {
	const rows = [row(request("a", key("left")), 1), row(request("bridge"), 2), row(request("b", key("right")), 3)];
	const claims = [link("sameAs", "a", "bridge"), link("sameAs", "bridge", "b")];
	const conflict = resolveIdentity(stage(rows, claims));
	assert.equal(conflict.facts.size, 3);
	assert.deepEqual(conflict.relations, []);
	assert.deepEqual(conflict.diagnostics, [{ code: "identity.conflict", ids: ["a", "bridge", "b"] }]);
	assert.deepEqual(conflict, resolveIdentity(stage(rows.toReversed(), claims.toReversed())));

	// 另一个协议的别名需要明确的同一身份声明，且任一别名均可作为唯一的原生目标
	const host = { ...key("right"), namespace: "host" };
	const originals = [rows[0]!, rows[1]!, row(request("b", host), 3), row(receipt("reply"), 4)];
	const refs = [
		reference("sameAs", "bridge", "left"),
		{ ...reference("respondsTo", "reply", "right"), key: host },
	];
	const combined = resolveIdentity(stage(originals, [claims[1]!], refs));
	assert.equal(combined.facts.size, 2);
	assert.equal(combined.canonical.get("b"), "a");
	assert.equal(combined.relations.find(edge => edge.kind === "respondsTo")?.to.id, "a");
	assert.deepEqual(combined.unresolved, []);
});

test("M2 不同参数、观察阶段或原始参与者反驳重复键，缺少关键字段的成员不任选一方", () => {
	const original = row(request("left", key("same")));
	const other = row(request("right", key("same")));
	other.facts![0]!.action!.command!.raw = "different";
	const unknown = row(request("missing", key("same")));
	delete unknown.facts![0]!.action;
	assert.equal(resolveIdentity(stage([original, other, unknown])).facts.size, 3);

	// 观察身份只能说明同一次记录，不能把实时状态和恢复记录折叠到被观察的执行上
	const live = row({ ...card("live"), identity: key("same") });
	const replay = row({ ...card("replay"), identity: key("same") });
	live.phase = "live";
	replay.phase = "replay";
	assert.equal(resolveIdentity(stage([live, replay])).facts.size, 2);

	// 使用独立的两个主体，排除归并后才补充参与者的情况
	const trace = new TraceStage(plugin, new AbortController().signal);
	trace.append({ actors: [{ id: "first", name: "First" }, { id: "second", name: "Second" }] });
	trace.append({ entities: [{ ...original, actor: "first" }, { ...original, id: "other", actor: "second", facts: [request("other", key("same"))] }] });
	assert.equal(resolveIdentity(trace.finish()).facts.size, 2);
});

test("M2 直接响应和执行归属在规范后校验唯一性，原生歧义只隔离冲突的关系", () => {
	for (const [kind, source] of [["respondsTo", receipt("source")], ["executes", execution("source", 1)]] as const) {
		const rows = [row(source), row(request("a", key("a"))), row(request("b", key("b")))];
		const edges = [link(kind, "source", "a"), link(kind, "source", "b")];
		assert.throws(() => resolveIdentity(stage(rows, edges)), { code: "stage.ambiguousTarget" });
		const aliases = [rows[0]!, rows[1]!, row(request("b", key("a")))];
		assert.equal(resolveIdentity(stage(aliases, edges)).relations.length, 1);

		// 不同引用各自只有一个候选，合起来仍不能让同一源端拥有两个直接请求
		const refs = [reference(kind, "source", "a"), reference(kind, "source", "b")];
		const ambiguous = resolveIdentity(stage(rows, [], refs));
		assert.deepEqual(ambiguous.diagnostics, [{ code: "identity.ambiguousTarget", ids: ["source", "a", "b"] }]);
		assert.equal(ambiguous.relations.length, 0);
		assert.equal(ambiguous.unresolved.length, 2);
		const bound = resolveIdentity(stage(rows, [edges[0]!], refs));
		assert.deepEqual(bound.relations.map(item => item.to.id), ["a"]);
		assert.deepEqual(bound.unresolved.map(item => item.key.value), ["b"]);
	}
});

test("M2 归并后及解析晚到引用后重新校验归属和控制延续，推断不参与成环", () => {
	const rows = [row(request("a", key("a"))), row(request("copy", key("a"))), row(request("b", key("b")))];
	const edges = [link("contains", "a", "b"), link("delegates", "b", "copy")];
	assert.throws(() => resolveIdentity(stage(rows, edges)), { code: "stage.cycle" });
	edges[1]!.confidence = "inferred";
	assert.equal(resolveIdentity(stage(rows, edges)).relations.length, 2);
	const polls = ["left", "right"].map(id => row({
		id, role: "invocation", mode: "poll", identity: key(id), evidence: [0], response: { channel: "tool", coverage: "observable" },
	}));
	const continuation = [reference("continues", "left", "right"), reference("continues", "right", "left")];
	assert.throws(() => resolveIdentity(stage(polls, [], continuation)), { code: "stage.cycle" });
});
