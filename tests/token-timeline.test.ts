import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IEntityV2, IMeasurementV2 } from "@agent-insights/sdk";
import { IndexStore } from "../packages/engine/index-store.js";
import { publishV2 } from "../packages/engine/snapshot-v2.js";
import { TraceStage } from "../packages/engine/staging.js";
import { workbenchQuery } from "../packages/engine/workbench-query.js";
import { inline } from "./fixtures/m1/plugins.js";

/**
 * 发布与正式会话相同的只读索引，所有测试共用一对主助手和子代理
 * @param t 用例清理队列
 * @param entities 已分配顺序位置的活动
 * @param measurements 带原始计量身份的报告
 */
function publish(t: TestContext, entities: IEntityV2[], measurements: IMeasurementV2[]) {
	const stage = new TraceStage(inline, t.signal);
	stage.append({ actors: [{ id: "main", name: "main" }, { id: "child", name: "child", role: "subagent" }], entities, measurements });
	const dir = mkdtempSync(join(tmpdir(), "ainsights-usage-"));
	const path = join(dir, "index");
	let store: IndexStore | undefined;
	t.after(() => {
		store?.close();
		rmSync(dir, { recursive: true, force: true });
	});
	publishV2(path, "version", inline, stage.finish(), []);
	store = new IndexStore(path);
	return store;
}

/**
 * 创建独立响应或压缩边界，默认载体时点与测量位置分离
 * @param sequence 活动顺序
 * @param attrs 脱敏后可见的计量依据
 * @param actor 原始参与者
 */
function model(sequence: number, attrs: Record<string, unknown> = {}, actor = "main"): IEntityV2 {
	return { id: "e" + sequence, type: "event", kind: "model", label: { raw: "model" }, sequence, start: sequence,
		scope: { stream: actor, segment: "log", history: "current" }, actor, attributes: attrs, evidence: [] };
}

/**
 * 创建一条来源读数，默认以主体和指标确定唯一身份
 * @param n 关联活动序号
 * @param value 读数值
 * @param ms 来源测量时点，省略表示没有可靠时间
 * @param metric 指标标识
 */
function reading(n: number, value: number, ms?: number, metric = "tokens.total"): IMeasurementV2 {
	return { id: n + "/" + metric, subject: "e" + n, unit: "token", metric, scope: "log", value,
		...(ms !== undefined && { at: { clock: "unix", ms } }),
		mode: metric === "context.tokens" ? "gauge" : metric.startsWith("copilot.turn.") ? "cumulative" : "delta" };
}

test("用量曲线在代表行抽样前汇总，光标纳入同刻读数，基数排除视窗左端", t => {
	const size = 2500;
	const rows = Array.from({ length: size }, (_, i) => model(i, i ? {} : { tokenBase: 100 }));
	const usage = rows.map((_, i) => ({ ...reading(i, 3, Math.floor(i / 2)), sourceOrder: i }));
	const store = publish(t, rows, usage);
	t.mock.method(store, "projection", () => assert.fail("悬停不能还原整个快照"));
	const page = store.timeline({ tokenView: "series", columns: 4, clock: "unix" }, 5);
	assert.ok(page.items.length <= 5);
	const { buckets } = page.tokens!;
	assert.ok(buckets.length <= 4);
	assert.equal(buckets.reduce((n, b) => n + b.count, 0), size);
	assert.equal(buckets.reduce((n, b) => n + b.total!, 0), size * 3);
	assert.equal(buckets[0]!.restart?.total, buckets[0]!.count * 3 + 100);
	const point = store.timeline({ tokenView: "probe", clock: "unix", at: 80 }, 10);
	assert.deepEqual(point.items, []);
	assert.equal(point.tokens!.probe?.total, 81 * 6 + 100);
	const window = store.timeline({ tokenView: "series", tokensOnly: true, clock: "unix", start: 80, end: 80 }, 10);
	assert.equal(window.tokens!.base.total, 80 * 6 + 100);
	assert.equal(window.tokens!.buckets[0]!.at, 80);
	assert.equal(window.tokens!.buckets[0]!.total, 6);
	assert.deepEqual(window.items, []);
});

