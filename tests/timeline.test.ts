import { pluginManifest } from "../packages/engine/snapshot.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import { conversation } from "../apps/workbench/conversation.ts";
import { buckets, layout } from "../apps/workbench/flame/layout.ts";
import { summarize } from "../apps/workbench/measurements.ts";
import { axisFor, tracks } from "../apps/workbench/timeline-data.ts";
import { IndexStore } from "../packages/engine/index-store.ts";
import { publishSnapshot } from "../packages/engine/snapshot.ts";
import { TraceStage } from "../packages/engine/staging.ts";
import type { IOverview, IRow, IRowEndpoint } from "../packages/engine/protocol.ts";
import claude from "../plugins/claude-code/index.ts";
import timed from "./fixtures/workbench/timeline.ts";

/**
 * 用合成记录构造与工作台相同的摘要索引
 * @param rows 按来源顺序排列的活动
 * @param parent 已排除歧义与环的包含关系，键为子活动
 * @param summary 可选的计量和执行者信息
 */
function snapshot(rows: IRow[], parent = new Map<string, string>(), summary: Partial<IOverview> = {}) {
	const byId = new Map(rows.map(row => [row.id, row]));
	const info: IOverview = { actors: [], artifacts: [], relations: [], revisions: [], measurements: [], diagnostics: [], ...summary };
	return { rows, byId, parent, info, chat: conversation(rows, byId, parent) };
}

/**
 * 构造带独立定位标识的活动摘要
 * @param id 快照内唯一标识
 * @param kind 业务类别
 * @param start 同一时钟内的起点，缺失表示只在顺序轴可见
 * @param end 终点，省略时为点事件
 */
function activity(id: string, kind: string, start?: number, end?: number): IRow {
	return { id, title: id, anchor: id, sequence: 1, type: end === undefined ? "event" : "span", kind, start, end };
}

/**
 * 为合成图表生成一个可以单独核验和选择的事实
 * @param fact 局部事实 ID
 * @param role 端点角色
 * @param ms 真实时点，省略表示无来源时钟
 * @param extra 端点关联、动作或执行时间
 */
function endpoint(fact: string, role: IRowEndpoint["role"], ms?: number, extra: Partial<IRowEndpoint> = {}): IRowEndpoint {
	return { entity: fact, fact, canonical: fact, role, anchor: role === "invocation", operation: "op", evidence: [0],
		at: ms === undefined ? undefined : { clock: "unix", ms }, ...extra };
}

