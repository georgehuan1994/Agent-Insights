import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ILink, IPluginV2, TFact, TFactOf } from "@agent-insights/sdk";
import { readPluginV2 } from "@agent-insights/testing";
import { IndexStore } from "../packages/engine/index-store.js";
import { project } from "../packages/engine/projection.js";
import { openSnapshotV2, publishV2 } from "../packages/engine/snapshot-v2.js";
import { TraceStage, type TStagedTrace } from "../packages/engine/staging.js";
import source, { createSource } from "../plugins/claude-code/index.js";
import { claudeReadFiles, claudeTimingFiles } from "./fixtures/m0/claude.js";
import { inline } from "./fixtures/m1/plugins.js";

const clock = (ms: number) => ({ ms, clock: "unix" });
const fixture = { ...inline, id: "unlisted" };

/**
 * 为每次重放创建一次性本地目录，关闭快照后清理
 * @param t 当前测试的清理队列
 */
function directory(t: TestContext) {
	const folder = mkdtempSync(join(tmpdir(), "m2-projection-"));
	t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
	return folder;
}

/**
 * 强制经过 SQLite 边界，同时检查工作台读取器和只读分析器
 * @param t 当前测试的资源作用域
 * @param trace 经过本地校验的完整入口
 * @param plugin 本次发布使用的真实声明或无官方 ID 的等价声明
 */
function snapshot(t: TestContext, trace: TStagedTrace, plugin: IPluginV2 = fixture) {
	const folder = mkdtempSync(join(tmpdir(), "m2-index-"));
	const path = join(folder, "index.sqlite");
	const release: (() => void)[] = [];
	t.after(() => {
		for (const close of release) close();
		rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
	});
	publishV2(path, "version", plugin, trace, []);
	const store = new IndexStore(path);
	release.push(() => store.close());
	const reader = openSnapshotV2(path, "version", new AbortController().signal);
	release.push(reader.close);
	return { store, view: reader.view };
}

/**
 * 把一组或多组内联事实按反向批次投递，原始行序独立于交付顺序
 * @param batches 顺序记录的事实分组
 * @param relations 在实体之前交付的关系
 */
function staged(batches: TFact[][], relations: ILink[]) {
	const stage = new TraceStage(fixture, new AbortController().signal);
	stage.append({ relations });
	for (const [sequence, facts] of [...batches.entries()].reverse()) {
		stage.append({ entities: [{ id: "row" + sequence, sequence, facts, kind: "sample", type: "event",
			...(facts[0]?.at && { start: facts[0].at.ms, clock: facts[0].at.clock }),
			scope: { history: "current", stream: "main", segment: "segment" },
			evidence: [{ root: "default", path: "events.jsonl", resourceVersion: "v1", line: sequence + 1 }] }] });
	}
	return stage.finish();
}

/**
 * 构造已核验的直接关系
 * @param kind 关系代码
 * @param from 起点事实 ID
 * @param to 终点事实 ID
 */
function edge(kind: string, from: string, to: string): ILink {
	return { from: { type: "fact", id: from }, to: { type: "fact", id: to }, kind, confidence: "confirmed", basis: "nativeReference" };
}

/**
 * 生成主通道可观测的独立提交
 * @param id 局部请求 ID
 * @param input 真实传入的合成参数
 */
function request(id: string, input = "foo.ts"): TFactOf<"invocation"> {
	return { id, role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" }, at: clock(10),
		action: { kind: "tool.call", input }, evidence: [0] };
}

/**
 * 生成一份有明确交付时间的工具终回执
 * @param id 局部交付 ID
 * @param ms 回执自身的时点
 */
function receipt(id: string, ms = 25): TFactOf<"receipt"> {
	return { id, role: "receipt", at: clock(ms), channel: "tool", finalForRequest: true, stage: "completed",
		result: { outcome: "success", output: "success_value" }, evidence: [0] };
}

test("M5 同一物理证据内的不同重建位置分别保留，重复地址只计一次", () => {
	const links = ["/a", "/b", "/b"].map(logicalPointer => ({
		...edge("respondsTo", "result", "call"),
		evidence: [{ root: "default", path: "events.jsonl", line: 1, resourceVersion: "v1", logicalPointer }],
	}));
	const trace = staged([[request("call")], [receipt("result")]], links);
	const graph = project(trace).graph;
	assert.deepEqual(graph.relations.flatMap(edge => edge.evidence?.map(ref => ref.logicalPointer)).sort(), ["/a", "/b"]);
});

