import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import { compactLines } from "../apps/workbench/chat-lines.js";
import { compactionReadings } from "../apps/workbench/compaction-readings.js";
import { emptyTrace } from "../packages/engine/contract.js";
import { IndexStore, publish } from "../packages/engine/index-store.js";
import { publishSnapshot } from "../packages/engine/snapshot.js";
import claude from "../plugins/claude-code/index.js";
import { compactionLog, compactionSession } from "./fixtures/compaction.js";

/**
 * 隔离本次测试的合成日志和派生快照
 * @param t 当前用例，所有连接关闭后清理目录
 */
function directory(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ai-compaction-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
	return root;
}

test("压缩活动可定位且独立加载遮盖后的摘要和按原始顺序保留的两条消息", async t => {
	const root = directory(t);
	const folder = join(root, "projects", "D--demo");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, compactionSession + ".jsonl"), compactionLog());
	const { trace } = await readPlugin(claude, root);
	assert.ok(trace);
	const file = join(root, "session.sqlite");
	publishSnapshot(file, "sample", claude, trace, []);
	const index = new IndexStore(file);
	try {
		const activities = (await index.page("", 0, 100)).items;
		const marks = activities.filter(item => item.kind === "compaction");
		assert.equal(marks.length, 1);
		const mark = marks[0]!;
		assert.ok(compactLines(activities, new Set(), new Set()).items.includes(mark));
		assert.equal(mark.text, undefined);
		const short = index.detail(mark.id, false, true)!;
		assert.deepEqual(short.compaction, { summaryState: "masked", retainedCount: 2, unresolved: 1 });
		assert.equal(short.entity.text, undefined);
		assert.equal(short.entity.attributes?.retainedMessages, undefined);

		// 未保留的助手发言恰好夹在两条保留消息之间，禁止通过首尾位置推测
		const detail = index.detail(mark.id, false)!;
		assert.match(detail.entity.text!, /^已经定位重复点击。\n下一步检查焦点。/);
		assert.doesNotMatch(JSON.stringify(detail), /sample-secret-value/);
		assert.equal(detail.entity.attributes?.retainedMessages, undefined);
		const page = index.retained(mark.id, 0);
		assert.deepEqual(page.items.map(item => item.text), ["检查菜单关闭行为", "保留键盘操作"]);
		assert.ok(page.items.every(item => item.entity && item.role === "user" && index.entity(item.entity)?.text === item.text));
		assert.equal(page.nextOffset, undefined);
		assert.equal(compactionReadings(mark).percent, "75%");
		assert.deepEqual(index.retained(mark.id, -1).items, []);
		assert.deepEqual(index.retained(page.items[0]!.entity!, 0).items, []);
	} finally {
		index.close();
	}
});

test("保留清单独立于摘要可见性，分页只返回已核实的片段和链接", t => {
	const root = directory(t);
	const trace = emptyTrace();
	const file = join(root, "messages.sqlite");
	const fragments = Array.from({ length: 21 }, (_, i) => ({ role: "assistant", text: "片段 " + i, partial: true }));
	trace.entities.push(
		{ type: "event", kind: "message.user", id: "source", sequence: 1, title: "提问", text: "未保留全文", evidence: [] },
		{ type: "event", kind: "compaction", id: "compact", sequence: 2, title: "压缩", evidence: [],
			attributes: { summaryState: "encrypted", retainedCount: 22, retainedMessages: [
				...fragments, { role: "user", entity: "source", partial: true, text: "片段 api_key=test-private-key" }
			] } }
	);
	// 不确定的原活动链接不能用于回填片段正文或展示跳转
	trace.relations.push({ from: "compact", to: "source", kind: "retains", confidence: "inferred" });
	publish(file, trace);
	const index = new IndexStore(file);
	try {
		assert.equal(index.detail("compact", false)?.compaction?.summaryState, "encrypted");
		const first = index.retained("compact", 0);
		assert.equal(first.items.length, 20);
		assert.equal(first.nextOffset, 20);
		const last = index.retained("compact", first.nextOffset);
		assert.equal(last.items.length, 2);
		assert.equal(last.nextOffset, undefined);
		assert.equal(last.items[0]?.text, "片段 20");
		assert.equal(last.items[1]?.entity, undefined);
		assert.doesNotMatch(JSON.stringify(last), /未保留全文|test-private-key/);
	} finally {
		index.close();
	}
});

test("上下文估值、响应总量、缺失值与零基数都不能计算精确降幅", () => {
	const readings = { contextBefore: 112_000, contextBeforeQuality: "measured", contextAfter: 32_000, contextAfterQuality: "estimated" };
	for (const patch of [{}, { contextBeforeQuality: "response", contextAfterQuality: "measured" },
		{ contextAfter: undefined }, { contextBefore: 0, contextAfterQuality: "measured" }]) {
		const info = compactionReadings({ attributes: { ...readings, ...patch } });
		assert.equal(info.percent, undefined);
		assert.equal(info.released, undefined);
	}
});