test("TAA 长会话保留前史和压缩区间，关键片段还原两条指令、混合输出和三次子调用", async t => {
	const { writeClaude } = await import(new URL("../examples/demo/claude.mjs", import.meta.url).href);
	const { withDemoTiming } = await import(new URL("../examples/demo/claude-timing.mjs", import.meta.url).href);
	const demo = withDemoTiming(claude);
	const dir = mkdtempSync(join(tmpdir(), "insights-timeline-"));
	let store: IndexStore | undefined;
	t.after(() => {
		store?.close();
		rmSync(dir, { recursive: true, force: true });
	});
	writeClaude(dir);
	const { sessions } = await readPlugin(demo, dir);
	const entry = sessions.find(item => "raw" in item.label && item.label.raw.includes("TAA 拖影"))?.entries[0];
	assert.ok(entry);
	const { trace } = await readPlugin(demo, dir, { entryId: entry.id });
	assert.ok(trace);
	const file = join(dir, "trace.sqlite");
	publishSnapshot(file, "test", demo, trace, []);
	store = new IndexStore(file);
	const rows = (await store.page("", 0, trace.entities.length)).items;
	const info = store.summary();
	const links = info.relations.filter(link => link.kind === "contains" && link.confidence === "confirmed");
	const data = snapshot(rows, new Map(links.map(link => [link.to, link.from])), info);
	const axis = axisFor(data);
	const result = tracks(data, axis, pluginManifest(claude).contributes);
	const zero = axis.full[0];

	// 轮次结束标记决定输入区间，子代理派发输入单独保留在消息轨
	const prompts = result.find(track => track.visual === "prompt")!.entries;
	assert.equal(prompts.length, 5);
	const excerpt = prompts.at(-2)!.start;
	assert.equal(prompts[0]!.start, zero);
	assert.ok(prompts[2]!.end < excerpt);
	assert.match(prompts.at(-2)!.label!, /先查原因，别改代码/);
	assert.deepEqual(prompts.slice(-2).map(e => [e.start - excerpt, e.end - excerpt]), [[0, 38547], [46047, 83455]]);
	const messages = result.find(track => track.key === "message")!.entries;
	assert.deepEqual(messages.filter(e => e.role === "user").map(e => e.id), prompts.map(e => e.id));
	assert.equal(messages.filter(e => !e.role).length, 2);

	// 主线的 Read 与 CaptureProbe 发生在派发期间，子代理的同名调用只能出现在所属父条内
	const agent = result.find(track => track.visual === "agent")!.entries;
	assert.deepEqual(agent.map(e => [e.label, e.end - e.start]), [["Explore", 17398]]);
	assert.deepEqual(agent[0]!.children!.map(e => [e.label, e.start - excerpt]), [["Grep", 17095], ["Read", 21995], ["Read", 26180]]);
	const files = result.find(track => track.visual === "file")!.entries.filter(e => e.start >= excerpt);
	assert.deepEqual(files.map(e => e.label), ["Grep", "Read", "Read", "Edit"]);
	assert.ok(files.every(e => e.result && axis.targets.get(e.result.id)?.endpoint?.respondsTo === axis.targets.get(e.id)?.endpoint?.canonical &&
		e.result.start === e.end));
	const commands = result.find(track => track.visual === "command")!.entries.filter(e => e.start >= excerpt);
	assert.deepEqual(commands.map(e => e.label), ["CaptureProbe", "python3", "ctest", "ctest", "git diff"]);
	assert.deepEqual(commands.filter(e => e.label === "ctest").map(e => e.outcome), ["failed", "success"]);
	assert.equal(result.find(track => track.key === "ext.agents")?.title, "Subagent log");
	const chart = layout({ tracks: result, full: axis.full, sequence: false });
	const child = agent[0]!.children![0]!;
	assert.equal(chart.locations.get(child.id)?.root.id, agent[0]!.id);
	assert.equal(chart.locations.get(child.result!.id)?.root.id, agent[0]!.id);
	assert.deepEqual(new Set(chart.locations.keys()), new Set(axis.points.keys()));

	// 同一时刻的编辑和模型输出分别可定位，合并区间后主线与子代理的和保持不变
	const tokens = result.find(track => track.visual === "output")!;
	assert.equal(tokens.title, "输出 Token");
	const output = tokens.entries;
	assert.equal(output.filter(e => e.start >= excerpt).length, 14);
	assert.equal(files.at(-1)!.start - excerpt, 65047);
	assert.equal(output.find(e => e.start === files.at(-1)!.start)?.value, 290);
	const { result: groups } = buckets(output, axis.full, 10000);
	const generated = info.measurements.filter(m => m.metric === "tokens.output").reduce((sum, m) => sum + m.value, 0);
	assert.equal(groups.reduce((sum, g) => sum + g.main + g.child, 0), generated);
	assert.equal(groups.reduce((sum, g) => sum + g.child, 0), 289);

	// Claude 已把缓存读写计入输入，同一响应在两轨保留相同的活动、时刻与代理归属
	const input = result.find(track => track.visual === "input")!;
	assert.equal(input.title, "输入 Token");
	assert.deepEqual(input.entries.map(e => [e.id, e.start, e.child]), output.map(e => [e.id, e.start, e.child]));
	assert.equal(input.entries[0]!.cached, 0);
	assert.ok(input.entries[0]!.created! > 0);
	const reported = info.measurements.filter(m => m.metric === "tokens.input").reduce((sum, m) => sum + m.value, 0);
	assert.equal(buckets(input.entries, axis.full, 10000).result.reduce((sum, g) => sum + g.main + g.child, 0), reported);

	// 仅取节选仍继承已有占用和累计消耗，抓帧输出大于偏移量短回执，子代理单独计量
	const main = input.entries.filter(e => !e.child && e.start >= excerpt).map(e => e.value!);
	assert.equal(main.length, 10);
	assert.ok(main[3]! - main[2]! > 10000 && main[4]! - main[3]! < 300);
	assert.ok(main[8]! > main[7]! && main[9]! > main[8]!);
	const children = input.entries.filter(e => e.child).map(e => e.value!);
	assert.equal(children.length, 4);
	assert.ok(children.every((value, i) => value < main[0]! && (!i || value > children[i - 1]!)));
	const series = store.timeline({ tokenView: "series", start: excerpt, end: axis.full[1], tokensOnly: true }, 1000).tokens!;
	assert.ok(series.contexts[0]!.at < excerpt);
	assert.equal(series.base.total, [...input.entries, ...output].filter(e => e.start < excerpt).reduce((sum, e) => sum + e.value!, 0));
	assert.equal(series.compactions.length, 1);
	const mark = series.compactions[0]!;
	assert.ok(commands[2]!.end < mark.start && mark.end < files.at(-1)!.start);
	assert.deepEqual([mark.stage, mark.end - mark.start, mark.duration], ["interval", 6400, 6400]);
	assert.ok(mark.before! > main[5]! && mark.after! < main[5]! && mark.after === main[6]);
	assert.deepEqual(series.contexts.filter(p => p.quality === "measured").map(p => [p.at, p.value]), [[mark.end, mark.after]]);

	// 检查点上报的窗口读数不计为新增消耗，也不会清零此前已发生的模型用量
	const total = store.timeline({ tokenView: "probe", tokensOnly: true, at: axis.full[1] }, 1).tokens!.probe!;
	assert.equal(total.total, reported + generated);
});

