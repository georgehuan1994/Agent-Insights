import assert from "node:assert/strict";
import { test } from "node:test";
import { eventLayout, finishOutline, focusEvents, type IOutlineItem } from "../apps/workbench/event-search.ts";

/**
 * 构造已经排好显示顺序的树或平铺行，序号留出间隔，避免依赖连续序号推算相邻活动
 * @param id 合成行的唯一数字标识
 * @param level 行在事件树中的深度，从 0 开始
 * @param parent 上级在投影中的下标，从 0 开始
 * @param lastChild 最后一个直接子项的下标，从 0 开始
 */
function line(id: number, level = 0, parent?: number, lastChild?: number): IOutlineItem {
	return {
		row: { id: String(id), type: "event", kind: "tool", title: "活动 " + id, anchor: String(id), sequence: id * 3 },
		level, parent, lastChild, children: lastChild !== undefined, closed: false
	};
}

/**
 * 只列出可选中的真实活动，省略按钮不占据选择位置
 * @param items 搜索后的投影
 */
function ids(items: IOutlineItem[]) {
	return items.filter(item => !item.gap).map(item => Number(item.row.id));
}

test("平铺按降序后的实际邻行合并重叠窗口，临时展开首段不会重复命中", () => {
	const flat = Array.from({ length: 15 }, (_, i) => line(15 - i));
	const hits = new Set(["9", "6"]);
	const folded = focusEvents(flat, hits, new Map(), new Set(), true);
	assert.deepEqual(ids(folded), [11, 10, 9, 8, 7, 6, 5, 4]);
	assert.equal(folded[0]?.gap?.count, 4);
	assert.equal(folded.at(-1)?.gap?.count, 3);

	// 临时展开只影响当前区段，保留同一位置的收起按钮
	const key = folded[0]!.gap!.key;
	const expanded = focusEvents(flat, hits, new Map(), new Set([key]), true);
	assert.deepEqual(ids(expanded), [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
	assert.equal(expanded[0]?.gap?.open, true);
	assert.equal(expanded.at(-1)?.gap?.open, false);
	assert.equal(hits.size, 2);
});

test("树形保留命中及临时目标的祖先，分支和省略按钮各自展开", () => {
	// 第一棵树的末项命中，第二棵树没有命中，不能把两个分支的邻行拼在一起
	const tree = finishOutline([line(0, 0, undefined, 1), line(1, 1, 0, 8),
		...Array.from({ length: 7 }, (_, i) => line(i + 2, 2, 1)),
		line(9, 0, undefined, 14), ...Array.from({ length: 5 }, (_, i) => line(i + 10, 1, 9))]);
	const owner = new Map(tree.map(({ row }) => [row.id, row.sequence < 27 ? "first" : "second"]));
	const hits = new Set(["8"]);
	const first = focusEvents(tree, hits, owner, new Set(), false);
	assert.deepEqual(ids(first), [0, 1, 6, 7, 8]);
	assert.equal(first[2]!.gap?.count, 4);
	assert.equal(first[0]!.end, 6);
	assert.equal(first[1]!.lastChild, 5);
	assert.equal(first[5]!.parent, 1);

	// 从另一视图定位结果时，两边窗口保持独立，临时展示不改变命中数
	const revealed = focusEvents(tree, hits, owner, new Set(), false, "14");
	assert.deepEqual(ids(revealed), [0, 1, 6, 7, 8, 9, 12, 13, 14]);
	assert.equal(revealed.at(-1)!.parent, 6);
	assert.equal(hits.size, 1);

	// 没有主线发言的纯事件树保留无关根节点，手动展开时仍指向正确的上级
	const groups = focusEvents(tree, new Set(["5"]), new Map(), new Set(), false);
	const branch = groups.at(-1)!;
	assert.equal(branch.closed, true);
	assert.ok(branch.branch);
	const expanded = focusEvents(tree, new Set(["5"]), new Map(), new Set([branch.branch]), false);
	assert.deepEqual(ids(expanded).slice(-6), [9, 10, 11, 12, 13, 14]);
	assert.equal(expanded[expanded.at(-1)!.parent!]!.row.id, "9");
});

test("双行摘录与省略按钮共用像素坐标，落在第二行仍定位原事件", () => {
	const items = focusEvents(Array.from({ length: 9 }, (_, i) => line(i)), new Set(["4"]), new Map(), new Set(), true);
	const layout = eventLayout(items, 24, new Map([["4", { text: "命中" }]]));
	assert.equal(items[0]!.gap?.count, 2);
	assert.equal(layout.top(3), 72);
	assert.equal(layout.size(3), 48);
	assert.equal(layout.indexAt(119.5), 3);
	assert.equal(layout.indexAt(120), 4);
	assert.equal(layout.top(items.length), 192);
	assert.equal(layout.indexAt(192), items.length);

	// 清空搜索后移除摘录预留空间
	const restored = eventLayout(items, 24);
	assert.equal(restored.size(3), 24);
	assert.equal(restored.indexAt(96), 4);
});
