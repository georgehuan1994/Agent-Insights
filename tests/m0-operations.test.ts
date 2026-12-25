import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTrace, merge, readPluginFiles } from "@agent-insights/testing";
import { operationOutline } from "../apps/workbench/event-search.js";
import { axisFor } from "../apps/workbench/timeline-data.js";
import { identity } from "../packages/engine/index-store.js";
import { decoder as codex } from "../plugins/codex/index.js";
import { codexRead } from "./fixtures/m0/codex.js";
import { historyTrace, link, receiptTrace, sampleTrace, scriptTrace } from "./fixtures/m0/trace.js";
import { publishFixture } from "./m0-replay.js";

test("M0 合成来源 · 限定临时根并在不同回放之间隔离文件", async () => {
	for (const path of ["/absolute", "../outside", "folder/../../outside", "D:/absolute", "folder\\file"]) {
		await assert.rejects(readPluginFiles(codex, { [path]: "demo" }), /根内相对路径/);
	}
	assert.equal((await readPluginFiles(codex, codexRead)).sessions.length, 1);
	assert.equal((await readPluginFiles(codex, {})).sessions.length, 0);
});

test("M0 G02 · 同一请求多个分片并重复送达终回执时，基线无法建立唯一 peer", async t => {
	const trace = receiptTrace(false);
	const { rows, page, store } = await publishFixture(t, trace);

	// 同一回执身份有两个证据位置，V3 应保留三份交付和一份主结果
	assert.deepEqual(store.matches(store.keys("end")).sort(), ["copy", "end"]);
	assert.equal(rows.filter(row => row.companions?.[0]).length, 0);
	assert.equal((await page("type:tool.result")).total, 4);
	assert.equal((await page("input:demo output:done")).total, 0);
	assert.equal(operationOutline(rows, new Set(), new Set()).length, 5);
});

test("M0 G03 · 两个不同终回执相互矛盾，基线只展示各端状态", async t => {
	const { page, rows, store } = await publishFixture(t, receiptTrace(true));
	assert.deepEqual(rows.map(row => row.outcome), [undefined, "success", "failed"]);
	assert.equal(rows[0]!.companions?.[0], undefined);
	assert.deepEqual((await page("status:failed")).items.map(row => row.id), ["no"]);

	// V3 必须同时给出冲突诊断，不按最后一个结果计算请求成败与耗时
	assert.equal(store.summary().diagnostics.length, 0);
	assert.equal((await page("status:conflict")).total, 0);
});

test("M0 G04 · 权限批准和工具终回执落在不同时间，拒绝没有执行证据", async t => {
	// 现有 SDK 的 permission 事件单独表示许可决定，不能把许可时刻作为工具终点
	const trace = sampleTrace([
		{ id: "first", kind: "tool", start: 100 },
		{ id: "approved", kind: "permission", start: 102, outcome: "success" },
		{ id: "failure", kind: "tool.result", start: 120, outcome: "failed" },
		{ id: "second", kind: "tool", start: 130, attributes: { input: "blocked.ts" } },
		{ id: "denied", kind: "permission", start: 135, outcome: "denied" },
	], [link("first", "approved"), link("failure", "first", "respondsTo"), link("second", "denied")]);
	const { rows, page, store } = await publishFixture(t, trace);
	const requests = rows.filter(row => row.kind === "tool");
	assert.deepEqual(requests.map(row => row.companions?.[0]), ["failure", undefined]);
	assert.deepEqual((await page("status:denied")).items.map(row => row.id), ["denied"]);
	assert.equal(store.summary().revisions.length, 0);

	// V3 的主通道跨度为 20 ms，当前只有两个端点时筛选无法计算该跨度
	assert.equal(store.entity("failure")!.start! - requests[0]!.start!, 20);
	assert.equal((await page("duration:20ms")).total, 0);
});

test("M0 G05 · 外层脚本的两条已确认执行，分别有无独立子请求", async t => {
	for (const nested of [false, true]) {
		const { rows, store, page } = await publishFixture(t, scriptTrace(nested));
		const executions = store.summary().relations.filter(edge => edge.kind === "executes");
		assert.deepEqual(executions.map(edge => edge.to), nested ? ["left-request", "right-request"] : ["script", "script"]);
		assert.equal((await page("type:tool")).total, nested ? 3 : 1);
		assert.equal((await page("type:command")).total, 2);

		// V3 的根操作均为一个，显式子请求只改变请求数，不增加命令尝试
		assert.equal(operationOutline(rows, new Set(), new Set()).length, nested ? 5 : 3);
	}
});