test("并行读取按各自的回执时刻标记末端，顺序轴保留逆序到达的独立结果", () => {
	// 同名工具同时发起，先发出的调用最后返回，上报耗时不参与计算末端
	const data = snapshot([
		{ ...activity("first", "tool", 1, 9), title: "Read", duration: 3, endpoints: [endpoint("first", "invocation", 1, { durationMs: 8 })] },
		{ ...activity("second", "tool", 1, 6), title: "Read", endpoints: [endpoint("second", "invocation", 1, { durationMs: 5 })] },
		{ ...activity("early", "tool.result", 6), endpoints: [endpoint("early", "receipt", 6, { outcome: "failed", terminal: true, respondsTo: "second" })] },
		{ ...activity("last", "tool.result", 9), endpoints: [endpoint("last", "receipt", 9, { outcome: "success", terminal: true, respondsTo: "first" })] },
	]);
	const axis = axisFor(data);
	const projected = tracks(data, axis);
	assert.deepEqual(projected.flatMap(t => t.entries.map(e => [e.id, e.result?.id, e.result?.start])), [["first", "last", 9], ["second", "early", 6]]);
	const chart = layout({ tracks: projected, full: axis.full, sequence: false });
	assert.equal(chart.rows[0]!.error, true);
	assert.equal(chart.locations.get("early")?.level, 1);
	assert.equal(chart.locations.get("early")?.root.id, "second");
	assert.equal(chart.locations.get("early")?.entry.start, 6);
	assert.equal(chart.locations.get("last")?.entry.outcome, "success");
	assert.deepEqual(chart.order.map(e => e.id), ["first", "last", "second", "early"]);

	// 切换顺序轴时双方按来源顺序占位，不把回执定位到对应调用的序号
	const sequence = axisFor(data, "sequence");
	const entries = tracks(data, sequence).flatMap(t => t.entries).sort((a, b) => a.start - b.start);
	assert.deepEqual(entries.map(e => [e.id, e.start]), [["first", 1], ["second", 2], ["early", 3], ["last", 4]]);
	assert.ok(entries.every(e => !e.result && e.start === e.end));
});

