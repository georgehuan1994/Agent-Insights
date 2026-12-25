import { points } from "./fixtures/m0/endpoints.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { containsEvent, eventExcerpt, eventHeight, eventHit, eventLayout, finishOutline, focusEvents, operationAnchor, operationOutline, type IOutlineItem } from "../apps/workbench/event-search.ts";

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

/**
 * 按实测高度构造与虚拟列表一致的单列坐标，便于验证真实换行后的边界
 * @param heights 每一项从顶部到下一项的像素高度，含搜索摘录
 */
function measured(heights: number[]) {
	let start = 0;
	return eventLayout(heights.map(size => {
		const row = { start, size };
		start += size;
		return row;
	}));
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
	const layout = measured(items.map(item => eventHeight(item, 24, item.row.id === "4" ? { text: "命中" } : undefined)));
	assert.equal(items[0]!.gap?.count, 2);
	assert.equal(layout.top(3), 72);
	assert.equal(layout.size(3), 48);
	assert.equal(layout.indexAt(119.5), 3);
	assert.equal(layout.indexAt(120), 4);
	assert.equal(layout.top(items.length), 192);
	assert.equal(layout.indexAt(192), items.length);

	// 清空搜索后移除摘录预留空间
	const restored = measured(items.map(item => eventHeight(item, 24)));
	assert.equal(restored.size(3), 24);
	assert.equal(restored.indexAt(96), 4);
});

test("完整路径命中直接高亮，省略按钮和额外输出片段各占一行", () => {
	// 搜索省略按钮借用了首个活动的标识，但自身不应展示路径或命中片段
	const rows = Array.from({ length: 9 }, (_, i) => line(i));
	const path = "D:\\演示 目录\\" + "long-folder\\".repeat(25) + "verification.md";
	for (const { row } of rows) row.activity = { path };
	const items = focusEvents(rows, new Set(["4"]), new Map(), new Set(), true);
	const target = items[3]!;
	const match = { field: "input", text: "…long-folder\\verification.md", terms: ["verification.md"] };
	assert.equal(eventHeight(items[0]!, 24, match), 24);
	assert.equal(eventHeight(target, 24, match), 48);
	assert.equal(eventExcerpt(target.row, match), undefined);
	assert.equal(eventHeight(target, 24, { ...match, field: "output" }), 72);
	assert.equal(eventHeight(target, 24, { ...match, text: "unrelated" }), 72);
});

test("调整面板宽度和原地展开命令后，路径末行及后续行使用同一份实测坐标", () => {
	// 第二项为需自动换行的长路径，第三项为展开后增高的命令
	for (const [path, command] of [[48, 48], [108, 48], [108, 188], [48, 188]] as const) {
		const layout = measured([24, path, command, 24]);
		assert.equal(layout.indexAt(24 + path - .5), 1);
		assert.equal(layout.indexAt(24 + path), 2);
		assert.equal(layout.indexAt(24 + path + command - .5), 2);
		assert.equal(layout.top(3), 24 + path + command);
		assert.equal(layout.indexAt(layout.top(3)), 3);
		assert.equal(layout.indexAt(layout.top(4)), 4);
	}
	assert.equal(measured([]).indexAt(12), 0);
});

test("操作清单只合并范围内的互指回执，搜索结果可跨省略区定位原始端点", () => {
	const rows = Array.from({ length: 16 }, (_, i) => line(i).row);
	const request = { ...rows[5]!, endpoints: points("5") };
	const response = { ...rows[14]!, kind: "tool.result", endpoints: points("5", "14") };
	rows[5] = request;
	rows[14] = response;
	const empty = new Set<string>();
	const hits = new Set([response.id]);
	const items = operationOutline(rows, empty, empty, hits);
	const filtered = focusEvents(items, hits, new Map(), empty, true);
	const operation = filtered.find(item => containsEvent(item, response.id))!;

	// 仅回执命中时，前后文跟随合并后的操作位置，两端都能定位同一可见行
	assert.equal(items.length, 15);
	assert.equal(operation.row, request);
	assert.equal(operation.result, response);
	assert.ok(eventHit(operation, hits));
	assert.deepEqual(ids(filtered), [3, 4, 5, 6, 7]);
	assert.equal(operationAnchor(request, empty), undefined);
	assert.equal(operationAnchor(response, empty), undefined);
	assert.equal(operationOutline(rows.slice(8), empty, empty).find(item => containsEvent(item, "14"))?.row, response);
	assert.equal(operationOutline(rows.slice(0, 8), empty, empty)[5]?.result, undefined);
});

test("重复的结构行仅在常规浏览时收纳，诊断、异常、直接定位和查询不丢失", () => {
	const rows = ["session", "turn", "message.user", "model", "tool"].map((kind, i) =>
		({ ...line(i).row, kind, attributes: { sourceType: "assistant" } }));
	const empty = new Set<string>();
	const model = new Set(["3"]);
	assert.deepEqual(ids(operationOutline(rows, empty, empty)), [2, 4]);
	assert.deepEqual(ids(operationOutline(rows, empty, model)), [2, 3, 4]);
	assert.deepEqual(ids(operationOutline(rows, empty, empty, model)), [2, 3, 4]);
	assert.deepEqual(ids(operationOutline(rows, empty, empty, undefined, operationAnchor(rows[1], empty))), [1, 2, 4]);
	assert.deepEqual(ids(operationOutline(rows.slice(3), empty, empty)), [3, 4]);
	rows[3]!.outcome = "denied";
	assert.deepEqual(ids(operationOutline(rows, empty, empty)), [2, 3, 4]);
});
