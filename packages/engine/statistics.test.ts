import assert from "node:assert/strict";
import { test } from "node:test";
import type { IEntityV2, ILink, IMeasurementV2, ITime, TFact, TFactOf, TRef } from "@agent-insights/sdk";
import { project } from "./projection.js";
import type { TStagedTrace } from "./staging.js";
import { factTime, statistics } from "./statistics.js";

/**
 * 将合成实体装入完整入口，直接检验身份图、归属和统计的组合结果
 * @param entities 原始活动，不预置任何规范身份或归属
 * @param relations 已核对端点的关系
 */
function trace(entities: IEntityV2[], relations: ILink[] = []): TStagedTrace {
	return {
		actors: [...new Set(entities.flatMap(row => row.actor ?? []))].map(id => ({ id, name: id })),
		entities: entities.map((row, sequence) => ({ ...row, sequence })), relations,
		references: [], artifacts: [], revisions: [], measurements: [], diagnostics: [],
	};
}

/**
 * 创建一个合成记录，默认属于主代理和当前有效历史
 * @param id 局部实体 ID
 * @param facts 该记录同时提供的各类事实
 */
function entity(id: string, ...facts: TFact[]): IEntityV2 {
	return {
		id, facts, actor: "main", kind: "event", type: "event", sequence: 0,
		scope: { stream: "main", segment: "segment", history: "current" },
		evidence: [{ root: "default", path: id + ".jsonl", resourceVersion: "v1", line: 1 }],
	};
}

/**
 * 生成可切换端点类型的已确认关联
 * @param kind 标准关系
 * @param source 出发端，字符串默认代表事实
 * @param target 目标端，字符串默认代表事实
 */
function link(kind: string, source: string | TRef, target: string | TRef): ILink {
	return {
		kind, basis: "nativeReference", confidence: "confirmed",
		from: typeof source === "string" ? { type: "fact", id: source } : source,
		to: typeof target === "string" ? { type: "fact", id: target } : target,
	};
}

/**
 * 构造毫秒时点，避免各测试借用载体的时间
 * @param ms 当前时钟内的坐标
 * @param clock 时钟及代际
 */
function at(ms: number, clock = "unix"): ITime {
	return { ms, clock };
}

/**
 * 生成声明主工具通道的请求
 * @param id 请求身份
 * @param ms 提交时点
 */
function request(id: string, ms = 0): TFactOf<"invocation"> {
	return { id, role: "invocation", mode: "submit", at: at(ms), response: { channel: "tool", coverage: "observable" }, evidence: [0] };
}

/**
 * 生成可以独立判断结果与终态的回执
 * @param id 交付身份
 * @param ms 本次交付时点
 */
function receipt(id: string, ms = 5): TFactOf<"receipt"> {
	return { id, role: "receipt", channel: "tool", stage: "completed", finalForRequest: true, at: at(ms), evidence: [0],
		result: { outcome: "success" } };
}

/**
 * 生成一次同钟执行尝试
 * @param id 实例身份
 * @param start 实际起点
 * @param end 实际终点
 */
function run(id: string, start: number, end: number): TFactOf<"execution"> {
	return { id, role: "execution", unit: "command", start: at(start), end: at(end), lifecycle: "ended",
		result: { outcome: "success" }, evidence: [0] };
}

test("M2 G06 · 启动和轮询共用操作，进程失败与最后一次查询成功分别计数", () => {
	const job = { ...run("job", 2, 23), result: { outcome: "failed" as const } };
	const sample = trace([entity("execution", job)], [link("executes", "job", "i0"), link("reports", "r3", "job")]);
	for (let i = 0; i < 4; i++) {
		const call = request("i" + i, i * 8);
		if (i) {
			call.mode = "poll";
			sample.relations.push(link("continues", call.id, "job"));
		}
		const result = receipt("r" + i, i * 8 + 3);
		sample.entities.push(entity("row" + i, call, result));
		sample.relations.push(link("respondsTo", result.id, call.id));
	}
	const stats = statistics(project(sample));
	assert.equal(stats.operations.total, 1);
	assert.deepEqual(stats.facts, { proposal: 0, invocation: 4, execution: 1, observation: 0, receipt: 4, effect: 0 });
	assert.deepEqual(stats.modes, { submit: 1, input: 0, poll: 3, cancel: 0 });
	assert.equal(stats.requestSuccess.value, 1);
	assert.equal(stats.executionSuccess.command.value, 0);
	assert.equal(stats.executionSuccess.tool.value, null);
	assert.equal(stats.outcomesByUnit.command.failed, 1);
	assert.equal(stats.durations.filter(row => row.kind === "duration").length, 4);

	// 输入非空字符仍是同一个进程，但属于另一次独立提交
	sample.entities.push(entity("write", { ...request("input", 12), mode: "input" }));
	sample.relations.push(link("continues", "input", "job"));
	const more = statistics(project(sample));
	assert.deepEqual([more.operations.total, more.facts.invocation, more.facts.execution], [2, 5, 1]);
});