test("M2 G02 多片段和重复交付只产生一个主结果，原始证据均可查", async t => {
	const fragments = [0, 1].map(part => ({ ...receipt("part" + part, 12 + part), stage: "partial" as const, finalForRequest: false, part }));
	const end = { ...receipt("done"), identity: { namespace: "fixture.call", scope: "stream", value: "end" } };
	const replies = [...fragments, end, { ...end, id: "copy" }];
	const { store, view } = snapshot(t, staged([[request("call")], ...replies.map(row => [row])],
		replies.map(row => edge("respondsTo", row.id, "call"))));
	const stats = store.statistics()!;
	assert.deepEqual([stats.facts.invocation, stats.stages.partial, stats.facts.receipt, stats.terminalReceipts], [1, 2, 3, 1]);
	assert.deepEqual([stats.requestCoverage.value, stats.requestsWithReceipt], [1, 1]);
	const [op] = await view.page("operations", 0, 1);
	assert.deepEqual(op?.responses[0]?.receipts, ["part0", "part1", "done"]);
	assert.equal(op?.terminalReceipt, "done");
	assert.equal(op?.durationMs, 15);
	assert.deepEqual(store.endpoints("row4")?.filter(row => row.canonical === "done").map(row => row.fact), ["done", "copy"]);
	assert.equal((await view.page("relations", 0, 10)).length, 4);
	assert.equal((await view.page("links", 0, 10)).filter(link => link.kind === "respondsTo").length, 3);
});

test("M2 G05/G20 只在直接提交和同一次尝试内联查，独立子请求保留层级", async t => {
	const first: TFact = { role: "execution", id: "first", lifecycle: "ended", unit: "command", evidence: [0],
		start: clock(11), end: clock(13), action: { kind: "command.run", input: "first.ts" }, result: { outcome: "failed", output: "error_1" } };
	const last: TFact = { ...first, id: "last", start: clock(14), end: clock(25),
		action: { kind: "command.run", input: "last.ts" }, result: { outcome: "success", output: "result_2" } };

	// 一次提交，两条命令尝试，第一条失败的输出由单独的回执报告
	const call = request("outer", "batch");
	const reply = { ...receipt("reply"), result: { outcome: "success" as const, output: "first_report" } };
	const { store } = snapshot(t, staged([[call], [first], [last], [reply]], [
		edge("executes", "first", "outer"), edge("executes", "last", "outer"), edge("respondsTo", "reply", "outer"), edge("reports", "reply", "first"),
	]));
	const stats = store.statistics()!;
	assert.deepEqual([stats.operations.total, stats.facts.invocation, stats.units.command], [1, 1, 2]);
	for (const q of ["input:last.ts output:error_1", "input:last.ts executionStatus:failed", "input:last.ts output:first_report"]) {
		assert.equal(store.operations({ q })?.total, 0, q);
	}
	assert.equal(store.operations({ q: "input:batch executionStatus:failed", unit: "execution" })?.items[0]?.id, "first");
	assert.equal(store.operations({ q: "input:batch", unit: "execution" })?.total, 2);
	assert.equal(store.operations({ q: "executionDuration:>10ms", unit: "execution" })?.items[0]?.id, "last");
	assert.equal(store.operations({ q: "requestStatus:success executionStatus:failed" })?.total, 1);
	assert.deepEqual(store.operations({ q: "output:error_1" })?.items[0]?.endpoints.map(row => [row.fact, row.evidence]), [["first", [0]]]);

	// 工作台的平铺执行只展开真正匹配的尝试，反向定位以执行身份和原始事实为准
	const conditions = await store.readingFilter("input:batch executionStatus:failed", {});
	const failed = await store.readingPage({ ...conditions, unit: "execution" }, {}, 0, 1);
	assert.deepEqual([failed.total, failed.executions, failed.items[0]?.id], [1, ["first"], "row1"]);
	const all = await store.readingFilter("input:batch", {});
	const lastPage = await store.readingPage({ ...all, unit: "execution" }, { entity: "row2" }, 0, 1, undefined, "last");
	assert.deepEqual([lastPage.total, lastPage.offset, lastPage.executions], [2, 1, ["last"]]);
	const disjoint = await store.readingFilter("input:last.ts executionStatus:failed", {});
	assert.equal((await store.readingPage({ ...disjoint, unit: "execution" }, {}, 0, 1)).total, 0);

	// 外层容器再明确提交两次，归属改为各自对应的子请求，父操作不继承任一子结果
	const children = snapshot(t, staged([[call], [request("a", "one")], [request("b", "two")], [first], [last]], [
		edge("executes", "first", "a"), edge("executes", "last", "b"), edge("contains", "outer", "a"), edge("contains", "outer", "b"),
	])).store;
	const root = children.projection()!.operations[0]!;
	assert.equal(children.projection()!.operations.filter(op => !op.parent).length, 1);
	assert.equal(children.statistics({ subtree: root.id })?.facts.invocation, 3);
	assert.equal(children.statistics({ subtree: root.id })?.units.command, 2);
	assert.equal(children.operations({ q: "input:two output:error_1" })?.total, 0);
	assert.equal(children.operations({ q: "input:batch output:error_1" })?.total, 0);
	assert.equal(children.operations({ q: "input:one output:error_1" })?.total, 1);
});

