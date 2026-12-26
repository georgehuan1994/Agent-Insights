import assert from "node:assert/strict";
import { test } from "node:test";
import type { IFlameEntry, IFlameTrack, IUsageTrack, TFlameInterval } from "../apps/workbench/flame/contract.ts";
import { formatTime, formatTokens, painter } from "../apps/workbench/flame/draw.ts";
import { candidates, hitTest, type IRegion } from "../apps/workbench/flame/hit-test.ts";
import { buckets, failed, firstVisible, layout, step } from "../apps/workbench/flame/layout.ts";
import { compactionLabel, contextAt, contextLabel, samplePosition, usageAt, usageSteps } from "../apps/workbench/flame/usage.ts";
import { drawUsage, markGroups } from "../apps/workbench/flame/usage-draw.ts";
import { compactionGeometry, COMPACTION_STYLE as style } from "../apps/workbench/compaction-geometry.ts";
import type { ICompactionMark, IContextPoint, ITokenSeries } from "../packages/engine/token-protocol.ts";
import { quantity } from "../apps/workbench/messages.ts";
import { getLocale, setLocale } from "../packages/i18n/index.ts";

/**
 * 构造以毫秒或活动序号为坐标的合成活动
 * @param id 可用于选择和反向定位的标识
 * @param start 起点
 * @param end 终点，默认与起点相同
 */
function entry(id: string, start: number, end = start): IFlameEntry {
	return { id, title: id, start, end };
}

/**
 * 构造同一画布上的可选矩形
 * @param track 活动所属轨道
 * @param item 矩形对应的原始活动
 * @param left 左侧像素
 * @param right 右侧像素
 * @param parent 子调用的直接父级标识
 */
function region(track: IFlameTrack, item: IFlameEntry, left: number, right: number, parent?: string): IRegion {
	return { track, entry: item, left, right, top: 0, bottom: 20, parent };
}

test("各语言的用量标签统一使用 k、M、B，保留小额读数且不在单位边界提前进位", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));

	// 覆盖按万计数、逗号小数点和非拉丁数字的地区，确保切换语言不改变柱顶读数
	for (const locale of ["zh-CN", "en-US", "de-DE", "ja-JP", "ar-EG"]) {
		setLocale(locale);
		assert.deepEqual([0, 999, 1_000, 6_340, 9_999, 10_000, 22_578, 999_999].map(formatTokens),
			["0", "999", "1k", "6.3k", "9.9k", "10k", "22k", "999k"]);
		assert.deepEqual([1_000_000, 2_130_000, 999_999_999, 1_000_000_000, 1_000_000_000_000].map(formatTokens),
			["1M", "2.1M", "999M", "1B", "1000B"]);
	}
});

test("完整用量和时间小数点随地区切换，单位文案按模板语言回退", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));

	// 德语使用点号分隔千位、逗号分隔小数，单位文案回退到英文
	for (const locale of ["zh-CN", "en-US", "de-DE"]) {
		setLocale(locale);
		assert.equal(formatTime(1_250, false), locale === "de-DE" ? "1,25 s" : "1.25 s");
		assert.equal(quantity("tokens", 22_578), locale === "zh-CN" ? "22,578 Token" : locale === "de-DE" ? "22.578 tokens" : "22,578 tokens");
	}
});