test("M2 G07 · 重试按已确认后继身份计数，异种尝试不共用成功率分母", () => {
	const first = { ...run("first", 1, 2), result: { outcome: "failed" as const } };
	const sample = trace([
		entity("parent", request("submit"), first, run("second", 3, 4)),
		entity("same", request("separate"), { ...run("tool", 0, 6), unit: "tool" }),
	], [
		link("executes", "first", "submit"), link("executes", "second", "submit"),
		link("retries", "second", "first"), link("retries", "second", "first"),
		{ ...link("retries", "separate", "submit"), confidence: "inferred" },
	]);
	const projection = project(sample);
	const all = statistics(projection);
	assert.deepEqual(all.retries, { invocation: 0, execution: 1 });
	assert.equal(all.executionSuccess.command.value, 0.5);
	assert.equal(all.executionSuccess.tool.value, 1);
	assert.deepEqual(all.relations.kinds.retries, { confirmed: 1, inferred: 1 });
	const one = statistics(projection, { subtree: projection.owners.get("submit") });
	assert.deepEqual([one.facts.invocation, one.facts.execution, one.retries.execution], [1, 2, 1]);
});

test("M2 G08、G10 · 模型回执和宿主观察不提供执行数，联合后各来源仍可单选", () => {
	const sample = trace([
		entity("plan", { role: "proposal", id: "p", modelResponse: "observable", evidence: [0] }),
		entity("model", { ...receipt("r"), channel: "model" }),
	], [link("respondsTo", "r", "p")]);
	for (const [i, phase] of (["live", "replay", "replay"] as const).entries()) {
		const id = "o" + i;
		sample.entities.push({ ...entity(id, { role: "observation", id, observer: "host", progress: "complete", evidence: [0] }), phase });
		sample.relations.push({ ...link("observes", id, "p"), confidence: "inferred" });
	}
	const local = statistics(project(sample));
	assert.equal(local.modelCoverage.value, 1);
	assert.equal(local.requestCoverage.value, null);
	assert.equal(local.channels.model, 1);
	assert.equal(local.facts.execution, 0);
	assert.equal(local.metrics.find(row => row.unit === "execution")!.value, null);
	assert.deepEqual(local.phases, { live: 1, replay: 2, restore: 0, unknown: 0 });
	assert.equal(local.relations.kinds.observes?.inferred, 3);

	sample.entities.push(entity("external", run("job", 0, 10)));
	const projection = project(sample, new Map(sample.entities.map(row => [row.id, row.id === "external" ? "worker" : "host"])));
	const combined = statistics(projection);
	assert.deepEqual([combined.facts.execution, combined.facts.observation], [1, 3]);
	assert.deepEqual(statistics(projection, { sources: ["host"] }).facts, local.facts);
});

test("M2 G09 · 过滤不重新确认冲突身份，也不把两条候选计入成功率", () => {
	const identity = { namespace: "demo.job", scope: "task", value: "native" };
	const sample = trace([entity("a", { ...run("one", 0, 2), identity }), entity("b", { ...run("two", 3, 5), identity })]);
	const result = statistics(project(sample), { window: { clock: "unix", start: 0, end: 3 } });
	assert.equal(result.facts.execution, 1);
	assert.equal(result.executionOutcomes.unresolved, 1);
	assert.equal(result.executionSuccess.command.value, null);
	assert.equal(result.metrics.find(row => row.unit === "execution")!.coverage, "conflict");
});