test("先应用来源更正再筛选参与者，未解决冲突、未计时响应及其它历史不得污染主曲线", t => {
	const rows = [model(0), model(1, {}, "child"), model(2), model(3), model(4), model(5), model(6), model(7)];
	rows[6]!.scope.history = "superseded";
	const store = publish(t, rows, [
		{ ...reading(0, 11, 10), deduplicationKey: "r", sourceOrder: 1 },
		{ ...reading(1, 13, 11), deduplicationKey: "r", sourceOrder: 2 },
		{ ...reading(2, 2, 12), deduplicationKey: "c" }, { ...reading(3, 3, 12), deduplicationKey: "c" },
		reading(4, 17), { ...reading(5, 21, 12), at: { clock: "remote", ms: 12 } },
		reading(6, 31, 21), reading(7, 0, 13, "tokens.output"),
	]);
	const series = store.timeline({ tokenView: "series", clock: "unix" }, 10).tokens!;
	assert.equal(series.coverage.partial, true);
	assert.equal(series.coverage.untimed, true);
	assert.deepEqual(series.buckets.map(item => item.total), [13, undefined]);
	assert.equal(series.buckets[0]!.child, 13);
	assert.equal(series.buckets[1]!.output, 0);
	const probe = { tokenView: "probe" as const, clock: "unix", at: 99 };
	assert.equal(store.timeline({ ...probe, actor: "main" }, 10).tokens!.probe?.total, undefined);
	assert.equal(store.timeline({ ...probe, actor: "child" }, 10).tokens!.probe?.total, 13);
	assert.equal(store.timeline({ ...probe, clock: "remote" }, 10).tokens!.probe?.total, 21);
	assert.equal(store.timeline({ ...probe, clock: "sequence" }, 10).tokens!.probe?.total, 51);
	assert.equal(store.timeline({ ...probe, history: "superseded" }, 10).tokens!.probe?.total, 31);
	assert.equal(store.timeline({ ...probe, history: "all" }, 10).tokens!.probe?.total, 13);
	assert.ok(!store.statistics({ actors: ["main"] })!.measurements.some(row => row.readings.some(item => item.subject === "e0")));
});

test("显式总量、缓存明细和子代理归属不重算，单次请求汇总不分摊到主助手", t => {
	const rows = [model(0, { tokenTotal: 27 }), model(1, {}, "child"), model(2, { includesSubagents: true })];
	rows[0]!.scope.turn = "one";
	rows[1]!.scope.turn = rows[2]!.scope.turn = "two";
	const store = publish(t, rows, [
		reading(0, 20, 10, "tokens.input"), reading(0, 5, 10, "tokens.output"), reading(0, 4, 10, "tokens.cached"),
		reading(0, 3, 10, "tokens.created"), reading(1, 7, 12), reading(2, 100, 15, "copilot.turn.input"),
		reading(2, 2, 15, "copilot.turn.output"), { ...reading(2, 900, 15), id: "snapshot", mode: "cumulative" },
	]);
	const probe = { tokenView: "probe" as const, at: 20 };
	const result = store.timeline(probe, 10).tokens!;
	assert.deepEqual(result.probe, { total: 129, input: 120, output: 7, cached: 4, created: 3, main: 27 });
	assert.equal(result.coverage.unattributed, true);
	assert.equal(store.timeline({ ...probe, actor: "child" }, 10).tokens!.probe?.total, 7);
	assert.equal(store.timeline({ ...probe, actor: "main" }, 10).tokens!.probe?.total, 27);
});

test("同次调用的分块先校正再合并到末次有效读数，缓存明细不挪动入账时点", t => {
	const usage = { sourceType: "assistant.usage", apiCallId: "call" };
	const rows = [model(0, usage), model(1, { ...usage }), model(2, { ...usage })];
	const store = publish(t, rows, [
		{ ...reading(0, 12, 10, "tokens.input"), deduplicationKey: "call", sourceOrder: 1 },
		{ ...reading(0, 0, 10, "tokens.output"), deduplicationKey: "call", sourceOrder: 2 },
		{ ...reading(1, 14, 12, "tokens.output"), deduplicationKey: "call", sourceOrder: 3 },
		{ ...reading(2, 7, 14, "tokens.cached"), deduplicationKey: "call", sourceOrder: 4 },
	]);
	const series = store.timeline({ tokenView: "series" }, 5).tokens!;
	assert.equal(series.buckets.length, 1);
	assert.equal(series.buckets[0]!.total, 26);
	assert.equal(series.buckets[0]!.cached, 7);
	assert.equal(series.buckets[0]!.at, 12);
	assert.deepEqual(store.timeline({ tokenView: "probe", at: 11 }, 1).tokens!.probe, {});
});

test("同一响应的继承副本不覆盖原始时点，累计基数只计算一次，重置处重新起段", t => {
	const rows = [model(0, { tokenBase: 10 }), model(1, { tokenBase: 10 }), model(2, { tokenReset: true }),
		model(3, {}, "child"), model(4, { tokenIncomplete: true })];
	rows[3]!.scope.history = "inherited";
	const store = publish(t, rows, [
		{ ...reading(0, 7, 10), deduplicationKey: "r", sourceOrder: 0 },
		reading(1, 3, 12, "tokens.input"), reading(1, 2, 12, "tokens.output"), reading(2, 5, 14),
		{ ...reading(3, 7), deduplicationKey: "r", sourceOrder: 10 },
	]);
	const total = store.timeline({ tokenView: "series", clock: "unix", history: "all" }, 10).tokens!;
	assert.deepEqual(total.buckets.map(row => row.restart?.total), [17, undefined, 27]);
	assert.equal(total.coverage.partial, true);
	assert.equal(total.coverage.untimed, false);
	const probe = store.timeline({ tokenView: "probe", clock: "sequence", history: "all", at: 10 }, 10).tokens!;
	assert.equal(probe.probe!.total, 27);
	const stats = store.statistics({ history: ["current", "inherited"] })!;
	assert.deepEqual(stats.measurements.find(group => group.metric === "tokens.total")?.readings.map(row => row.subject).sort(), ["e0", "e2"]);
});