test("输出分桶以全局起点对齐，保留真实零值、同刻读数和恰好落在会话末端的增量", () => {
	const entries = [
		{ ...entry("zero", 1000), value: 0 },
		{ ...entry("main", 1020), value: 21 },
		{ ...entry("child", 1020), value: 13, child: true },
		{ ...entry("next", 1030), value: 8 },
		{ ...entry("last", 1040), value: 3, child: true },
	];
	const full: TFlameInterval = [1000, 1040];
	const { result, peak } = buckets(entries, full, 10);
	assert.deepEqual(result, [
		{ start: 1000, end: 1010, first: 0, count: 1, main: 0, child: 0 },
		{ start: 1020, end: 1030, first: 1, count: 2, main: 21, child: 13 },
		{ start: 1030, end: 1040, first: 3, count: 2, main: 8, child: 3 },
	]);
	assert.equal(peak, 34);
	assert.deepEqual(buckets([], full, 10).result, []);
	assert.equal(buckets(entries.slice(0, 1), full, 10).peak, 1);

	// 避免整除情形掩盖末桶截断错误，每次换档后所有原始候选必须可还原且总量守恒
	for (const size of [1, 7, 10, 20, 100]) {
		const groups = buckets(entries, full, size).result;
		assert.equal(groups.at(-1)!.end, full[1]);
		assert.deepEqual(groups.flatMap(g => entries.slice(g.first, g.first + g.count)), entries);
		assert.equal(groups.reduce((sum, g) => sum + g.main, 0), 29);
		assert.equal(groups.reduce((sum, g) => sum + g.child, 0), 16);
	}
});

test("顺序轴刻度仅取整数，时间轴支持亚毫秒，分桶后仍按活动序号定位", () => {
	assert.deepEqual([.001, .8, 1, 1.2, 3, 6, 11, 51].map(size => step(size, true)), [1, 1, 1, 2, 5, 10, 20, 100]);
	assert.equal(step(.018, false), .02);
	const entries = [1, 2, 3, 6, 8].map(n => ({ ...entry("#" + n, n), value: n, child: n === 6 }));
	const grouped = buckets(entries, [1, 8], step(1.2, true), true).result;
	assert.deepEqual(grouped.map(g => [g.start, g.count, g.main, g.child]), [[1, 2, 3, 0], [3, 1, 3, 0], [5, 1, 0, 6], [7, 1, 8, 0]]);
	const tail = buckets([entry("a", 15), entry("b", 16)], [1, 16], 1, true).result;
	assert.deepEqual(tail.map(g => [g.start, g.count]), [[15, 1], [16, 1]]);
	const track: IFlameTrack = { key: "tokens", visual: "output", title: "输出 Token", entries };
	const chart = layout({ tracks: [track], sequence: true, full: [1, 8] });
	assert.equal(chart.locations.get("#6")?.entry.start, 6);
	assert.equal(chart.rows[0]!.lanes.length, 1);
});

test("并行代理紧凑时按重叠区间合并，选中嵌套调用可定位独立层并沿父级传递失败", () => {
	const rejected = { ...entry("read", 4, 5), outcome: "denied" };
	const nested = { ...entry("nested", 3, 6), children: [rejected] };
	const a = { ...entry("a", 0, 4), children: [] };
	const b = { ...entry("b", 2, 7), children: [nested] };
	const c = { ...entry("c", 6, 9), children: [] };
	const d = { ...entry("d", 9, 10), children: [] };
	const agents: IFlameTrack = { key: "agent", title: "子代理", visual: "agent", entries: [a, b, c, d] };

	// 读数和活动可共享标识，选中子调用应优先定位实际派发所在的专用轨
	const counter: IFlameTrack = { key: "metric", title: "计量", entries: [{ ...entry("read", 4), value: 1 }] };
	const chart = layout({ tracks: [counter, agents], sequence: false, full: [0, 10] });
	const row = chart.rows[1]!;
	assert.equal(row.groups.length, 2);
	assert.deepEqual(row.groups[0]!.members, [a, b, c]);
	assert.equal(row.groups[0]!.end, 9);
	assert.deepEqual(row.lanes.map(lane => lane.map(span => span.entry.id)), [["a", "d"], ["b"], ["c"]]);
	assert.equal(row.error, true);
	assert.equal(failed(a), false);
	assert.equal(failed(b), true);
	assert.deepEqual(chart.locations.get("read"), { entry: rejected, root: b, row, level: 1 });
	assert.equal(chart.order.filter(e => e.id === "read").length, 1);
});

