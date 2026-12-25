import assert from "node:assert/strict";
import { test } from "node:test";
import type { ICorrelationKey, IKeyReference, ILink, TFact } from "@agent-insights/sdk";
import { jointProjection } from "./joint.js";
import { project } from "./projection.js";
import { statistics } from "./statistics.js";
import type { TStagedTrace } from "./staging.js";

// 授权限于一对声明过任务命名空间的消费方和提供方
const provides = (source: string, namespace: string) => source === "native" && namespace === "task";
const consumes = (source: string, namespace: string) => source === "host" && namespace === "task";
const key: ICorrelationKey = { namespace: "task", scope: "thread", value: "job" };

/**
 * 用多个原始成员构造执行尝试，便于区分同一身份和复用同键的不同实例
 * @param id 执行阶段的局部标识
 * @param start 实例启动毫秒数
 */
function attempt(id: string, start = 10): TFact {
	return { id, role: "execution", identity: key, evidence: [0], unit: "command", lifecycle: "started", start: { clock: "unix", ms: start } };
}

/**
 * 宿主观察只说明卡片所见，不能为原生侧生成执行
 * @param id 宿主给观察分配的局部标识
 */
function observation(id: string): TFact {
	return { id, role: "observation", evidence: [0], observer: "host", progress: "complete" };
}

/**
 * 构造一条仅有原生目标身份的引用
 * @param id 本端来源事实
 * @param kind 标准关系名
 * @param targetRole 外部目标角色
 */
function reference(id: string, kind = "observes", targetRole: TFact["role"] = "execution"): IKeyReference {
	return { kind, from: { type: "fact", id }, confidence: "confirmed", basis: "native", targetRole, key };
}

/**
 * 构造两个来源均可复用同名实体、文件、参与者和证据路径的单入口材料
 * @param facts 每条记录的唯一事实
 * @param references 原生目标引用
 * @param relations 仅在本地生效的关系
 */
function trace(facts: TFact[], references: IKeyReference[] = [], relations: ILink[] = []): TStagedTrace {
	return {
		actors: [{ id: "worker", name: "Worker" }],
		entities: facts.map((fact, index) => ({
			id: fact.id, kind: "sample", type: "event", sequence: index, actor: "worker", facts: [fact],
			phase: index ? "replay" : "live", scope: { stream: "thread", segment: "segment", history: "current" },
			evidence: [{ root: "default", path: "run.jsonl", resourceVersion: "v1", line: index + 1 }],
		})),
		references, relations, artifacts: [], revisions: [], measurements: [], diagnostics: [],
	};
}

test("M2 G10 · 联合后一个原生尝试、一次实时和两次重放，来源视图不因联合而改变", () => {
	const ids = ["same", "replay1", "replay2"];
	const host = project(trace(ids.map(observation), ids.map(id => reference(id))));
	const native = project(trace([attempt("same"), { ...attempt("end"), role: "execution", unit: "command", lifecycle: "ended" }]));
	const before = structuredClone([host, native]);
	const combined = jointProjection(host, native, "host", "native", provides, consumes);
	const totals = statistics(combined);
	assert.equal(totals.facts.execution, 1);
	assert.equal(totals.facts.observation, 3);
	assert.equal(totals.phases.live, 1);
	assert.equal(totals.phases.replay, 2);
	assert.equal(combined.operations.length, 1);
	assert.equal(combined.graph.relations.length, 3);
	assert.equal(combined.graph.unresolved.length, 0);
	assert.deepEqual(combined.graph.diagnostics, []);
	assert.equal(combined.graph.facts.get('["native","same"]')?.length, 2);
	assert.equal(combined.sources.get('["host","same"]'), "host");
	assert.equal(statistics(combined, { sources: ["host"] }).facts.execution, 0);
	assert.equal(statistics(combined, { sources: ["native"] }).facts.observation, 0);
	assert.equal(statistics(host).relations.unresolved, 3);
	assert.deepEqual([host, native], before);

	// 切换左右方向只影响输入位置，声明仍按真实来源核验
	const reversed = jointProjection(native, host, "native", "host", provides, consumes);
	assert.deepEqual(reversed.graph.relations, combined.graph.relations);
	assert.deepEqual(reversed.operations, combined.operations);
});

test("M2 联合必须双向授权，角色、版本、作用域和命名空间均需一致", () => {
	const host = project(trace([observation("seen")], [reference("seen")]));
	const native = project(trace([attempt("job")]));
	const deny = () => false;
	for (const [offer, request] of [[provides, deny], [deny, consumes]] as const) {
		const combined = jointProjection(host, native, "host", "native", offer, request);
		assert.equal(combined.graph.relations.length, 0);
		assert.equal(combined.graph.diagnostics[0]?.code, "identity.missingReference");
		assert.equal(combined.graph.unresolved.length, 1);
	}
	for (const invalid of [{ version: 2 }, { scope: "other" }, { namespace: "private" }]) {
		const source = project(trace([observation("seen")], [{ ...reference("seen"), key: { ...key, ...invalid } }]));
		assert.equal(jointProjection(source, native, "host", "native", provides, consumes).graph.relations.length, 0);
	}
	const wrong = project(trace([observation("seen")], [reference("seen", "observes", "invocation")]));
	assert.equal(jointProjection(wrong, native, "host", "native", provides, consumes).graph.relations.length, 0);
	assert.throws(() => jointProjection(host, native, "host", "host", provides, consumes), { code: "joint.sameSource" });
});