test("时间窗索引按事实时钟、参与者及历史分层，不加载完整投影", t => {
	const dir = mkdtempSync(join(tmpdir(), "ainsights-clock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
	const path = join(dir, "trace.sqlite");
	const stage = new TraceStage(timed, new AbortController().signal);
	stage.append({ actors: [{ id: "host", name: "Host", role: "system" }, { id: "agent", name: "Agent", role: "assistant" }] });
	for (const [i, history] of (["current", "current", "inherited", "superseded"] as const).entries()) {
		const clock = history === "current" ? "worker" : "other";
		stage.append({ entities: [{
			id: "row" + i, type: "event", sequence: i, kind: "sample", actor: i === 1 ? "agent" : "host",
			scope: { stream: "main", segment: "log", history },
			evidence: [{ root: "default", path: "data", resourceVersion: "v1", line: i + 1 }],
			facts: [{ id: "f" + i, role: "execution", unit: "command", lifecycle: "ended", evidence: [0],
				start: { clock, ms: 100 * i }, end: { clock, ms: 100 * i + 50 } }],
		}] });
	}
	publishSnapshot(path, "timed", timed, stage.finish(), []);
	const store = new IndexStore(path);
	try {
		const guard = t.mock.method(store, "projection", () => assert.fail("禁止重建投影"));
		const current = store.timeline({}, 10);
		assert.deepEqual(current.clocks, ["worker", "sequence"]);
		assert.deepEqual([current.start, current.end], [0, 150]);
		assert.deepEqual(store.timeline({ clock: "worker", start: 105, end: 106 }, 10).items.map(row => row.id), ["row1"]);
		assert.deepEqual(store.timeline({ actor: "agent", entity: "row2" }, 10).items.map(row => row.id), ["row1"]);
		assert.deepEqual(store.timeline({ history: "inherited" }, 10).items.map(row => row.id), ["row2"]);
		assert.equal(store.timeline({ history: "all", clock: "sequence" }, 10).items.length, 4);
		assert.equal(guard.mock.callCount(), 0);
	} finally {
		store.close();
	}
});

test("同一载体的请求、分片、终回执与独立执行分轨，按事实和证据精确反查", () => {
	const response = { entity: "shared", respondsTo: "request" };
	const action = "command.run";
	const data = snapshot([{ ...activity("shared", "sample"), endpoints: [
		endpoint("reply", "receipt", 100, { ...response, terminal: true, evidence: [2] }),
		endpoint("request", "invocation", 10, { entity: "shared", action, durationMs: 90 }),
		endpoint("part", "receipt", 45, { ...response, evidence: [1] }),
		endpoint("exec", "execution", undefined, { entity: "shared", action, start: { ms: 20, clock: "unix" }, end: { ms: 80, clock: "unix" } }),
		endpoint("unknown", "receipt", undefined, response),
	] }]);
	const axis = axisFor(data);
	const result = tracks(data, axis);
	const call = result.find(track => track.key === "command")!.entries[0]!;
	const execution = result.find(track => track.key === "execution.command")!.entries[0]!;
	assert.deepEqual([call.start, call.end, execution.start, execution.end], [10, 100, 20, 80]);
	assert.equal(axis.targets.get(call.id)?.endpoint?.fact, "request");
	assert.equal(axis.targets.get(call.result!.id)?.endpoint?.fact, "reply");
	assert.deepEqual(axis.targets.get(call.result!.id)?.endpoint?.evidence, [2]);
	assert.deepEqual(call.markers?.map(marker => [marker.start, axis.targets.get(marker.id)?.endpoint?.fact]), [[45, "part"]]);
	assert.equal(axis.facts.has("unknown"), false);
	assert.equal(axisFor(data, "sequence").targets.size, 1);
	const chart = layout({ tracks: result, full: axis.full, sequence: false });
	assert.equal(chart.locations.get(axis.facts.get("part")!)?.root.id, call.id);
	assert.equal(chart.locations.get(axis.facts.get("exec")!)?.root.id, execution.id);
});

test("同一尝试的开始与结束只绘制一个跨度，两份原始阶段均可选择", () => {
	const stage = { start: { clock: "worker", ms: 10 }, end: { clock: "worker", ms: 70 }, canonical: "open", action: "command.run" };
	const data = snapshot([
		{ ...activity("close", "command"), endpoints: [endpoint("close", "execution", undefined, { ...stage, lifecycle: "ended" })] },
		{ ...activity("open", "command"), endpoints: [endpoint("open", "execution", undefined, { ...stage, lifecycle: "started" })] },
	]);
	const axis = axisFor(data);
	const attempt = tracks(data, axis).flatMap(track => track.entries);
	assert.deepEqual(attempt.map(item => [item.id, item.start, item.end]), [["open", 10, 70]]);
	assert.deepEqual(attempt[0]!.markers?.map(item => [item.id, item.start, item.end]), [["close", 70, 70]]);
});

test("不从卡片耗时或载体时间推算回执，异钟执行分别保留起止时点", () => {
	const data = snapshot([
		{ ...activity("job", "command"), endpoints: [endpoint("job", "execution", undefined, {
			start: { clock: "host", ms: 100 }, end: { clock: "worker", ms: 45 },
		})] },
		{ ...activity("card", "command", 4), duration: 1000, endpoints: [endpoint("card", "observation")] },
		{ ...activity("late", "tool.result", 5), endpoints: [endpoint("late", "receipt", undefined, { respondsTo: "request", terminal: true })] },
	]);
	assert.deepEqual(axisFor(data, "host").points.get("job"), [100, 100]);
	assert.deepEqual(axisFor(data, "worker").points.get("job"), [45, 45]);
	const axis = axisFor(data, "unix");
	assert.deepEqual(axis.points.get("card"), [4, 4]);
	assert.equal(axis.facts.has("late"), false);
	assert.ok(axis.targets.has("late"));
});

test("仅有载体时点和类型不能把回执画在执行条上", () => {
	const call = activity("call", "tool", 1, 4);
	const reply = activity("reply", "tool.result", 4);

	// 时钟冲突、单向引用、上报耗时推算、时间错位和后台启动都不能丢失独立记录
	for (const rows of [
		[call, { ...reply, clock: "other" }],
		[call, reply],
		[{ ...call, end: undefined, duration: 3 }, reply],
		[{ ...call, end: 3 }, reply],
		[{ ...call, start: 4 }, reply],
		[{ ...call, start: 5 }, reply],
		[{ ...call, outcome: "pending" as const }, reply],
	]) {
		const data = snapshot(rows);
		const entries = axisFor(data).clocks.filter(clock => clock !== "sequence")
			.flatMap(clock => tracks(data, axisFor(data, clock)).flatMap(t => t.entries));
		assert.deepEqual(entries.map(e => e.id).sort(), ["call", "reply"]);
		assert.ok(entries.every(e => !e.result));
	}
});

test("并行派发、晚写入的上级和递归派发仅收纳同钟同范围内确认的调用", () => {
	// 两条并行派发同名且起点相同，按时间或显示名归属都会吞掉另一条派发的命令
	const rows = [
		activity("nestedRead", "tool", 3, 4), activity("nested", "agent", 2, 5),
		{ ...activity("other", "agent", 0, 8), title: "Explore" }, { ...activity("outer", "agent", 0, 10), title: "Explore" },
		activity("check", "command", 2, 7), activity("early", "tool", 1, 2),
		activity("late", "tool", 9, 12), activity("unrelated", "tool", 3, 4),
		activity("reply", "tool.result", 7), activity("missing", "agent"),
		activity("untimedParent", "command", 2, 7), { ...activity("independent", "tool", 2, 3), clock: "other" },
		{ ...activity("notice", "tool", 4, 6), title: "SendMessage", attributes: { track: "agent" } },
	];
	const parent = new Map([["nestedRead", "nested"], ["nested", "outer"], ["early", "outer"], ["check", "other"],
		["late", "outer"], ["reply", "check"], ["untimedParent", "missing"], ["independent", "outer"]]);
	const data = snapshot(rows, parent);
	const axis = axisFor(data);
	const result = tracks(data, axis);
	const agents = result.find(t => t.visual === "agent")!.entries;
	assert.deepEqual(agents.map(e => [e.id, e.label]), [["outer", "Explore"], ["other", "Explore"]]);
	assert.deepEqual(agents[0]!.children!.map(e => e.id), ["early", "nested"]);
	assert.deepEqual(agents[0]!.children![1]!.children!.map(e => e.id), ["nestedRead"]);
	assert.deepEqual(agents[1]!.children!.map(e => e.id), ["check"]);
	const visible = new Set(result.flatMap(track => track.entries.map(e => e.id)));
	assert.deepEqual(visible, new Set(["outer", "other", "late", "unrelated", "reply", "untimedParent", "notice"]));
	assert.deepEqual(tracks(data, axisFor(data, "other")).flatMap(track => track.entries.map(e => e.id)), ["independent"]);

	// 无时钟活动必须能够按原序号选择，顺序轴不生成推断的时间段
	const entries = tracks(data, axisFor(data, "sequence")).flatMap(track => track.entries);
	assert.deepEqual(entries.sort((a, b) => a.start - b.start).map(e => e.id), rows.map(row => row.id));
	assert.ok(entries.every(e => e.start === e.end && !e.children));
});

test("只按活动合计已去重的输出增量，保留零值并隔离请求累计、其他指标和不同单位", () => {
	const rows = [activity("main", "model", 10, 40), { ...activity("review", "model", 10), actor: "worker" },
		activity("empty", "model", 25), activity("request", "turn", 30), activity("unknown", "model", 40)];
	const delta = { metric: "tokens.output", unit: "token", mode: "delta" as const, scope: "session", subject: "main", value: 8 };
	const data = snapshot(rows, new Map(), {
		actors: [{ id: "worker", role: "subagent", name: "审查" }],
		measurements: [delta, { ...delta, value: 5 }, { ...delta, subject: "review", value: 3 }, { ...delta, subject: "empty", value: 0 },
			{ ...delta, subject: "request", mode: "cumulative", value: 90 }, { ...delta, mode: "gauge", value: 7 },
			{ ...delta, metric: "tokens.input" }, { ...delta, unit: "byte" }, { ...delta, subject: "missing" }],
	});
	const result = tracks(data, axisFor(data), { tracks: [{ id: "custom", title: "模型增量", type: "counter", metric: "tokens.output" }] });
	const output = result.find(t => t.visual === "output")!;
	assert.equal(output.title, "模型增量");
	assert.deepEqual(output.entries.map(e => [e.id, e.value, e.start, e.end, e.child]), [
		["main", 13, 10, 10, false], ["review", 3, 10, 10, true], ["empty", 0, 25, 25, false]
	]);
	assert.equal(result.find(t => t.visual === "input")!.entries[0]!.value, 8);
	assert.equal(result.filter(t => t.key.startsWith("metric.") && !t.visual).length, 3);

	// 顺序轴按活动序号分桶，同刻的两条读数仍能分别定位
	const sequence = tracks(data, axisFor(data, "sequence")).find(track => track.visual === "output")!;
	assert.deepEqual(sequence.entries.map(e => [e.id, e.start, e.end]), [["main", 1, 1], ["review", 2, 2], ["empty", 3, 3]]);
});

test("时间轴与统计在筛选活动前采用相同的末次读数，零输入与缺失输入可区分", () => {
	// 同一次调用的输入被更新到无时间记录，输出共用调用标识但应独立保留
	const rows = [activity("old", "model", 10), activity("latest", "model")];
	const delta = { metric: "tokens.input", unit: "token", mode: "delta" as const, scope: "session", subject: "old", value: 100, deduplicationKey: "call" };
	const data = snapshot(rows, new Map(), { measurements: [
		delta, { ...delta, subject: "latest", value: 0 }, { ...delta, metric: "tokens.output", value: 3 },
	] });
	const timed = tracks(data, axisFor(data, "unix"));
	assert.equal(timed.some(t => t.visual === "input"), false);
	assert.equal(timed.find(t => t.visual === "output")!.entries[0]!.value, 3);
	assert.deepEqual(summarize(data.info.measurements, undefined, new Set(["old"])).map(g => g.item.metric), ["tokens.output"]);

	// 顺序轴包含无时间活动，真实零值占有自己的位置，可回到上报活动
	const sequence = tracks(data, axisFor(data, "sequence"));
	const input = sequence.find(t => t.key === "metric.tokens.input")!;
	assert.deepEqual(input.entries.map(e => [e.id, e.start, e.end, e.value]), [["latest", 2, 2, 0]]);
	assert.deepEqual(summarize(data.info.measurements).map(g => g.value), [0, 3]);
});

test("输入柱只附上相同活动与统计范围内的缓存增量", () => {
	// 缓存早于输入报告，其他活动、覆盖范围及快照的同名读数均不可作为这次输入的明细
	const rows = [activity("main", "model", 10, 30), activity("other", "model", 10)];
	const cache = { metric: "tokens.cached", unit: "token", mode: "delta" as const, scope: "session", subject: "main", value: 900 };
	const input = { ...cache, metric: "tokens.input", value: 1400 };
	const data = snapshot(rows, new Map(), { measurements: [
		cache, { ...cache, scope: "worker" }, { ...cache, mode: "gauge" }, { ...cache, subject: "other" },
		input, { ...input, value: 100 }, { ...input, subject: "other" }, { ...input, subject: "other", scope: "worker" },
	] });
	const result = tracks(data, axisFor(data), { tracks: [{ id: "in", title: "请求输入量", type: "counter", metric: "tokens.input" }] });
	const samples = result.find(t => t.visual === "input")!;
	assert.equal(samples.title, "请求输入量");
	assert.deepEqual(samples.entries.map(e => [e.id, e.start, e.end, e.value, e.cached, e.created]), [
		["main", 10, 10, 1500, 900, undefined], ["other", 10, 10, 2800, undefined, undefined],
	]);
	assert.equal(result.some(t => t.visual === "output"), false);
});

test("请求累计、其他累计、快照、估算及不允许求和的读数均不生成增量柱", () => {
	// 同一请求同时有请求合计与线程累计，插件贡献的同名标题不能覆盖计量口径
	for (const direction of ["输入", "输出"]) {
		const metric = direction === "输入" ? "tokens.input" : "tokens.output";
		const total = { metric, unit: "token", mode: "cumulative" as const, scope: "request", subject: "request", value: 8 };
		const data = snapshot([activity("request", "turn", 10)], new Map(), { measurements: [
			total, { ...total, scope: "thread" }, { ...total, mode: "gauge" }, { ...total, mode: "estimate" },
			{ ...total, mode: "delta", unit: "byte" }, { ...total, mode: "delta" },
		] });
		const result = tracks(data, axisFor(data), {
			tracks: [{ id: "custom", type: "counter", title: "用量", metric }],
			metrics: [{ id: metric, title: "用量", mode: "delta", unit: "token", aggregation: "last" }],
		});
		const counters = result.filter(t => t.key.startsWith("metric."));
		assert.ok(counters.every(t => !t.visual));
		assert.deepEqual(counters.map(t => t.title), [
			"请求累计" + direction, "累计" + direction + " Token", direction + "快照", "估算" + direction, direction + " (byte)", direction + " Token",
		]);
	}
});

test("扩展轨道保留命名，原生复制计时字段不会合并提议和观察", () => {
	const timing = { timingSource: "toolInvocationSerialized", timingEntity: "card", track: "model" };
	const data = snapshot([
		{ ...activity("proposal", "copilot.toolCall", 1, 3), attributes: timing, endpoints: [endpoint("p", "proposal", 1)] },
		{ ...activity("mismatch", "copilot.toolCall", 1, 4), attributes: timing, endpoints: [endpoint("p2", "proposal", 1)] },
		{ ...activity("card", "tool", 1, 3), attributes: { toolId: "copilot_readFile", track: "tool" },
			endpoints: [endpoint("card", "observation", 1, { action: "file.read" })] },
		activity("vitest", "command", 2, 5),
	]);
	const axis = axisFor(data);
	const result = tracks(data, axis, { tracks: [{ id: "tests", title: "测试命令", type: "span", kind: "command" }] });
	assert.deepEqual(axis.points.get("proposal"), [1, 1]);
	assert.deepEqual(result.find(t => t.key === "proposal.tool")!.entries.map(e => e.id), ["proposal", "mismatch"]);
	assert.deepEqual(result.find(t => t.visual === "file")!.entries.map(e => e.id), ["card"]);
	assert.equal(result.find(t => t.key === "ext.tests")?.title, "测试命令");
	const sequence = axisFor(data, "sequence");
	assert.equal(sequence.targets.size, 4);
	assert.deepEqual(tracks(data, sequence).find(t => t.key === "model")!.entries.map(e => e.id), ["proposal", "mismatch"]);
});

test("代理扩展先收到状态点仍可定位稍后的嵌套调用，命令扩展保留独立轨道", () => {
	const data = snapshot([
		activity("notice", "agent", 0), activity("review", "agent", 1, 10),
		activity("read", "tool", 2, 3), activity("test", "command", 4, 5),
	], new Map([["read", "review"], ["test", "review"]]));
	const result = tracks(data, axisFor(data), { tracks: [
		{ id: "review", title: "审查", type: "span", kind: "agent" },
		{ id: "test", title: "测试", type: "span", kind: "command" },
	] });
	const review = result.find(t => t.key === "ext.review")!;
	assert.equal(review.visual, "agent");
	assert.deepEqual(review.entries.map(e => e.id), ["notice", "review"]);
	assert.deepEqual(review.entries[1]!.children!.map(e => e.id), ["read"]);
	assert.deepEqual(result.find(t => t.key === "ext.test")!.entries.map(e => e.id), ["test"]);
});

test("一条 Copilot 提问可覆盖多个助手轮次，不借用未结束或独立时钟的执行", () => {
	const data = snapshot([
		activity("ask", "message.user", 0), activity("a", "turn", 1, 3), activity("b", "turn", 4, 6),
		activity("pending", "turn", 10), { ...activity("other", "turn", 15, 20), clock: "other" },
	], new Map([["a", "ask"], ["b", "ask"], ["pending", "ask"], ["other", "ask"]]));
	const result = tracks(data, axisFor(data));
	const prompts = result.find(t => t.visual === "prompt")!.entries;
	assert.deepEqual(prompts.map(e => [e.id, e.start, e.end]), [["ask", 0, 6]]);
});

test("未确认的轮次边界不会补齐跨度，短标签移除控制符并保留遮盖值周围的可见文字", () => {
	const data = snapshot([
		{ ...activity("turn", "turn", 0, 20), clock: "other" },
		{ ...activity("ask", "message.user", 1), text: "请\n检查\u202e 文件" },
		{ ...activity("hide", "message.user", 2), attributes: { masked: true }, text: "检查 token=〔内容已遮盖〕 配置" },
		{ ...activity("follow", "message.user", 3), attributes: { delivery: "steering" }, text: "x".repeat(110) },
		{ ...activity("observation", "message.user", 4), type: "observation" },
	], new Map([["ask", "turn"]]));
	const result = tracks(data, axisFor(data));
	const prompts = result.find(t => t.visual === "prompt")!.entries;
	assert.deepEqual(prompts.map(e => e.id), ["ask", "hide", "follow"]);
	assert.equal(prompts[0]!.label, "请 检查 文件");
	assert.ok(prompts.every(e => e.start === e.end));
	assert.equal(prompts.at(-1)!.label!.length, 80);
	assert.equal(prompts[1]!.label, "检查 token=〔内容已遮盖〕 配置");
});