test("同刻活动在第八层合并并保留全部候选，失败优先，首尾相接的区间复用首层", () => {
	const points = Array.from({ length: 12 }, (_, i) => ({ ...entry("p" + i, 4), outcome: i === 9 ? "failed" : "success" }));
	const entries = [entry("before", 0, 4), ...points, entry("after", 6, 7)];
	const track: IFlameTrack = { key: "tool", title: "工具", entries };
	const chart = layout({ tracks: [track], full: [0, 7], sequence: false });
	const row = chart.rows[0]!;
	assert.equal(row.lanes.length, 8);
	assert.equal(row.error, true);
	assert.deepEqual(row.lanes[0]!.map(span => span.entry.id), ["before", "p0", "after"]);
	const overflow = row.lanes[7]![0]!;
	assert.equal(overflow.entry.id, "p9");
	assert.deepEqual(overflow.members, points.slice(7));
	assert.equal(chart.locations.get("p11")?.level, 7);
	assert.equal(chart.locations.size, entries.length);

	// 左边界处仍可能有点事件，二分查找必须包含等于视窗起点的项
	assert.equal(firstVisible(row.lanes[0]!, 4), 0);
	assert.equal(firstVisible(row.lanes[0]!, 4.1), 2);
	assert.equal(firstVisible(row.lanes[0]!, 8), 3);
});

test("命中优先选择内层调用，同级重叠列出候选并排除其他父级，展开按钮独立响应", () => {
	const track: IFlameTrack = { key: "agent", title: "子代理", visual: "agent", entries: [] };
	const parent = region(track, entry("outer", 0, 100), 0, 100);
	const sibling = region(track, entry("first", 10, 70), 10, 70, "outer");
	const other = region(track, entry("other", 10, 70), 10, 70, "unrelated");
	const nested = region(track, entry("nested", 30, 80), 30, 80, "outer");
	const leaf = region(track, entry("leaf", 45, 55), 45, 55, "nested");
	const expand = { ...region(track, parent.entry, 85, 100), expand: true };
	const regions = [parent, sibling, other, nested, leaf, expand];
	assert.equal(hitTest(regions, 5, 10), parent);
	assert.equal(hitTest(regions, 40, 10), nested);
	assert.deepEqual(candidates(regions, nested, 40, 10), ["first", "nested"]);
	assert.equal(hitTest(regions, 50, 10), leaf);
	assert.deepEqual(candidates(regions, leaf, 50, 10), ["leaf"]);
	assert.equal(hitTest(regions, 95, 10), expand);
	assert.equal(hitTest(regions, 95, 20), undefined);
});

test("同刻消息跨层合并，其他活动仅取本层同轨候选并按原顺序去重", () => {
	const track: IFlameTrack = { key: "message", title: "消息", entries: [] };
	const ask = region(track, { ...entry("ask", 10), role: "user" }, 7, 13);
	const reply = { ...region(track, { ...entry("reply", 10), role: "assistant" }, 7, 13), top: 20, bottom: 40 };
	const marker = { ...region(track, entry("marker", 10), 7, 13), top: 20, bottom: 40 };
	const sparse = region(track, entry("next", 12), 9, 15);
	const dense = { ...sparse, candidates: () => ["next", "ask", "last"] };
	const foreign = region({ ...track, key: "events" }, entry("event", 10), 7, 13);
	const regions = [foreign, ask, reply, marker, sparse, dense];
	assert.equal(hitTest(regions, 10, 5), ask);
	assert.deepEqual(candidates(regions, ask, 10, 5), ["ask", "reply", "next", "last"]);
	assert.deepEqual(candidates(regions, dense, 10, 5), ["ask", "next", "last"]);
});