test("M2 外部同键不会吞掉本地对象，也不能消除本地或目标端候选歧义", () => {
	const native = project(trace([attempt("job")]));
	const host = project(trace([attempt("job"), observation("seen")], [reference("seen")]));
	const combined = jointProjection(host, native, "host", "native", provides, consumes);
	assert.equal(statistics(combined).facts.execution, 2);
	assert.equal(combined.graph.relations[0]?.to.id, '["host","job"]');

	// 两个不同运行实例复用了句柄，不允许用另一个来源恰好只剩的候选取代它们
	const conflict = project(trace([attempt("a"), attempt("b", 30), observation("seen")], [reference("seen")]));
	const local = jointProjection(conflict, native, "host", "native", provides, consumes);
	assert.equal(local.graph.relations.length, 0);
	assert.equal(local.graph.unresolved.length, 1);
	const onlyHost = project(trace([observation("seen")], [reference("seen")]));
	const foreign = jointProjection(onlyHost, conflict, "host", "native", provides, consumes);
	assert.equal(foreign.graph.relations.length, 0);
	assert.equal(foreign.graph.unresolved.length, 2);
	assert.deepEqual(foreign.graph.diagnostics.find(item => item.ids[0] === '["host","seen"]')?.ids,
		['["host","seen"]', '["native","a"]', '["native","b"]']);
});

test("M2 联合不升级推断，不隐式执行跨来源同一身份合并，不覆盖已有直接归属", () => {
	const host = project(trace([observation("seen")], [{ ...reference("seen"), confidence: "inferred" }]));
	const native = project(trace([attempt("job")]));
	const inferred = jointProjection(host, native, "host", "native", provides, consumes);
	assert.equal(inferred.graph.relations[0]?.confidence, "inferred");
	assert.equal(inferred.operations.length, 2);
	const alias = project(trace([{ ...attempt("other"), identity: { ...key, namespace: "other" } }], [reference("other", "sameAs")]));
	const unresolved = jointProjection(alias, native, "host", "native", provides, consumes);
	assert.equal(unresolved.graph.facts.size, 2);
	assert.equal(unresolved.graph.unresolved.length, 1);
	assert.equal(unresolved.graph.diagnostics[0]?.code, "identity.externalSameAs");
	assert.deepEqual(unresolved.graph.relations, []);

	// 本地显式响应已经确定，外部即使只有一个不同候选也不能覆盖
	const invocation: TFact = { id: "request", role: "invocation", mode: "submit", evidence: [0], response: { channel: "tool", coverage: "observable" } };
	const result: TFact = { id: "reply", role: "receipt", evidence: [0], channel: "tool", stage: "completed" };
	const local = project(trace([invocation, result], [reference("reply", "respondsTo", "invocation")], [{
		from: { type: "fact", id: "reply" }, to: { type: "fact", id: "request" }, kind: "respondsTo", basis: "local", confidence: "confirmed",
	}]));
	const foreign = project(trace([{ ...invocation, identity: key }]));
	const retained = jointProjection(local, foreign, "host", "native", provides, consumes);
	assert.deepEqual(retained.graph.relations.map(edge => edge.to.id), ['["host","request"]']);
	assert.equal(retained.graph.diagnostics[0]?.code, "identity.ambiguousTarget");
	assert.equal(retained.graph.unresolved.length, 1);
});

test("M2 联合按来源区分同名参与者、目标、影响、修订和读数，原生身份保持原值", () => {
	const base = trace([{
		id: "change", role: "effect", change: "move", artifact: "new", previousArtifact: "old", evidence: [0], identity: key,
		action: { kind: "file.move", targets: [{ kind: "file", basis: "observed", value: "new.ts", artifact: "new" }] },
	}]);
	base.artifacts.push({ id: "new", path: "new.ts" }, { id: "old", path: "old.ts" });
	base.revisions.push({ id: "rev", entity: "change", artifact: "new", kind: "change" });
	base.measurements.push({ id: "m", metric: "count", mode: "delta", subject: "change", value: 1, scope: "same", unit: "item", deduplicationKey: "k" });
	const combined = jointProjection(project(base), project(base), "host", "native", provides, consumes);
	assert.equal(combined.graph.facts.size, 2);
	assert.equal(combined.trace.artifacts.length, 4);
	assert.equal(combined.trace.actors.length, 2);
	assert.equal(combined.trace.entities[0]?.actor, '["host","worker"]');
	assert.equal(combined.trace.measurements[1]?.subject, '["native","change"]');
	assert.equal(combined.trace.revisions[1]?.artifact, '["native","new"]');
	assert.equal(combined.trace.revisions[1]?.entity, '["native","change"]');
	const effect = combined.graph.facts.get('["host","change"]')![0]!;
	assert.ok(effect.role === "effect");
	assert.equal(effect.previousArtifact, '["host","old"]');
	assert.equal(effect.artifact, '["host","new"]');
	assert.equal(effect.action?.targets?.[0]?.artifact, '["host","new"]');
	assert.deepEqual(effect.identity, key);
	assert.equal(base.entities[0]!.facts![0]!.action?.targets?.[0]?.artifact, "new");
});

test("M2 跨来源的确认归属不得成环，失败后本地引用仍旧独立可查", () => {
	const first = project(trace([attempt("first")], [
		{ ...reference("first", "contains"), key: { ...key, value: "other" } },
	]));
	const second = project(trace([{ ...attempt("second"), identity: { ...key, value: "other" } }], [
		reference("second", "contains"),
	]));
	assert.throws(() => jointProjection(first, second, "a", "b", () => true, () => true), { code: "stage.cycle" });
	assert.equal(first.graph.unresolved.length, 1);
	assert.equal(second.graph.unresolved.length, 1);
	assert.equal(first.graph.relations.length + second.graph.relations.length, 0);
});