test("M2 G11 · 有效前缀、子代理、回退和继承按原始归属筛选，再按可证实身份去重", () => {
	const sample = trace([], [link("delegates", "new", { type: "actor", id: "child" })]);
	sample.artifacts.push({ id: "file", path: "demo.txt" });
	for (const [id, history, origin] of [
		["a", "current", "a"], ["b", "current", "b"], ["old", "superseded", "old"],
		["copyA", "inherited", "a"], ["copyB", "inherited", "b"], ["new", "current", "new"],
		["child", "current", "child"], ["unassigned", "unknown", "unassigned"],
	] as const) {
		const row = entity(id, { ...request(id), identity: { namespace: "demo.call", scope: "task", value: origin } });
		row.scope = { ...row.scope, history, segment: history };
		if (id === "child") row.actor = "child";
		sample.entities.push(row);
		sample.revisions.push({ id, artifact: "file", kind: "change", entity: id, active: history === "current" });
		sample.measurements.push({ id, subject: id, metric: "tokens", unit: "token", scope: "task", mode: "delta", value: 1,
			deduplicationKey: origin });
	}
	const projection = project(sample);
	const current = statistics(projection);
	assert.equal(current.byActor.main?.invocation, 3);
	assert.equal(current.byActor.child?.invocation, 1);
	assert.equal(current.byHistory.unknown.invocation, 1);
	assert.equal(current.byHistory.superseded.invocation, 1);
	assert.equal(current.byHistory.inherited.invocation, 2);
	assert.equal(statistics(projection, { actors: ["main"] }).facts.invocation, 3);
	assert.equal(statistics(projection, { subtree: projection.owners.get("new") }).facts.invocation, 2);
	for (const [history, count] of [["current", 4], ["inherited", 2], ["superseded", 1], ["unknown", 1]] as const) {
		const stats = statistics(projection, { history: [history] });
		assert.deepEqual([stats.facts.invocation, stats.files.revisions.length, stats.measurements[0]?.sum], [count, count, count]);
	}
	const union = statistics(projection, { history: ["current", "inherited"] });
	assert.deepEqual([union.facts.invocation, union.measurements[0]?.sum], [4, 4]);
});

test("M2 G12 · 发言按协议归并，实体与相同文本保持独立", () => {
	const rows = ["first", "mirror", "again", "other"].map(id => ({
		...entity(id), message: { speaker: "user", stage: "unknown" } as const, text: "same",
	}));
	const result = statistics(project(trace(rows, [link("sameAs", { type: "entity", id: "first" }, { type: "entity", id: "mirror" })])));
	assert.equal(result.messages, 3);
	assert.equal(result.entities, 4);
	assert.equal(result.operations.total, 0);
});

test("M2 G11 · 仅选继承副本时不把另一段的目标和上报值混入选中记录", () => {
	const original = request("original");
	original.action = { kind: "file.read", targets: [{ kind: "file", value: "original.txt", basis: "argument" }] };
	original.reported = [{ unit: "ms", ms: 10, value: 10, source: "runtime" }];
	const inherited = entity("copy", request("copied"));
	inherited.scope.history = "inherited";
	const sample = trace([entity("source", original), inherited], [link("sameAs", "original", "copied")]);
	const projection = project(sample);
	const copy = statistics(projection, { history: ["inherited"] });
	assert.equal(copy.facts.invocation, 1);
	assert.deepEqual(copy.files.targets, []);
	assert.deepEqual(copy.durations, []);
	const union = statistics(projection, { history: ["current", "inherited"] });
	assert.deepEqual([union.facts.invocation, union.files.targets.length, union.durations.length], [1, 1, 1]);
});