test("执行条末端按真实坐标绘制和拾取，短条与密集条保留候选，离屏回执不吸附边缘", t => {
	// 在等宽的模拟画布上使用真实排版和绘制逻辑，只记录圆点横坐标
	const dots: number[] = [];
	const noop = () => undefined;
	const context = {
		setTransform: noop, clearRect: noop, fillRect: noop, strokeRect: noop, roundRect: noop, rect: noop,
		beginPath: noop, save: noop, clip: noop, fill: noop, stroke: noop, restore: noop, fillText: noop,
		measureText: (text: string) => ({ width: 6 * text.length }), arc: (x: number) => dots.push(x)
	};
	Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1 });
	t.after(() => { Reflect.deleteProperty(globalThis, "devicePixelRatio"); });
	const canvas = { clientWidth: 100, clientHeight: 220, getContext: () => context } as unknown as HTMLCanvasElement;
	const paint = painter(canvas, [0, 200], false);

	/**
	 * 为单次调用生成在明确终点到达的独立结果
	 * @param id 调用标识
	 * @param start 调用起点，单位为毫秒
	 * @param end 实际回执时刻，单位为毫秒
	 */
	const pair = (id: string, start: number, end: number) => ({ ...entry(id, start, end), result: entry(id + "-result", end) });

	/**
	 * 绘制每毫秒对应一像素的视窗，首层中心在画布纵坐标 30 处
	 * @param entries 按开始时刻排列的调用
	 * @param start 可见区间起点，单位为毫秒
	 */
	function render(entries: IFlameEntry[], start = 0) {
		dots.length = 0;
		const track: IFlameTrack = { key: "file", title: "文件", visual: "file", entries };
		const row = layout({ tracks: [track], full: [0, 200], sequence: false }).rows[0]!;
		return paint({ ruler: 20, scroll: 0, view: [start, start + 100], light: false, selected: "",
			strips: [{ row, top: 0, height: 20, count: row.lanes.length }] });
	}

	/**
	 * 模拟画布点击后回传的原始活动标识
	 * @param regions 当前帧的可见命中区
	 * @param x 画布横坐标，单位为像素
	 * @param y 画布纵坐标，默认为首层中心
	 */
	function pick(regions: IRegion[], x: number, y = 30) {
		const hit = hitTest(regions, x, y);
		return hit && candidates(regions, hit, x, y);
	}

	const simple = render([pair("read", 10, 50), pair("next", 98, 120)]);
	assert.deepEqual(dots, [50]);
	assert.deepEqual(pick(simple, 30), ["read"]);
	assert.deepEqual(pick(simple, 50), ["read-result"]);
	assert.equal(hitTest(simple, 50, 30)?.entry.start, 50);
	assert.deepEqual(pick(simple, 99), ["next"]);

	// 中间回执在同一毫秒到达时保留双方候选，终回执仍可单独反查
	const progress = render([{ ...pair("submit", 10, 90), markers: [entry("part1", 50), entry("part2", 50), entry("part3", 65)] }]);
	assert.deepEqual(dots, [50, 50, 65, 90]);
	assert.deepEqual(pick(progress, 50), ["part1", "part2"]);
	assert.deepEqual(pick(progress, 65), ["part3"]);
	assert.deepEqual(pick(progress, 90), ["submit-result"]);

	const edge = render([pair("edge", 10, 100)]);
	assert.deepEqual(dots, [100]);
	assert.deepEqual(pick(edge, 99), ["edge-result"]);

	// 最小条宽为五像素，回执仍落在真实终点，点击外部文字只选调用
	const short = render([pair("read", 10, 11)]);
	assert.deepEqual(dots, [11]);
	assert.deepEqual(pick(short, 11), ["read", "read-result"]);
	assert.deepEqual(pick(short, 25), ["read"]);

	// 两次极短调用落在同一列，合并绘制后仍能访问四个原始活动
	const dense = render([pair("a", 10, 10.2), pair("b", 10.4, 10.6)]);
	assert.deepEqual(pick(dense, 10), ["a", "a-result", "b", "b-result"]);
	assert.deepEqual(pick(dense, 10, 22), ["a", "b"]);

	// 第八层合并了三个重叠条，两个离屏结果都在命中容差内，不能混入可见候选
	const busy = Array.from({ length: 7 }, (_, i) => entry("task" + i, 0, 200));
	const overflow = render([...busy, pair("early", 1, 49), pair("late", 2, 151), pair("middle", 3, 100)], 50);
	assert.deepEqual(dots, [50]);
	assert.deepEqual(pick(overflow, 1, 170), ["late", "middle"]);
	assert.deepEqual(pick(overflow, 50, 170), ["late", "middle", "middle-result"]);
	assert.deepEqual(pick(overflow, 99, 170), ["late"]);
});

