import assert from "node:assert/strict";
import { test } from "node:test";
import type { IFlameEntry, IFlameTrack, TFlameInterval } from "../apps/workbench/flame/contract.ts";
import { formatTime, formatTokens, painter } from "../apps/workbench/flame/draw.ts";
import { candidates, hitTest, type IRegion } from "../apps/workbench/flame/hit-test.ts";
import { buckets, failed, firstVisible, layout, step } from "../apps/workbench/flame/layout.ts";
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

test("英文用量标签保留小额读数，按千、百万和十亿截断，不在单位边界提前进位", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));
	setLocale("en-US");

	// 千位保留一位小数，达到一万后只留整数，避免相邻柱顶数字挤在一起
	assert.deepEqual([0, 999, 1_000, 6_340, 9_999, 10_000, 22_578].map(formatTokens),
		["0", "999", "1K", "6.3K", "9.9K", "10K", "22K"]);
	assert.deepEqual([999_999, 1_000_000, 1_299_999, 999_999_999, 1_000_000_000].map(formatTokens),
		["999K", "1M", "1.2M", "999M", "1B"]);
});

test("用量缩写、完整数值和时间小数点随地区切换，单位文案按模板语言回退", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));

	// 德语使用点号分隔千位，中文按万缩写，确保切换后格式器同步失效
	for (const locale of ["zh-CN", "en-US", "de-DE"]) {
		setLocale(locale);
		assert.equal(formatTokens(22_578), new Intl.NumberFormat(locale, { notation: "compact", roundingMode: "trunc" }).format(22_578));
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