test("M0 G06 · 轮询、进程终态与非空输入分别关联，现有清单按每次提交展开", async t => {
	for (const sendInput of [false, true]) {
		// 此处提供明确代际，与 Codex 原生只有句柄的反例分开
		const trace = sampleTrace([
			{ id: "start", kind: "tool", start: 1 },
			{ id: "accepted", kind: "tool.result", start: 2, attributes: { output: "accepted" } },
			{ id: "job", kind: "command", type: "span", start: 1, end: 90, outcome: "failed", attributes: { generation: 2 } },
		], [link("accepted", "start", "respondsTo"), link("job", "start", "executes")]);

		// 同一份最终报告既响应查询又说明进程失败，最后一次轮询本身成功
		for (const id of sendInput ? ["p1", "input", "p2", "p3"] : ["p1", "p2", "p3"]) {
			const result = id + "-result";
			const batch = sampleTrace([
				{ id, kind: "tool", attributes: { input: id === "input" ? "y" : "", generation: 2 } },
				{ id: result, kind: "tool.result", outcome: "success", attributes: { output: id === "p3" ? "exit 2" : "running" } },
			], [link(result, id, "respondsTo"), link(id, "job", "continues")]);
			for (const row of batch.entities) {
				row.sequence += trace.entities.length;
				row.evidence[0]!.line = row.sequence + 1;
			}
			merge(trace, batch);
		}
		trace.relations.push(link("p3-result", "job", "reports"));
		const { rows, page } = await publishFixture(t, trace);
		assert.deepEqual((await page("status:failed")).items.map(row => row.id), ["job"]);
		assert.deepEqual((await page("output:exit")).items.map(row => row.id), ["p3-result"]);
		assert.equal((await page("type:tool.result")).total, sendInput ? 5 : 4);
		assert.equal(operationOutline(rows, new Set(), new Set()).length, sendInput ? 6 : 5);
	}
});

test("M0 G07 · 两次内部尝试与两次独立同文提交保留不同证据", async t => {
	const trace = sampleTrace([
		{ id: "run", kind: "tool" },
		{ id: "failed", kind: "command", outcome: "failed" },
		{ id: "passed", kind: "command", outcome: "success" },
		{ id: "again-a", kind: "tool", attributes: { input: "same" } },
		{ id: "again-b", kind: "tool", attributes: { input: "same" } },
	], [link("failed", "run", "executes"), link("passed", "run", "executes"), link("passed", "failed", "retries")]);
	const { store, page } = await publishFixture(t, trace);
	assert.deepEqual((await page("input:same")).items.map(row => row.id), ["again-a", "again-b"]);
	assert.deepEqual(store.summary().relations.filter(edge => edge.kind === "retries"), [link("passed", "failed", "retries")]);
	assert.equal((await page("type:command")).total, 2);
});

test("M0 G09 · 跨批次同键阶段和晚到冲突对象都进入候选，筛选不改变原始键集合", async t => {
	const key = { namespace: "sample.process", scope: "stream-1", value: "42" };
	const trace = sampleTrace([
		{ id: "begin", kind: "started", keys: [key], attributes: { instance: "one" } },
		{ id: "end", kind: "ended", keys: [key], attributes: { instance: "one" } },
		{ id: "other", kind: "started", keys: [key], attributes: { instance: "two" } },
		{ id: "card", kind: "card", type: "observation", attributes: { process: key.value } },
		{ id: "elsewhere", kind: "started", keys: [{ ...key, scope: "stream-2" }] },
	]);

	// 先收到结束再收到开始，V3 应先折叠阶段再判断候选是否唯一
	const batches = emptyTrace();
	for (const n of [3, 1, 4, 0]) merge(batches, { entities: [trace.entities[n]!] });
	const initial = await publishFixture(t, batches);
	assert.deepEqual(initial.store.matches([identity(key)]).sort(), ["begin", "end"]);

	merge(batches, { entities: [trace.entities[2]!] });
	const later = await publishFixture(t, batches);
	assert.equal((await later.page("instance:two")).total, 1);
	assert.deepEqual(later.store.matches([identity(key)]).sort(), ["begin", "end", "other"]);
	assert.deepEqual(initial.store.matches([identity(key)]).sort(), ["begin", "end"]);
});

test("M0 G10 · 一次原生尝试对应宿主的一次实时展示和两次历史重放", async t => {
	const key = { namespace: "sample.task", scope: "run-1", value: "task-1" };
	const native = sampleTrace([{ id: "job", kind: "command", keys: [key] }]);
	const host = sampleTrace((["live", "replay", "replay"] as const).map((phase, index) => ({
		id: "card-" + index, kind: "card", type: "observation", phase, keys: [key],
	})));
	const original = await publishFixture(t, native);
	const replay = await publishFixture(t, host);

	// 双向检查源和宿主数量，联合视图才有一份执行和三份观察
	assert.deepEqual(replay.store.matches(original.store.keys("job")).sort(), ["card-0", "card-1", "card-2"]);
	assert.deepEqual(original.store.matches(replay.store.keys("card-1")), ["job"]);
	assert.deepEqual(replay.rows.map(row => row.phase), ["live", "replay", "replay"]);
	assert.equal((await replay.page("type:command")).total, 0);
});

