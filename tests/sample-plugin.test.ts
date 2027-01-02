import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("教学来源保留第 0 片，只有布尔值 true 才结束请求", async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-receipts-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

	// 每个请求的首片独立返回，最后一项模拟日志将布尔值写成字符串
	const tasks = [true, false, undefined, "false"].map((final, i) => ({
		id: "check-" + i, title: "Check", kind: "command", time: i, submit: "B" + i, part: 0, final,
	}));
	writeFileSync(join(root, "batch.log"), JSON.stringify({ session: "Demo", tasks }));
	const { trace } = await readPlugin(sample, root);
	assert.ok(trace);
	const receipts = trace.entities.flatMap(row => row.facts ?? []).filter(fact => fact.role === "receipt");
	assert.deepEqual(receipts.map(fact => [fact.part, fact.stage, fact.finalForRequest]), [
		[0, "completed", true], [0, "partial", false], [0, "partial", false], [0, "partial", false],
	]);
});

test("教学来源逐行检查任务并只报告安全定位", async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-tasks-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const path = join(root, "batch.log");
	const task = { id: "start", title: "Private text", kind: "event", time: 0, until: 0, tokens: 0 };
	const first = JSON.stringify({ session: "Demo", tasks: [task] });

	// 空批次不制造活动，零时刻、零耗时和零用量需要保留
	writeFileSync(path, first + '\n{"tasks":[]}\n');
	const { trace } = await readPlugin(sample, root);
	assert.deepEqual(trace?.entities.map(row => [row.id, row.start, row.duration]), [["start", 0, 0]]);
	assert.equal(trace?.measurements[0]?.value, 0);

	// 第一行可正常生成活动，第二行失败时仍应定位到实际出错的任务
	for (const [record, field] of [
		[{}, "tasks"], [{ tasks: null }, "tasks"], [{ tasks: {} }, "tasks"],
		[{ tasks: [null] }, "task"], [{ tasks: [[]] }, "task"], [{ tasks: ["Private text"] }, "task"],
		[{ tasks: [{ ...task, id: " " }] }, "id"], [{ tasks: [{ ...task, kind: 3 }] }, "kind"],
		[{ tasks: [{ ...task, title: null }] }, "title"], [{ tasks: [{ ...task, time: 0.5 }] }, "time"],
		[{ tasks: [{ ...task, until: -1 }] }, "until"],
	] as const) {
		writeFileSync(path, first + "\n" + JSON.stringify(record) + "\n");
		await assert.rejects(readPlugin(sample, root), {
			code: "source.format",
			args: { root: "default", path: "batch.log", line: 2, field, ...(field !== "tasks" && { pointer: "/tasks/0" }) },
		});
	}

	// 空行计入物理行号，同一行中较晚的坏记录保留自己的零基下标
	writeFileSync(path, first + "\n\n" + JSON.stringify({ tasks: [{ ...task, id: "next" }, null] }) + "\n");
	await assert.rejects(readPlugin(sample, root), {
		code: "source.format", args: { root: "default", path: "batch.log", line: 3, field: "task", pointer: "/tasks/1" },
	});
});