test("上下文点保留实测、估计、容量变化和极值，压缩区间内的光标不沿用旧值", t => {
	const rows = [model(0, { contextInputEstimate: true }), model(1), model(2), model(3),
		model(4, { compactionStage: "interval", contextBefore: 80, contextAfter: 40, contextBeforeQuality: "measured",
			contextAfterQuality: "estimated" }), model(5, { contextQuality: "estimated" }), model(6, { contextLimit: 256 }),
		model(7, {}, "child"), model(8, { contextQuality: "response" }), model(9, { contextInputEstimate: true })];
	Object.assign(rows[4]!, { kind: "compaction", type: "span", start: 10, end: 14, text: "不能传到时间轴" });
	const store = publish(t, rows, [reading(0, 40, 5, "tokens.input"), reading(1, 400, 6, "context.tokens"),
		reading(2, 30, 7, "context.tokens"), reading(3, 80, 8, "context.tokens"), reading(5, 40, 14, "context.tokens"),
		reading(6, 45, 15, "context.tokens"), reading(7, 49, 12, "context.tokens"), reading(8, 600, 16, "context.tokens"),
		reading(9, 399, 6, "tokens.input")]);
	const tokens = store.timeline({ tokenView: "series", clock: "unix" }, 10).tokens!;
	assert.deepEqual(tokens.contexts.map(p => p.value), [40, 400, 30, 80, 40, 45]);
	assert.equal(tokens.contexts[0]!.basis, "input");
	assert.equal(tokens.contexts[4]!.breakBefore, true);
	assert.equal(tokens.contexts[5]!.breakBefore, true);
	assert.equal(tokens.contexts[5]!.limit, 256);
	assert.equal(tokens.compactions[0]!.duration, 4);
	assert.ok(!JSON.stringify(tokens).includes("不能传到时间轴"));
	const compact = store.timeline({ tokenView: "series", columns: 1 }, 1).tokens!;
	assert.ok(compact.contexts.some(p => p.value === 400));
	assert.ok(compact.contexts.some(p => p.value === 30));
	const compare = store.timeline({ tokenView: "probe", at: 12, contextStream: "child" }, 1).tokens!;
	assert.deepEqual(compare.contexts.map(p => p.value), [49]);
	const zoom = store.timeline({ tokenView: "series", start: 11, end: 13 }, 1).tokens!;
	assert.deepEqual(zoom.contexts, []);
	assert.equal(zoom.compactions[0]!.entity, "e4");
});

test("密集压缩按真实起点分页并区分左侧裁切，不根据耗时补造区间", async t => {
	const rows = Array.from({ length: 300 }, (_, i) => ({ ...model(i), start: 42, kind: "compaction", duration: 70 }));
	Object.assign(rows[0]!, { start: 2, end: 50, type: "span" });
	Object.assign(rows[1]!, { start: 3 });
	const store = publish(t, rows, []);
	const window = store.timeline({ tokenView: "series", columns: 1, start: 42, end: 50 }, 2).tokens!;
	const mark = window.compactions[0]!;
	assert.equal(mark.count, 299);
	assert.equal(mark.firstStart, 2);
	assert.equal(mark.lastStart, 42);
	assert.equal(mark.overlapAt, 42);
	const members = { tokenView: "members" as const, start: mark.firstStart, end: mark.lastStart, overlapAt: mark.overlapAt };
	const first = store.timeline(members, 1000).tokens!;
	assert.equal(first.nextOffset, 200);
	assert.equal(first.compactions[1]!.entity, "e2");
	assert.equal(first.compactions[1]!.end, 42);
	const last = store.timeline({ ...members, offset: first.nextOffset }, 1000).tokens!;
	assert.equal(last.compactions.length, 99);
	assert.equal(last.nextOffset, undefined);
	for (const params of ["tokenView=probe&at=NoTime", "tokenView=probe", "tokenView=other", "tokenView=members&overlapAt=NaN"]) {
		await assert.rejects(workbenchQuery(store, "timeline", new URLSearchParams(params), t.signal, rows.length), { code: "query.window" });
	}
});
