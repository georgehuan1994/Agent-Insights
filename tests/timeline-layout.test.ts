import assert from "node:assert/strict";
import { test } from "node:test";
import type { IFlameEntry, IFlameTrack, TFlameInterval } from "../apps/workbench/flame/contract.ts";
import { formatTokens } from "../apps/workbench/flame/draw.ts";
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

test("用量标签保留小额读数，按千、百万和十亿截断，不在单位边界提前进位", () => {
	// 千位保留一位小数，达到一万后只留整数，避免相邻柱顶数字挤在一起
	assert.deepEqual([0, 999, 1_000, 6_340, 9_999, 10_000, 22_578].map(formatTokens),
		["0", "999", "1k", "6.3k", "9.9k", "10k", "22k"]);
	assert.deepEqual([999_999, 1_000_000, 1_299_999, 999_999_999, 1_000_000_000].map(formatTokens),
		["999k", "1M", "1.2M", "999M", "1B"]);
});

test("用量缩写和完整数值固定用英文格式，单位文案跟随界面语言", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));

	// 德语通常使用点号分隔千位，可识别完整数值误用当前区域格式的情况
	for (const locale of ["zh-CN", "en-US", "de-DE"]) {
		setLocale(locale);
		assert.equal(formatTokens(22_578), "22k");
		assert.equal(quantity("tokens", 22_578), locale === "zh-CN" ? "22,578 Token" : "22,578 tokens");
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