test("M2 G16 新插件 ID 的分离与内联交付命中各自端点，仅推断时禁止拼接", async t => {
	const q = "input:foo.ts output:success_value";
	for (const mode of ["split", "inline", "inferred"]) {
		const rows = mode === "inline" ? [[request("i"), receipt("r")]] : [[request("i")], [receipt("r")]];
		const link = edge("respondsTo", "r", "i");
		if (mode === "inferred") link.confidence = "inferred";
		const { store } = snapshot(t, staged(rows, [link]));
		const page = store.operations({ q })!;
		assert.equal(page.total, mode === "inferred" ? 0 : 1);
		assert.equal(store.operations({ q, unit: "entity" })!.total, mode === "inferred" ? 0 : rows.length);
		assert.equal(store.operations({ q: "output:success_value" })!.total, 1);
		assert.equal(store.statistics()!.facts.receipt, 1);
		if (mode === "inferred") {
			assert.equal(store.statistics()?.requestCoverage.value, 0);
			continue;
		}
		assert.deepEqual(page.items[0]?.endpoints.map(row => [row.fact, row.matches[0]?.field]), [["i", "input"], ["r", "output"]]);
		const view = await store.page(q, 0, 1);
		assert.equal(view.total, rows.length);
		assert.deepEqual(view.items[0]?.hits?.map(row => row.fact), mode === "inline" ? ["i", "r"] : ["i"]);
		assert.equal(store.operations({ q: "output:success_value", sort: "duration" })?.items[0]?.sortMs, 15);
	}
});

