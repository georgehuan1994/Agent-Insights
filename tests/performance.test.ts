import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyTrace, validateTrace } from "../packages/engine/contract.js";
import { IndexStore, publish } from "../packages/engine/index-store.js";

test("十万项合成追踪支持分页、取消、选择与执行边界检查", async t => {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-bench-"));
	const file = join(root, "trace.sqlite");
	let db: IndexStore;
	t.after(() => {
		db?.close();
		rmSync(root, { recursive: true, force: true });
	});
	const trace = emptyTrace();

	// 固定并发区间和稀疏状态更新，避免以全空数据库代替大规模交互
	for (let i = 0; i < 100_000; i++) {
		trace.entities.push({
			id: "activity-" + i, kind: i % 250 === 0 ? "model" : "command", type: "span",
			title: "并行执行 " + i, sequence: i, start: i * 8, end: i * 8 + 43,
			outcome: i % 97 === 0 ? "failed" : "success", evidence: [{ path: "sample.log", line: i + 1 }],
		});
	}
	const started = performance.now();
	validateTrace(trace);
	publish(file, trace);
	const published = Math.round(performance.now() - started);
	db = new IndexStore(file);
	const page = await db.page("", 99_900, 2000);
	assert.equal(page.items.length, 100);
	assert.equal(page.total, 100_000);
	const controller = new AbortController();
	const pending = db.page("无匹配的全文条件", 0, 10, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal((await db.page("status:failed", 0, 2)).total, 1031);

	// 报告本机耗时，机器负载不作为算法正确性的断言
	const samples: number[] = [];
	for (let i = 0; i < 150; i++) {
		const then = performance.now();
		const item = db.entity("activity-" + ((i * 7919) % 100_000))!;
		const state = db.state(item, true);
		assert.ok(state.concurrentActivities.length <= 5);
		samples.push(performance.now() - then);
	}
	samples.sort((a, b) => a - b);
	t.diagnostic("构建 " + published + " ms，索引 " + Math.round(statSync(file).size / 1048576) + " MiB，选中对象与状态查询 P95 " + samples[142]!.toFixed(2) + " ms");
});