test("累计阶梯保留视窗起点、按桶尾跃升，可靠基数重新起算时不重加缓存", () => {
	const series: ITokenSeries = {
		base: { total: 100, child: 100, cached: 40 }, streams: [], contexts: [], compactions: [],
		coverage: { partial: false, untimed: false, unattributed: false },
		buckets: [
			{ start: 11, end: 12, total: 70, child: 70, cached: 50, count: 2 },
			{ start: 13, end: 13, at: 13, total: 10, count: 1, restart: { total: 250, child: 250 } },
			{ start: 13, end: 13, at: 13, total: 5, child: 5, count: 1 }
		]
	};
	const usage: IUsageTrack = { base: series.base, coverage: series.coverage, steps: usageSteps(series), streams: [],
		marks: [], lanes: [], hasMarks: false, separateMissing: false };
	assert.deepEqual(usageAt(usage, 10).totals, series.base);
	assert.equal(usageAt(usage, 11).pending?.at, 12);
	assert.equal(usageAt(usage, 11).totals, undefined);
	assert.equal(usageAt(usage, 12).totals?.total, 170);
	assert.equal(usageAt(usage, 12).totals?.cached, 90);
	assert.equal(usageAt(usage, 13).totals?.child, 255);
	assert.equal(usageAt(usage, 13).totals?.cached, undefined);
	assert.equal(usageAt(usage, 13).totals?.main, undefined);
});

test("密集上下文按段绘制虚实线，只标首尾读数且不跨越压缩间隙", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));
	setLocale("zh-CN");

	// 让估算序列每像素都有一次读数，压缩后改为实测，两段之间留出明确的空档
	const main = { stream: "main", child: false };
	const lane = { ...main, name: "主助手", samples: [
		...Array.from({ length: 201 }, (_, at) => ({ ...main, at, value: 100_000 + at * 700, entity: "m" + at, quality: "estimated" as const })),
		{ ...main, at: 240, value: 32_000, entity: "after", quality: "measured" as const, breakBefore: true },
		{ ...main, at: 450, value: 48_000, entity: "last", quality: "measured" as const }
	] };
	const usage: IUsageTrack = {
		streams: [lane], lanes: [lane], steps: [], coverage: { partial: false, untimed: false, unattributed: false },
		hasMarks: true, separateMissing: false, marks: [{ ...entry("c", 210, 230),
			compaction: { ...main, entity: "c", stage: "interval", start: 210, end: 230 } }]
	};
	const track: IFlameTrack = { key: "usage", title: "上下文占用", visual: "usage", entries: [], usage };
	const row = layout({ tracks: [track], full: [0, 500], sequence: false }).rows[0]!;
	const strip = { row, height: 54, top: 0, count: 1, parts: [
		{ kind: "context" as const, lane, height: 54, top: 0, label: {} as HTMLElement }
	] };

	// 只记录占用线的笔画和文字，逐个样本重新起笔或绘制圆点都会破坏密集段的可读性
	const strokes: [number, number, boolean][] = [];
	const labels: string[] = [];
	let start = 0, end = 0, dashed = false;
	const noop = () => undefined;
	const ctx = {
		canvas: { clientWidth: 500, clientHeight: 54 },
		save: noop, restore: noop, fill: noop, fillRect: noop, rect: noop, clip: noop, beginPath: noop,
		strokeStyle: "", moveTo: (x: number) => { start = x; }, lineTo: (x: number) => { end = x; },
		setLineDash: (dash: number[]) => { dashed = !!dash.length; },
		stroke: () => { if (ctx.strokeStyle === "green") strokes.push([start, end, dashed]); },
		arc: () => assert.fail("占用曲线不应逐点画圆"),
		fillText: (text: string) => labels.push(text), measureText: (text: string) => ({ width: 6 * text.length })
	};
	drawUsage(ctx as unknown as CanvasRenderingContext2D, strip, 0,
		{ view: [0, 500], selected: "", light: false, ruler: 0, strips: [strip], scroll: 0 },
		{ command: "green", agent: "purple", grid: "", bg: "", dim: "", file: "", active: "orange" }, []);
	assert.deepEqual(strokes, [[0, 200, true], [240, 500, false]]);
	assert.deepEqual(labels, ["约 100k", "约 240k", "32k", "48k"]);
	assert.equal(samplePosition(lane.samples, 73.1, .2), 73);
});