test("M0 G11 · 历史范围只在扩展字段，未筛选的请求、修订和计量均混入副本", async t => {
	const { store, page } = await publishFixture(t, historyTrace());
	assert.equal((await page("type:tool")).total, 7);
	assert.equal(store.summary().revisions.length, 7);
	assert.equal(store.summary().measurements.length, 7);

	// 显式选择当前范围得到 V3 默认的四次请求，主代理单独为三次
	assert.deepEqual((await page("history:current")).items.map(row => row.id), ["a", "b", "new", "child"]);
	assert.equal((await page("history:current agent:main")).total, 3);
	assert.deepEqual((await page("history:inherited")).items.map(row => row.attributes?.origin), ["a", "b"]);
});

test("M0 G13 · 零跨度可筛选，异钟和无时点观察不共享时间坐标", async t => {
	const trace = sampleTrace([
		{ id: "zero", type: "span", kind: "tool", start: 0, end: 0 },
		{ id: "start", kind: "tool", start: 1, clock: "local" },
		{ id: "end", kind: "tool.result", start: 30, clock: "remote" },
		{ id: "untimed", type: "observation", kind: "card" },
	], [link("end", "start", "respondsTo")]);
	const { rows, page } = await publishFixture(t, trace);
	const data = { rows, byId: new Map(rows.map(row => [row.id, row])) };
	assert.deepEqual((await page("duration:0ms")).items.map(row => row.id), ["zero"]);
	assert.equal((await page("duration:29ms")).total, 0);
	assert.equal(data.byId.get("start")?.companions?.[0], "end");
	assert.deepEqual([...axisFor(data, "local").points.keys()], ["start"]);
	assert.deepEqual([...axisFor(data, "remote").points.keys()], ["end"]);
	assert.equal(axisFor(data, "sequence").points.size, 4);
});

test("M0 G14 · 三个目标只修改两份文件，基线与回退快照也以 file 进入清单", async t => {
	const trace = sampleTrace([
		{ id: "base", kind: "file", attributes: { stage: "baseline" } },
		{ id: "patch", kind: "tool", attributes: { input: ["one.ts", "two.ts", "three.ts"] } },
		{ id: "change", kind: "file", attributes: { stage: "change" } },
		{ id: "snapshot", kind: "file", attributes: { stage: "snapshot" } },
	], [link("patch", "change", "produces")]);
	trace.artifacts = ["one.ts", "two.ts"].map(path => ({ id: path, path }));
	trace.revisions = [
		{ id: "base-1", artifact: "one.ts", entity: "base", after: "", epoch: 0 },
		{ id: "edit-1", artifact: "one.ts", entity: "change", before: "", after: "one", epoch: 1, active: false },
		{ id: "edit-2", artifact: "two.ts", entity: "change", after: "two", epoch: 1, active: true },
		{ id: "reset-1", artifact: "one.ts", entity: "snapshot", after: "", epoch: 2, active: true },
	];
	const { store, rows, page } = await publishFixture(t, trace);

	// V3 可从修订核实两次历史修改，其中一次已失效，空内容与缺少旧内容需保留区别
	assert.equal((await page("input:three.ts")).total, 1);
	assert.equal((await page("file:three.ts")).total, 0);
	assert.equal(operationOutline(rows, new Set(), new Set()).length, 4);
	assert.deepEqual(store.summary().revisions.filter(row => row.entity === "change").map(row => row.active), [false, true]);
	assert.equal(store.revision("edit-1")?.before, "");
	assert.equal(store.revision("edit-2")?.before, undefined);
	assert.equal(store.revision("reset-1")?.after, "");
});

test("M0 G16 · 原先随插件 ID 改变的联合命中改由确认响应决定，内联和推断单独对照", async t => {
	const call = { id: "call", kind: "tool", attributes: { input: "foo.ts" } };
	const result = { id: "result", kind: "tool.result", attributes: { output: "success_value" } };
	const trace = sampleTrace([call, result], [link(result.id, call.id, "respondsTo")]);
	const query = "input:foo.ts output:success_value";
	const confirmed = await publishFixture(t, trace);
	const ownership = await publishFixture(t, sampleTrace([call, result], [link(call.id, result.id)]));
	assert.deepEqual((await confirmed.page(query)).items.map(row => row.id), ["call", "result"]);
	assert.equal((await ownership.page(query)).total, 0);
	assert.deepEqual(confirmed.rows.map(row => row.companions?.[0]), ["result", "call"]);
	assert.deepEqual(ownership.rows.map(row => row.companions?.[0]), [undefined, undefined]);

	// 内联响应可独立命中。V3 中明确分离的请求和响应也应命中一个操作，推断关系永远不能跨端拼接
	const inline = await publishFixture(t, sampleTrace([{ ...call, attributes: { ...call.attributes, ...result.attributes } }]));
	const inferred = await publishFixture(t, sampleTrace([call, result], [link("result", "call", "respondsTo", "inferred")]));
	assert.deepEqual((await inline.page(query)).items.map(row => row.id), ["call"]);
	assert.equal((await inferred.page(query)).total, 0);
});