test("M2 G01/G13/G15 Claude 与替换 ID 的等价插件跨页保留逆序定位和独立的两种时长", async t => {
	for (const files of [claudeReadFiles(), claudeTimingFiles()]) {
		const root = directory(t);
		for (const [name, body] of Object.entries(files)) {
			const path = join(root, name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, body);
		}

		// 更换产品 ID 并交换交付顺序，规范操作和命中端点仍须完全相同
		const results = [];
		for (const plugin of [source, createSource("unlisted")]) {
			const { trace, operations: expected, issues, unresolved } = await readPluginV2(plugin, root);
			assert.ok(trace);
			assert.deepEqual(issues, []);
			assert.deepEqual(unresolved, []);
			if (plugin.id !== source.id) {
				trace.entities.reverse();
				trace.relations.reverse();
			}
			const { store, view } = snapshot(t, trace, plugin);
			const operations = await view.page("operations", 0, 10);
			// 发布时宿主显式标记未遮盖的证据，除此之外合成样本的投影应逐字段相同
			const plain = JSON.stringify(operations, (key, value) => key === "masked" && value === false ? undefined : value);
			assert.deepEqual(JSON.parse(plain), JSON.parse(JSON.stringify(expected)));
			assert.deepEqual(operations, store.projection()!.operations);
			assert.deepEqual(store.operations({ sources: [plugin.id] }), store.operations());
			assert.equal(store.operations({ sources: ["other"] })?.total, 0);
			// 产品扩展的命名空间随注册名变化，仅消除该前缀后逐字段比较
			results.push(JSON.parse(JSON.stringify([operations, store.operations()], (key, value) =>
				key === "kind" && typeof value === "string" ? value.replace("plugin." + plugin.id + ".", "plugin.sample.") : value)));
			if (operations.length === 2) {
				const q = "input:demo.ts output:line12";
				assert.deepEqual((await view.page("operations", 1, 1))[0], operations[1]);
				assert.deepEqual(store.operations({ offset: 1, limit: 1 })?.items[0], store.operations()?.items[1]);
				assert.equal(store.operations({ q })?.total, 1);
				assert.equal(store.operations({ q: "input:blocked.ts output:line12" })?.total, 0);
				assert.equal(store.operations({ q: "file:demo.ts effect:read intent:file.read" })?.total, 1);
				assert.equal(store.operations({ q: "file:blocked.ts effect:read" })?.total, 0);
				assert.equal(store.operations({ q: "file:blocked.ts requestStatus:denied" })?.total, 1);
				assert.equal(store.statistics()?.files.changes.read, 1);
				const a = await store.page(q, 0, 1), b = await store.page(q, 1, 1);
				assert.equal(a.total, 2);
				assert.equal(a.items[0]?.hits?.[0]?.role, "invocation");
				assert.equal(b.items[0]?.hits?.[0]?.role, "receipt");
				assert.equal(a.items[0]?.endpoints?.[0]?.canonical, b.items[0]?.endpoints?.[0]?.respondsTo);
				assert.equal(b.items[0]?.endpoints?.[0]?.terminal, true);
				assert.deepEqual(store.endpoints(a.items[0]!.id), store.endpoints(b.items[0]!.id));
			} else {
				assert.equal(operations.length, 1);
				assert.equal(store.operations({ q: "duration:>13s" })?.total, 1);
				assert.equal(store.operations({ q: "reportedDuration:>13s" })?.total, 0);
				assert.equal(store.operations({ q: "executionDuration:>0" })?.total, 0);
				const call = await store.page("duration:>13s", 0, 1);
				assert.equal(call.items[0]?.hits?.[0]?.durationMs, 16198);
				assert.equal((await store.page("reportedDuration:>13s", 0, 1)).total, 0);
				const hit = store.operations({ q: "command:pnpm reportedDuration:11107ms", sort: "reportedDuration" })!.items[0]!;
				assert.equal(hit.sortMs, 11107);
				assert.equal(hit.endpoints[1]!.matches[0]?.basis, "toolUseResult.durationMs");
				assert.equal(hit.endpoints[1]!.reported[0]?.ms, 11107);
				assert.deepEqual(store.statistics()?.durations.map(row => row.ms), [16198, 11107]);
			}
		}
		assert.deepEqual(results[0], results[1]);
	}
});

test("M2 G06/G13/G17 主请求排序不借用轮询，零耗时有效，异钟和逆序不补值，窗口不重配", async t => {
	const poll = { ...request("poll", "probe"), mode: "poll" as const, at: clock(30) };
	const other = { ...receipt("different"), at: { clock: "other", ms: 80 } };
	const { store } = snapshot(t, staged([
		[request("start")], [receipt("end", 20)], [poll], [receipt("checked", 58)],
		[request("instant"), receipt("zero", 10)], [request("skew"), other], [request("reversed"), receipt("negative", 9)],
	], [
		edge("respondsTo", "end", "start"), edge("continues", "poll", "start"), edge("respondsTo", "checked", "poll"),
		edge("respondsTo", "zero", "instant"), edge("respondsTo", "different", "skew"), edge("respondsTo", "negative", "reversed"),
	]));
	const ordered = store.operations({ sort: "duration", descending: true })!;
	assert.deepEqual(ordered.items.map(row => row.sortMs), [10, 0, undefined, undefined]);
	assert.equal(store.operations({ q: "duration:0ms" })?.total, 1);
	assert.equal(store.operations({ q: "input:foo.ts duration:28ms" })?.total, 0);
	assert.equal(store.operations({ q: "input:probe duration:28ms" })?.total, 1);
	const window = { clock: "unix", start: 10, end: 20 };
	const hit = store.operations({ q: "duration:10ms output:success_value", window })!.items[0]!;
	const filter = await store.readingFilter("duration:10ms output:success_value", window);
	const operations = await store.readingPage({ ...filter, unit: "operation" }, {}, 0, 1);
	assert.equal(operations.total, 1);
	assert.deepEqual(operations.items.map(item => [item.id, !!item.context]), [["row0", false], ["row1", true]]);
	assert.deepEqual((await store.readingPage(filter, {}, 0, 2)).items.map(item => item.id), ["row0"]);
	assert.deepEqual(hit.endpoints.map(row => [row.fact, row.context]), [["start", false], ["end", true]]);
	assert.equal(store.operations({ q: "duration:10ms output:success_value", window, unit: "entity" })!.total, 1);
	assert.equal(store.statistics({ window })?.facts.receipt, 1);
});