test("M2 G11 · 子树保留已派发的独立发言、读数和物化修订，排除未确证的委派", () => {
	const child = { ...entity("child"), actor: "delegate", message: { speaker: "assistant", stage: "unknown" } as const };
	const other = { ...child, id: "sibling", actor: "other" };
	const sample = trace([
		entity("main", request("dispatch"), { role: "effect", artifact: "file", change: "modify", id: "effect", evidence: [0] }),
		child, other, entity("version"),
	], [
		link("delegates", "dispatch", { type: "actor", id: "delegate" }),
		{ ...link("delegates", "dispatch", { type: "actor", id: "other" }), confidence: "inferred" },
		link("produces", "dispatch", "effect"), link("materializes", "effect", { type: "revision", id: "rev" }),
	]);
	sample.artifacts.push({ id: "file", path: "demo.txt" });
	sample.revisions.push({ id: "rev", kind: "change", entity: "version", artifact: "file" });
	sample.measurements.push({ ...reading("usage", "delta", 4), subject: "child" });
	const projection = project(sample);
	const stats = statistics(projection, { subtree: projection.owners.get("dispatch") });
	assert.equal(stats.messages, 1);
	assert.equal(stats.measurements[0]?.sum, 4);
	assert.equal(stats.files.revisions[0]?.id, "rev");
});

test("M2 G13 · 三种耗时保留各自主体和原始精度，执行工时与并集独立裁剪", () => {
	const sample = trace([
		entity("a", { ...request("call"), reported: [
			{ value: 11.107, unit: "s", source: "tool", ms: 11_107 },
			{ value: 9, unit: "unclear", source: "other" },
		] }, receipt("terminal", 16_198)),
		entity("b", request("zero", 6), receipt("instant", 6)),
		entity("c", request("local"), { ...receipt("foreign"), at: at(1, "remote") }),
		entity("d", run("exec1", 0, 5_000), run("exec2", 3_000, 8_000)),
		entity("e", { ...run("exec3", 0, 1), start: at(0, "remote"), end: at(1.75, "remote") }),
		{ ...entity("obs", { id: "card", role: "observation", observer: "host", progress: "complete", evidence: [0] }), start: 15 },
	], [link("respondsTo", "terminal", "call"), link("respondsTo", "instant", "zero"), link("respondsTo", "foreign", "local")]);
	const projection = project(sample);
	const stats = statistics(projection);
	assert.equal(factTime(projection, "card"), undefined);
	assert.equal(stats.noTime.observation, 1);
	assert.deepEqual(stats.durations.filter(row => row.ms > 13_000).map(row => row.kind), ["duration"]);
	assert.deepEqual(stats.durations.filter(row => row.kind === "reportedDuration").map(row => row.ms), [11_107]);
	assert.equal(stats.durations.find(row => row.fact === "zero")?.ms, 0);
	assert.equal(stats.durations.some(row => row.fact === "local"), false);
	assert.deepEqual(stats.work, [
		{ clock: "remote", workMs: 1.75, busyMs: 1.75 }, { clock: "unix", workMs: 10_000, busyMs: 8_000 },
	]);

	// 两次尝试都在窗内运行，只有一次的真实启动点落入窗口
	const clipped = statistics(projection, { window: { start: 1_000, end: 6_000, clock: "unix" } });
	assert.deepEqual(clipped.work, [{ clock: "unix", workMs: 7_000, busyMs: 5_000 }]);
	assert.equal(clipped.facts.execution, 1);
	assert.equal(clipped.durations.find(row => row.fact === "exec2")?.ms, 5_000);
	assert.throws(() => statistics(projection, { window: { start: 10, end: 0, clock: "unix" } }), { code: "statistics.window" });
});