test("M0 G17 · 窗口外的终回执可从全局索引定位，当前清单只合并窗口内进度", async t => {
	const trace = sampleTrace([
		{ id: "first", kind: "tool", start: 0 },
		{ id: "second", kind: "tool", start: 1 },
		{ id: "partial", kind: "tool.result", start: 9, attributes: { final: false } },
		{ id: "terminal", kind: "tool.result", start: 10, attributes: { final: true } },
	], [link("terminal", "first", "respondsTo"), link("partial", "second", "respondsTo")]);
	const { rows } = await publishFixture(t, trace);
	const visible = rows.filter(row => row.start! >= 0 && row.start! < 10);

	// V3 的终回执覆盖率为 1/2，分子来自 first。窗口内只有 partial，不能自动视为终态
	assert.deepEqual(visible.map(row => row.id), ["first", "second", "partial"]);
	assert.deepEqual(visible.slice(0, 2).map(row => row.companions?.[0]), ["terminal", "partial"]);
	assert.deepEqual(operationOutline(visible, new Set(), new Set()).map(item => item.result?.id), [undefined, "partial"]);
	assert.deepEqual(operationOutline(rows, new Set(), new Set()).map(item => item.result?.id), ["terminal", "partial"]);
});

test("M0 G18 · 打乱分批上报顺序会改变同键末值，无键重放仍产生两份读数", async t => {
	const trace = sampleTrace([{ id: "task", kind: "model" }]);
	const base = { metric: "tokens", scope: "run", unit: "token", subject: "task", deduplicationKey: "reading" };
	const delta = { ...base, mode: "delta" as const, value: 5 };
	const first = { ...base, mode: "cumulative" as const, value: 10, evidence: [{ path: "usage.jsonl", line: 1 }] };
	const latest = { ...first, value: 15, evidence: [{ path: "usage.jsonl", line: 2 }] };

	// 第二行是原始更正，基线按送达顺序取值，V3 需按来源顺序保留 15
	for (const [order, value] of [[[first, latest], 15], [[latest, first], 10]] as const) {
		const batched = structuredClone(trace);
		for (const reading of order) merge(batched, { measurements: [delta, reading] });
		const { store } = await publishFixture(t, batched);
		assert.deepEqual(store.summary().measurements.map(item => [item.mode, item.value]), [["delta", 5], ["cumulative", value]]);
	}

	const unkeyed = { ...delta, deduplicationKey: undefined, evidence: [{ path: "usage.jsonl", line: 3 }] };
	trace.measurements = [unkeyed, unkeyed];
	const { store } = await publishFixture(t, trace);
	assert.equal(store.summary().measurements.length, 2);
});

test("M0 G20 · 同一父请求内的跨端搜索不能借用另一子请求或另一次尝试的结果", async t => {
	const trace = sampleTrace([
		{ id: "parent", kind: "tool" },
		{ id: "a", kind: "tool", attributes: { input: "alpha" } },
		{ id: "b", kind: "tool", attributes: { input: "beta" } },
		{ id: "b-out", kind: "tool.result", attributes: { output: "broken" }, outcome: "failed" },
		{ id: "a-out", kind: "tool.result", attributes: { output: "passed" }, outcome: "success" },
		{ id: "try-1", kind: "command", attributes: { input: "first", output: "error" }, outcome: "failed" },
		{ id: "try-2", kind: "command", attributes: { input: "last", output: "ok" }, outcome: "success" },
	], [
		link("parent", "a"), link("parent", "b"), link("a-out", "a", "respondsTo"), link("b-out", "b", "respondsTo"),
		link("try-1", "a", "executes"), link("try-2", "a", "executes"), link("try-2", "try-1", "retries"),
	]);
	const { page } = await publishFixture(t, trace);
	assert.deepEqual((await page("input:beta output:broken")).items.map(row => row.id), ["b", "b-out"]);
	assert.deepEqual((await page("status:failed")).items.map(row => row.id), ["b-out", "try-1"]);
	assert.equal((await page("input:alpha output:broken")).total, 0);
	assert.equal((await page("input:last output:error")).total, 0);
});