test("M2 G03/G04 主通道失败、批准通知、启动前拒绝和冲突回执的状态与分母各自独立", t => {
	const approval = { ...receipt("approval", 12), channel: "control" as const };
	const failure = { ...receipt("failed", 30), result: { outcome: "failed" as const } };
	const denied = { ...request("denied"), decision: "denied" as const };
	const { store } = snapshot(t, staged([
		[request("first")], [approval], [failure], [denied], [request("other")], [receipt("ok")], [{ ...failure, id: "contrary" }],
	], [
		edge("respondsTo", "approval", "first"), edge("respondsTo", "failed", "first"),
		edge("respondsTo", "ok", "other"), edge("respondsTo", "contrary", "other"),
	]));
	const stats = store.statistics()!;
	assert.deepEqual([stats.facts.invocation, stats.facts.execution, stats.facts.effect, stats.facts.receipt], [3, 0, 0, 4]);
	assert.deepEqual([stats.requestSuccess.numerator, stats.requestSuccess.denominator], [0, 1]);
	assert.equal(stats.requestSuccess.excluded.denied, 1);
	assert.equal(stats.requestSuccess.excluded.conflict, 1);
	assert.deepEqual(store.projection()!.operations.map(row => [row.requestOutcome, row.durationMs, row.terminalReceipt]), [
		["failed", 20, "failed"], ["denied", undefined, undefined], ["conflict", undefined, undefined],
	]);
	assert.equal(store.operations({ q: "requestStatus:success" })?.total, 0);
	assert.equal(store.operations({ q: "requestStatus:failed duration:20ms" })?.total, 1);
});

test("M2 G02/G03 先判定唯一交付，再核对各副本提供的结果和时间", t => {
	const identity = { namespace: "fixture.call", scope: "stream", value: "end" };
	const marker = { ...receipt("end"), identity };
	const detail = { ...receipt("detail"), identity, result: { outcome: "failed" as const } };
	delete marker.at;
	delete marker.result;
	delete detail.finalForRequest;
	const links = [edge("respondsTo", "end", "call"), edge("respondsTo", "detail", "call")];
	const { store } = snapshot(t, staged([[request("call")], [marker], [detail]], links));
	assert.equal(store.statistics()?.facts.receipt, 1);
	assert.equal(store.statistics()?.requestSuccess.value, 0);
	assert.equal(store.operations({ q: "requestStatus:failed duration:15ms" })?.total, 1);
	const disputed = snapshot(t, staged([[request("call")], [{ ...receipt("end"), identity }], [detail]], links)).store;
	assert.equal(disputed.statistics()?.requestSuccess.value, null);
	assert.equal(disputed.statistics()?.requestCoverage.value, 1);
	assert.equal(disputed.operations({ q: "requestStatus:conflict" })?.total, 1);
});

test("M2 G06 孤立轮询逐次保留，补齐原始提交后整条链只归入一个操作", t => {
	const a = { ...request("a"), mode: "poll" as const };
	const b = { ...request("b"), mode: "poll" as const };
	const links = [edge("continues", "b", "a"), edge("respondsTo", "r", "b")];
	const { store } = snapshot(t, staged([[b], [a], [receipt("r")]], links));
	assert.equal(store.operations()?.total, 2);
	assert.deepEqual(store.endpoints("row2")?.map(row => row.fact), ["b", "r"]);
	const full = snapshot(t, staged([[b], [a], [receipt("r")], [request("i")]], [...links, edge("continues", "a", "i")])).store;
	assert.equal(full.operations()?.total, 1);
	assert.equal(full.projection()?.operations[0]?.anchor, "i");
	assert.equal(full.statistics()?.modes.poll, 2);
});