test("M2 G14、G15 · 目标、拒绝、实际访问与修订各自保存范围及依据", () => {
	const patch = request("patch");
	patch.action = { kind: "file.edit", targets: ["one", "two", "three"].map(value => ({ kind: "file", value, basis: "argument" })) };
	const sample = trace([
		entity("base"), entity("snapshot"), entity("patch", patch),
		entity("edit", { role: "effect", id: "e1", change: "modify", artifact: "one", evidence: [0] },
			{ role: "effect", id: "e2", change: "modify", artifact: "two", evidence: [0] }),
		entity("refused", { ...request("denied"), decision: "denied", action: { kind: "file.read",
			targets: [{ kind: "uri", value: "file:///demo", basis: "hint" }] } }),
		entity("file", { ...request("read"), action: { kind: "file.read", targets: [
			{ kind: "file", value: "one", basis: "argument", range: { firstLine: 3, lineCount: 8 } },
		] } }, { role: "effect", id: "actual", artifact: "one", evidence: [0], change: "read", action: {
			kind: "file.read", targets: [{ kind: "file", value: "one", basis: "observed", range: { firstLine: 3, lineCount: 2 } }],
		} }),
	], [link("produces", "patch", "e1"), link("produces", "patch", "e2"), link("produces", "read", "actual"),
		link("materializes", "e1", { type: "revision", id: "version" })]);
	sample.artifacts = ["one", "two"].map(id => ({ id, path: "src/" + id }));
	sample.revisions = [
		{ kind: "baseline", id: "base", entity: "base", artifact: "one", before: "" },
		{ kind: "snapshot", id: "snapshot", entity: "snapshot", artifact: "one", active: true },
		{ kind: "change", id: "version", entity: "edit", artifact: "one", epoch: 1, checkpoint: "cp", active: false },
	];
	const projection = project(sample);
	const { files, facts, requestOutcomes } = statistics(projection);
	assert.equal(files.targets.filter(row => row.fact === "patch").length, 3);
	assert.equal(files.targets.find(row => row.fact === "denied")?.outcome, "denied");
	assert.equal(requestOutcomes.denied, 1);
	assert.deepEqual(files.targets.flatMap(row => row.range?.lineCount ?? []).sort(), [2, 8]);
	assert.deepEqual([facts.execution, facts.effect, files.changes.modify, files.changes.read, files.resources], [0, 3, 2, 1, 2]);
	assert.deepEqual(files.paths, { one: "src/one", two: "src/two" });
	assert.equal(files.revisions.length, 3);
	assert.deepEqual(files.revisions.filter(row => row.active === false).flatMap(row => row.operations), [projection.owners.get("patch")]);
});

test("M2 G17 · 按提交点计算终回执覆盖率，窗外结果与完整响应时间仍有效", () => {
	const sample = trace([
		entity("a", request("first", 0), receipt("outside", 10)),
		entity("b", request("second", 1), { ...receipt("inside", 9), finalForRequest: false, stage: "progress" }),
		entity("c", { ...request("unknown", 10), response: { channel: "tool", coverage: "unknown" } }),
		entity("d", { ...request("invisible", 11), response: { channel: "tool", coverage: "unavailable" } }),
	], [link("respondsTo", "outside", "first"), link("respondsTo", "inside", "second")]);
	const projection = project(sample);
	const first = statistics(projection, { window: { clock: "unix", start: 0, end: 10 } });
	assert.deepEqual([first.facts.invocation, first.facts.receipt, first.stages.progress, first.terminalReceipts], [2, 1, 1, 0]);
	assert.deepEqual([first.requestCoverage.numerator, first.requestCoverage.denominator], [1, 2]);
	assert.equal(first.requestsWithReceipt, 2);
	assert.equal(first.durations[0]?.ms, 10);
	const next = statistics(projection, { window: { clock: "unix", start: 10, end: 12 } });
	assert.deepEqual(next.requestCoverage.excluded, { unknown: 1, unavailable: 1 });
	assert.equal(next.requestCoverage.value, null);
	assert.equal(next.terminalReceipts, 1);
	assert.equal(next.operations.total, 2);
	assert.equal(statistics(projection).requestCoverage.value, 0.5);
});

test("M2 G03、G04 · 终态冲突、启动前拒绝与取消均排除在成功率之外", () => {
	const sample = trace([
		entity("conflict", request("i"), receipt("a"), { ...receipt("b"), result: { outcome: "failed" } }),
		entity("other", { ...request("no"), decision: "denied" }, { ...request("cancel"), decision: "cancelled" }),
		entity("pending", { role: "execution", id: "ongoing", unit: "task", lifecycle: "running", evidence: [0] }),
	], [link("respondsTo", "a", "i"), link("respondsTo", "b", "i")]);
	const result = statistics(project(sample));
	assert.equal(result.requestCoverage.coverage, "conflict");
	assert.equal(result.requestCoverage.denominator, 3);
	assert.equal(result.requestCoverage.numerator, 0);
	assert.equal(result.requestSuccess.value, null);
	assert.equal(result.requestSuccess.excluded.conflict, 1);
	assert.equal(result.requestSuccess.excluded.denied, 1);
	assert.equal(result.requestSuccess.excluded.cancelled, 1);
	assert.equal(result.executionSuccess.task.excluded.running, 1);

	// 请求自身与唯一回执的结果矛盾，交付身份仍然明确
	const inconsistent = statistics(project(trace([entity("row", { ...request("j"), decision: "denied" }, receipt("r"))],
		[link("respondsTo", "r", "j")])));
	assert.equal(inconsistent.requestCoverage.numerator, 1);
	assert.equal(inconsistent.requestSuccess.excluded.conflict, 1);
});

