import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { IRow } from "../packages/engine/protocol.ts";
import { readingPlan } from "../packages/engine/reading-plan.ts";
import { conversation } from "../apps/workbench/conversation.ts";
import { conversationHits, searchLines } from "../apps/workbench/search-results.ts";

// 两条发言之间连续执行 18 项活动，末尾另有一组无关活动
const rows: IRow[] = Array.from({ length: 24 }, (_, sequence) => ({
	id: String(sequence), anchor: "a" + sequence, type: "event", sequence, title: "活动 " + sequence,
	kind: sequence === 0 ? "message.user" : sequence === 19 ? "message.assistant" : "tool"
}));
const chat = conversation(rows, new Map(rows.map(row => [row.id, row])), new Map());

test("命中窗口去重，保留发言和无关组，展开省略段不改变导航次序", () => {
	const hits = new Set(["10", "6"]);
	const initial = searchLines(chat, undefined, hits, new Map(), new Set());
	assert.deepEqual([...initial.opened], ["1"]);
	assert.deepEqual(initial.items.map(item => "activities" in item ? "组" + item.id : "count" in item ? "省略" + item.count : item.id),
		["0", "组1", "省略3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "省略6", "19", "组20"]);
	const expanded = searchLines(chat, undefined, hits, new Map([["20", true]]), new Set([initial.items[2]!.id]));
	assert.deepEqual(expanded.items.filter(item => "kind" in item).map(item => item.id),
		[...rows.slice(0, 13), ...rows.slice(19)].map(row => row.id));
	assert.deepEqual(conversationHits(chat, hits).map(row => row.id), ["6", "10"]);
	const closed = searchLines(chat, undefined, hits, new Map([["1", false]]), new Set());
	assert.deepEqual(closed.items.map(item => item.id), ["0", "1", "19", "20"]);
});

test("跨界回执只作操作上下文，独立命中及临时揭示仍可用", () => {
	const scope: IRow[] = rows.map(row => {
		if (row.sequence !== 4 && row.sequence !== 7) return row;
		const anchor = row.sequence === 4;
		return { ...row, endpoints: [{
			operation: "call", canonical: row.id, fact: row.id, entity: row.id, anchor,
			role: anchor ? "invocation" : "receipt", evidence: [0],
		}] };
	});
	const matches = new Map([[4, []], [7, []], [12, []]]);
	const filter = { unit: "operation", clock: "sequence", matches } as const;
	assert.deepEqual([...readingPlan(scope, filter).positions], [4, 7, 12]);
	assert.deepEqual([...readingPlan(scope, { ...filter, start: 5, end: 14 }).positions], [12]);
	const first = readingPlan(scope, { ...filter, start: 0, end: 7 });
	assert.equal(first.units.length, 1);
	assert.deepEqual([...first.context], [7]);

	// 明确的范围限制也适用于相邻行，零命中时可从外部单独跳到一个真实对象
	const allowed = new Set(["9", "12", "13"]);
	const visible = searchLines(chat, allowed, new Set(["12"]), new Map(), new Set());
	assert.deepEqual(visible.items.filter(item => "kind" in item).map(row => row.id), [...allowed]);
	assert.deepEqual(searchLines(chat, undefined, new Set(), new Map(), new Set()).items, []);
	const revealed = searchLines(chat, allowed, new Set(), new Map(), new Set(), "21");
	assert.deepEqual(revealed.items.filter(item => "kind" in item).map(row => row.id), ["21"]);
});