test("压缩标记只影响所属上下文，提前写入的估算值在完成时可查，密集候选保留真实数量", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));
	setLocale("zh-CN");
	const child = { child: true, stream: "child" };
	const main = { child: false, stream: "main" };
	const active: ICompactionMark = { ...child, entity: "c", start: 49, end: 55, stage: "interval",
		before: 8_000, beforeQuality: "measured", after: 1_860, afterQuality: "estimated" };
	const events: ICompactionMark[] = [active, { ...active, entity: "c2", start: 50, end: 50, count: 12 },
		{ ...active, entity: "c3", start: 80, end: 80, stage: "completed" }];
	const usage: IUsageTrack = {
		lanes: [], streams: [], steps: [], coverage: { partial: false, untimed: false, unattributed: false },
		hasMarks: true, separateMissing: false,
		marks: events.map(mark => ({ ...entry(mark.entity, mark.start, mark.end), compaction: mark }))
	};
	const samples = [
		{ ...child, entity: "request", at: 35, value: 5_000, quality: "estimated" as const, basis: "input" as const },
		{ ...child, entity: "checkpoint", at: 54.99, value: 1_860, quality: "estimated" as const, breakBefore: true }
	];
	const lane = { ...child, name: "子代理", samples };
	const other = { ...main, name: "主助手", samples: [{ ...main, entity: "measured", at: 40, value: 32_000, quality: "measured" as const }] };
	assert.equal(samplePosition(samples, 34.99, .1), 35);
	assert.match(contextLabel(contextAt(lane, usage, 35), false), /按本次请求输入估算/);
	assert.equal(contextAt(lane, usage, 51), "compacting");
	assert.match(contextLabel(contextAt(lane, usage, 55), false), /约 1,860\n来源估算/);
	assert.match(contextLabel(contextAt(other, usage, 51), false), /32,000\n来源实测/);
	assert.equal(contextAt(lane, usage, 80), undefined);
	assert.doesNotMatch(compactionLabel(active, true), /%/);
	assert.match(compactionLabel({ ...active, afterQuality: "measured", after: 2_000 }, true), /−75%/);
	assert.deepEqual(markGroups(usage, 0, 100, 300).map(group => group.count), [13, 1]);
	assert.deepEqual(markGroups(usage, 53, 70, 300).map(group => group.count), [1]);
});

test("压缩图形只采用同流同事件的实测端点，顺序轴、单点和仅有耗时的记录没有可绘制时长", () => {
	const mark: ICompactionMark = { stream: "main", child: false, entity: "compress", stage: "interval",
		start: 10, end: 50, before: 90, after: 0, beforeQuality: "measured", afterQuality: "measured" };
	assert.deepEqual(compactionGeometry(mark, "main"), { start: 10, end: 50, interval: true, before: 90, after: 0,
		change: { before: 90, after: 0 } });
	assert.equal(compactionGeometry(mark, "other"), undefined);
	assert.equal(compactionGeometry({ ...mark, count: 12 }), undefined);
	assert.equal(compactionGeometry({ ...mark, afterQuality: "estimated" })?.change, undefined);
	assert.equal(compactionGeometry({ ...mark, before: undefined })?.before, undefined);
	assert.equal(compactionGeometry({ ...mark, after: -1 })?.change, undefined);

	// 顺序轴保留原始阶段，但起止序号相同。单点不可按来源耗时向前推算起点
	for (const stage of ["interval", "duration", "checkpoint", "started", "completed"] as const) {
		const point = { ...mark, stage, start: 50, duration: 40 };
		assert.deepEqual(compactionGeometry(point), { start: 50, end: 50, interval: false, before: 90, after: 0,
			change: { before: 90, after: 0 } });
	}
});

