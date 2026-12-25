import assert from "node:assert/strict";
import { test } from "node:test";
import { readingPlan, readingSlice, type TReadingRow } from "../packages/engine/reading-plan.js";

// 两个独立操作共用一行证据，第二个操作在窗口右端失败，不能继承第一个操作的成功状态
const row: TReadingRow = {
	id: "source", sequence: 0, kind: "tool", outcome: "success", start: 1, endpoints: [
		{ fact: "a", operation: "one", canonical: "a", entity: "source", anchor: true, role: "invocation",
			at: { clock: "unix", ms: 1 }, evidence: [0], outcome: "success", ordinal: 0 },
		{ fact: "b", operation: "two", canonical: "b", entity: "source", anchor: true, role: "execution",
			start: { clock: "unix", ms: 10 }, evidence: [0], outcome: "failed", ordinal: 1 },
	],
};

test("M6 同一载体的时点、异常与定位按端点判定", () => {
	const window = readingPlan([row], { unit: "operation", clock: "unix", start: 0, end: 10 });
	assert.equal(window.units.length, 1);
	assert.equal(window.context.has(0), false);
	assert.deepEqual([...window.contextFacts], ["b"]);
	assert.equal(window.counts.execution, 0);
	assert.equal(window.counts.invocation, 1);
	assert.deepEqual(window.issues, []);

	// 即使第一项成功也应找到第二项的异常，切换阅读单位后按原下标回到第二页
	const sequence = readingPlan([row], { unit: "entity", issues: true });
	assert.equal(sequence.units.length, 1);
	assert.deepEqual(sequence.issues, [0]);
	const all = readingPlan([row], { unit: "operation" });
	assert.equal(readingSlice(all, [row], 0, 1, "source", undefined, 1).metadata.offset, 1);
	assert.equal(readingSlice(all, [row], 1, 1, "source", "a").metadata.offset, 0);
});
