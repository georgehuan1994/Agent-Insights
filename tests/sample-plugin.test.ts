import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import sample from "../examples/my-agent/index.js";
import { IndexStore } from "../packages/engine/index-store.js";
import { publishSnapshot } from "../packages/engine/snapshot.js";

test("批次任务快照的扩展字段与结构条件在发布后仍能联合检索", async t => {
	const { trace } = await readPlugin(sample, "examples/my-agent/fixtures");
	assert.ok(trace);

	// 不允许未声明属性、嵌套对象或超长内容随查询投影扩散
	const a = trace.entities.find(row => row.id === "first")!;
	const b = trace.entities.find(row => row.id === "second")!;
	a.attributes = { ...a.attributes, privateField: "hidden-value" };
	b.attributes = { ...b.attributes, model: "x".repeat(257), internal: { key: "foreign" } };
	const plugin = {
		...sample, contributes: {
			...sample.contributes,
			fields: [...sample.contributes!.fields!, ...["model", "internal"].map(id => ({
				id, type: "string" as const, label: { key: "stage" }, searchable: true,
			}))],
		},
	};
	const folder = mkdtempSync(join(tmpdir(), "ainsights-sample-"));
	let db: IndexStore | undefined;
	t.after(() => {
		db?.close();
		rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
	});
	const path = join(folder, "sample.sqlite");
	publishSnapshot(path, "sample", plugin, trace, []);
	db = new IndexStore(path);

	// 对同一份发布后的快照核对直接操作查询和工作台搜索，两次执行不能借用彼此的状态
	for (const [q, expected] of [
		["command:vitest", 2],
		["command:vitest stage:回归 executionStatus:success", 1],
		["command:vitest stage:复现 executionStatus:success", 0],
		["command:vitest privateField:hidden-value", 0],
		["command:vitest model:xxxx", 0],
		["command:vitest internal:foreign", 0],
	] as const) {
		assert.equal(db.operations({ q })?.total, expected, q);
		assert.equal((await db.page(q, 0, 10)).total, expected, q);
	}
});