/**
 * 构造同一主体、范围与指标的不同读数
 * @param id 本条读数身份
 * @param mode 读数计算口径
 * @param value 合成数值
 * @param sourceOrder 可靠的原生顺序，省略时不得参与末值判定
 */
function reading(id: string, mode: IMeasurementV2["mode"], value: number, sourceOrder?: number): IMeasurementV2 {
	return { id, subject: "usage", metric: "tokens", scope: "run", unit: "token", mode, value,
		...(sourceOrder !== undefined && { sourceOrder }) };
}

test("M2 G18 · 先按来源更正，再按原始顺序拆分重置段，打乱批次和重放不影响结果", () => {
	const sample = trace([entity("usage"), entity("other")]);
	sample.measurements = [
		{ ...reading("first", "delta", 5, 1), deduplicationKey: "reading" },
		{ ...reading("latest", "delta", 8, 2), deduplicationKey: "reading" },
		{ ...reading("copy", "delta", 8, 2), deduplicationKey: "reading" },
		reading("distinct", "delta", 4, 3), reading("distinct2", "delta", 4, 4),
		{ ...reading("child", "delta", 9, 1), scope: "child" },
		{ ...reading("external", "delta", 1, 1), subject: "other", deduplicationKey: "reading" },
		reading("start", "cumulative", 10, 1), reading("end", "cumulative", 15, 2),
		reading("reset", "cumulative", 3, 3), reading("tail", "cumulative", 7, 4),
		reading("estimate", "estimate", 97, 1), reading("g1", "gauge", 20), reading("g2", "gauge", 13),
	];
	const sources = new Map([["usage", "a"], ["other", "b"]]);
	const groups = statistics(project(sample, sources)).measurements;
	sample.measurements.reverse();
	assert.deepEqual(statistics(project(sample, sources)).measurements, groups);
	const delta = groups.filter(row => row.mode === "delta");
	assert.deepEqual(delta.map(row => [row.source, row.scope, row.sum]), [["a", "child", 9], ["a", "run", 16], ["b", "run", 1]]);
	const cumulative = groups.find(row => row.mode === "cumulative")!;
	assert.equal(cumulative.last, 7);
	assert.equal(cumulative.sum, undefined);
	assert.deepEqual(cumulative.segments?.map(segment => segment.difference), [5, 4]);
	const gauge = groups.find(row => row.mode === "gauge")!;
	assert.deepEqual([gauge.min, gauge.max, gauge.last], [13, 20, undefined]);
	assert.equal(groups.find(row => row.mode === "estimate")?.sum, undefined);
});

test("M2 G18 · 同键无序冲突单列，时间窗不得使旧更正复活", () => {
	const sample = trace([entity("usage")]);
	sample.measurements = [
		{ ...reading("a", "delta", 3), deduplicationKey: "same" },
		{ ...reading("b", "delta", 4), deduplicationKey: "same" },
		{ ...reading("old", "cumulative", 1, 1), deduplicationKey: "same", at: at(0) },
		{ ...reading("new", "cumulative", 2, 2), deduplicationKey: "same", at: at(5) },
	];
	const projection = project(sample);
	const groups = statistics(projection).measurements;
	const delta = groups.find(row => row.mode === "delta")!;
	assert.deepEqual(delta.conflicts, [["a", "b"]]);
	assert.equal(delta.sum, undefined);
	assert.equal(groups.find(row => row.mode === "cumulative")!.last, 2);
	assert.deepEqual(statistics(projection, { window: { start: 0, end: 5, clock: "unix" } }).measurements, []);
});