test("压缩斜线按真实区间裁切，单点宽度不随倍率改变，装饰不会占用累计或标记的命中区", () => {
	const main = { stream: "main", child: false };
	const interval: ICompactionMark = { ...main, entity: "c", stage: "interval", start: 30, end: 70,
		before: 120, beforeQuality: "measured", after: 30, afterQuality: "measured" };
	const point: ICompactionMark = { ...interval, stage: "checkpoint", start: 70, duration: 40 };

	/**
	 * 固定画布宽度和累计，记录橙色笔画、单独的端点刻度和命中区
	 * @param mark 当前可核实的压缩事件或聚合记录
	 * @param view 视窗在原始时钟中的范围
	 * @param light 是否使用浅色主题
	 * @param samples 同一执行流的占用采样，默认留空，验证端点单独定标
	 */
	function paint(mark: ICompactionMark, view: TFlameInterval = [0, 100], light = false, samples: IContextPoint[] = []) {
		const lane = { ...main, name: "主助手", samples };
		const usage: IUsageTrack = { streams: [lane], lanes: [lane], base: { total: 1000 }, steps: [],
			coverage: { partial: false, untimed: false, unattributed: false }, hasMarks: true, separateMissing: false,
			marks: [{ ...entry(mark.entity, mark.start, mark.end), compaction: mark }] };
		const track: IFlameTrack = { key: "usage", title: "用量", visual: "usage", entries: [], usage };
		const row = layout({ tracks: [track], full: [0, 100], sequence: false }).rows[0]!;
		const label = {} as HTMLElement;
		const strip = { row, height: 94, top: 0, count: 1, parts: [
			{ kind: "cumulative" as const, label, top: 0, height: 20 },
			{ kind: "context" as const, lane, label, top: 20, height: 54 },
			{ kind: "compactions" as const, label, top: 74, height: 20 }
		] };
		const heat = light ? style.lightHeat : style.heat, edge = light ? style.lightEdge : style.edge;
		const bands: number[][] = [], lines: number[][] = [], ticks: number[][] = [], starts: number[] = [];
		const cumulative: number[][] = [], targets: IRegion[] = [], curves: number[][] = [];
		let path: number[] = [], pattern: number[] = [];
		const noop = () => undefined;
		const ctx = {
			canvas: { clientWidth: 100, clientHeight: 94 },
			save: noop, restore: noop, fill: noop, rect: noop, clip: noop, roundRect: noop, fillText: noop,
			measureText: (text: string) => ({ width: 6 * text.length }),
			fillStyle: "", strokeStyle: "", globalAlpha: 1, lineWidth: 1,
			beginPath: () => { path = []; },
			moveTo: (x: number, y: number) => path.push(x, y),
			lineTo: (x: number, y: number) => path.push(x, y),
			setLineDash: (dash: number[]) => { pattern = dash; },
			stroke: () => {
				if (ctx.strokeStyle === heat) lines.push([...path, ctx.lineWidth, ...pattern]);
				if (ctx.strokeStyle === "green") curves.push([...path, ...pattern]);
				if (ctx.strokeStyle === edge) starts.push(path[0]!);
				if (ctx.strokeStyle === "blue") cumulative.push(path);
			},
			fillRect: (x: number, y: number, width: number, height: number) => {
				if (ctx.fillStyle !== heat) return;
				if (height === 1.5) ticks.push([x + width / 2, y + height / 2]);
				else bands.push([x, y, width, height, ctx.globalAlpha]);
			}
		};
		drawUsage(ctx as unknown as CanvasRenderingContext2D, strip, 0,
			{ view, selected: mark.entity, light, ruler: 0, strips: [strip], scroll: 0 },
			{ command: "green", agent: "purple", grid: "", bg: "", dim: "", file: "blue", active: "orange" }, targets);
		assert.deepEqual(cumulative, [[0, 4, 100, 4]]);
		assert.equal(hitTest(targets, 50, 45), undefined);
		return { bands, starts, lines, ticks, targets, curves };
	}

	// 区间前值为纵轴最大值，右端为其四分之一。裁切中段时两侧都不能出现原始端点
	const full = paint(interval);
	assert.deepEqual(full.lines, [[30, 33, 70, 60, 1.35, 4, 3]]);
	assert.deepEqual(full.bands, [[30, 0, 40, 20, .075], [30, 20, 40, 54, .075]]);
	assert.deepEqual(full.starts, [30.5]);
	assert.deepEqual(full.ticks, [[30, 33], [70, 60]]);
	const middle = paint(interval, [40, 60], true);
	assert.deepEqual(middle.lines, [[0, 39.75, 100, 53.25, 1.35, 4, 3]]);
	assert.deepEqual(middle.starts, []);
	assert.deepEqual(middle.ticks, []);
	assert.deepEqual(paint(interval, [10, 50]).ticks, [[50, 33]]);
	assert.deepEqual(paint(interval, [50, 90]).ticks, [[50, 60]]);

	// 单点不反推开始时间，18 像素的示意宽度不参与命中、裁切或聚合
	const single = paint(point);
	assert.deepEqual(single.bands, []);
	assert.deepEqual(single.starts, []);
	assert.deepEqual(single.lines, [[52, 33, 70, 60, 1.35, 4, 3]]);
	assert.equal(hitTest(single.targets, 70, 84)?.entry.id, "c");
	assert.deepEqual(paint(point, [40, 90]).lines, [[42, 33, 60, 60, 1.35, 4, 3]]);
	assert.deepEqual(paint(point, [65, 90]).lines, [[2, 33, 20, 60, 1.35, 4, 3]]);
	assert.deepEqual(paint(point, [68, 88]).lines, [[0, 45, 10, 60, 1.35, 4, 3]]);
	assert.deepEqual(paint(point, [0, 69]).lines, []);
	assert.deepEqual(paint(point, [0, 69]).targets, []);

	// 同流实测起点仅接续最近一段阶梯，不跨断档，不在单点或未知前值时补连线
	const prior: IContextPoint = { ...main, entity: "prior", at: 10, quality: "estimated", value: 80 };
	const after: IContextPoint = { ...main, entity: "c", at: 70, quality: "measured", value: 30, breakBefore: true };
	const samples = [prior, after];
	assert.deepEqual(paint(interval, [0, 100], false, samples).curves[0], [10, 45, 30, 45, 30, 33, 5, 3]);
	assert.deepEqual(paint(interval, [0, 100], false, [
		prior, { ...prior, at: 20, breakBefore: true }, after
	]).curves[0], [20, 45, 30, 45, 30, 33, 5, 3]);
	assert.equal(paint(point, [0, 100], false, samples).curves[0]?.[0], 70);
	assert.equal(paint({ ...interval, before: undefined }, [0, 100], false, samples).curves[0]?.[0], 70);
	assert.deepEqual(samples.map(sample => sample.at), [10, 70]);

	// 单侧读数、估算、异流及聚合不能拼成实测变化
	const missing = paint({ ...interval, before: undefined });
	assert.equal(missing.bands.length, 2);
	assert.deepEqual(missing.lines, []);
	assert.deepEqual(missing.ticks, [[70, 33]]);
	assert.deepEqual(paint({ ...point, afterQuality: "estimated" }).lines, []);
	assert.deepEqual(paint({ ...interval, stream: "other" }).lines, []);
	assert.deepEqual(paint({ ...interval, stream: "other" }).bands, []);
	const grouped = paint({ ...interval, count: 6 });
	assert.deepEqual(grouped.lines, []);
	assert.deepEqual(grouped.bands, []);
	assert.equal(grouped.targets[0]?.compactions?.[0]?.compaction?.count, 6);
});