test("M2 G20 两条明确报告不同尝试的回执不跨端拼接，返回单位不改变判断", t => {
	const job: TFact = { id: "first", role: "execution", lifecycle: "ended", unit: "command", evidence: [0] };
	const failed = { ...receipt("r1"), stage: "partial" as const, finalForRequest: false,
		result: { outcome: "failed" as const, output: "first_report" } };
	const { store } = snapshot(t, staged([[request("call")], [job], [{ ...job, id: "last" }], [failed], [receipt("r2")]], [
		edge("executes", "first", "call"), edge("executes", "last", "call"),
		edge("respondsTo", "r1", "call"), edge("respondsTo", "r2", "call"),
		edge("reports", "r1", "first"), edge("reports", "r2", "last"),
	]));
	for (const unit of ["operation", "entity", "execution"] as const) {
		assert.equal(store.operations({ q: "status:failed output:success_value", unit })?.total, 0);
		assert.equal(store.operations({ q: "status:failed output:first_report", unit })?.total, 1);
	}
});

test("M2 G12/G17 同名实体与事实的诊断隔离，时序包含纯消息并按载体时点入窗", t => {
	const trace = staged([[request("row1")], [request("row0")], []], []);
	for (const [i, row] of trace.entities.entries()) {
		row.message = { speaker: i === 1 ? "user" : "assistant", stage: "unknown" };
		row.start = row.id === "row0" ? 2 : 50;
	}
	trace.relations.push({ ...edge("sameAs", "row0", "row1"),
		from: { type: "entity", id: "row0" }, to: { type: "entity", id: "row1" } });
	const { store } = snapshot(t, trace);
	assert.equal(store.projection()?.graph.diagnostics[0]?.code, "identity.messageConflict");
	assert.ok(store.projection()?.operations.every(op => !op.diagnostics.length));
	assert.equal(store.operations({ unit: "entity" })?.total, 3);
	const window = { clock: "unix", start: 0, end: 10 };
	const page = store.operations({ unit: "entity", window })!;
	assert.equal(page.total, store.statistics({ window })?.entities);
	assert.deepEqual(page.items.map(item => item.id), ["row0"]);
	assert.equal(store.operations({ window })?.total, 0);
});

test("M2 G13 多来源或原单位的上报时间不能跨页混排", t => {
	const rows = ["runtime", "host", "runtime"].map((source, i) => {
		const unit = i === 0 ? "s" : "ms";
		const ms = [2000, 1100, 405][i]!;
		return [{ ...request("i" + i), reported: [{ source, unit, value: i === 0 ? 2 : ms, ms }] }];
	});
	const { store } = snapshot(t, staged(rows, []));
	const sort = "reportedDuration";
	assert.throws(() => store.operations({ sort, limit: 1 }), { code: "query.reportedOrigin" });
	assert.throws(() => store.operations({ sort, reportedSource: "runtime" }), { code: "query.reportedOrigin" });
	assert.deepEqual(store.operations({ sort, reportedSource: "runtime", reportedUnit: "ms" })?.items.map(row => row.sortMs),
		[405, undefined, undefined]);
});

test("M2 G11 文件状态与读数默认排除失效尾段，协议表可单独回查历史", async t => {
	const trace = staged([[request("live")], [request("old")], [request("after")]], []);
	trace.actors.push({ id: "review-agent", name: "Review" });
	trace.artifacts.push({ id: "file", path: "src/demo.ts" });
	for (const row of trace.entities) {
		row.actor = "review-agent";
		if (row.id === "row1") row.scope.history = "superseded";
		if (row.id === "row2") continue;
		trace.revisions.push({ id: "v" + row.sequence, entity: row.id, artifact: "file", kind: "change", active: row.sequence === 0 });
		trace.measurements.push({ id: "m" + row.sequence, subject: row.id, scope: "thread", metric: "tokens", unit: "token",
			mode: "delta", value: row.sequence + 1, deduplicationKey: "read", sourceOrder: row.sequence });
	}
	const { store, view } = snapshot(t, trace);
	assert.equal((await store.page("agent:review input:foo.ts", 0, 10)).total, 2);
	assert.equal(store.operations({ q: "agent:other input:foo.ts" })?.total, 0);
	assert.deepEqual(store.summary().revisions.map(row => row.id), ["v0"]);
	assert.deepEqual(store.summary().measurements.map(row => row.value), [1]);
	assert.deepEqual(store.state(store.entity("row2")!, false).latestFileVersions.map(file => file.version), ["v0"]);
	assert.equal((await view.page("revisions", 0, 10)).length, 2);
	assert.equal((await view.page("measurements", 0, 10)).length, 2);
	assert.equal(store.statistics({ history: ["superseded"] })?.files.revisions[0]?.id, "v1");
	assert.equal(store.statistics({ history: ["superseded"] })?.measurements[0]?.sum, 2);
});
