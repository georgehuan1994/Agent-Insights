import { points } from "./fixtures/m0/endpoints.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compactLines } from "../apps/workbench/chat-lines.ts";
import { emptyTrace } from "../packages/engine/contract.ts";
import { IndexStore, publish } from "../packages/engine/index-store.ts";
import type { IRow } from "../packages/engine/protocol.ts";

/**
 * 创建按原始序号排列的辅助记录或工具样本
 * @param sequence 从零开始的记录位置
 * @param fields 本次要验证的关联、种类或异常状态
 */
function event(sequence: number, fields: Partial<IRow> = {}): IRow {
	return { id: String(sequence), anchor: "test", type: "event", title: "记录", sequence, actor: "main",
		kind: "sample.record", auxiliaryKind: fields.kind ? undefined : "metadata",
		attributes: { sourceType: "last-prompt" }, ...fields };
}

test("辅助组按原始相邻关系和执行者划分，提醒的零余量与临时揭示不丢失", () => {
	const reminder = event(2, { kind: "sample.reminder", auxiliaryKind: "metadata", attributes: { remainingTokens: 0 } });
	const lines = [event(0), event(1, { attributes: { sourceType: "atis-latch" } }), reminder, event(3, { actor: "child" }),
		event(4, { outcome: "failed" }), event(5, { outcome: "cancelled" }), event(6), event(7), event(9)];
	const warnings = new Set(["6"]);
	const expanded = new Set(["3"]);
	const { items } = compactLines(lines, expanded, warnings);
	assert.deepEqual(items[0], { id: "0", auxiliary: lines.slice(0, 3), remaining: 0, open: false });
	assert.deepEqual(items.map(line => "auxiliary" in line ? "组" + line.id : line.id), ["组0", "组3", "3", "4", "5", "6", "组7", "组9"]);

	// 两个不同定位入口都应临时展开第一组，退出后仍按原先的手动状态展示
	for (const view of [compactLines(lines, expanded, warnings, new Set(["1"])), compactLines(lines, expanded, warnings, undefined, "2")]) {
		assert.deepEqual(view.items.slice(1, 4), lines.slice(0, 3));
		assert.deepEqual(view.items[4], items[1]);
	}
	assert.deepEqual([...expanded], ["3"]);
});

test("并行调用逆序返回保留原始定位，单端命中和非互指记录独立展示", () => {
	const a = event(0, { kind: "tool", endpoints: points("0") });
	const b = event(1, { kind: "tool", endpoints: points("1") });
	const second = event(2, { kind: "tool.result", endpoints: points("1", "2"), outcome: "failed" });
	const first = event(3, { kind: "tool.result", endpoints: points("0", "3") });
	const orphan = event(4, { kind: "tool.result", endpoints: [] });
	const view = compactLines([a, b, second, first, orphan], new Set(), new Set());
	assert.deepEqual(view.items, [a, b, orphan]);
	assert.equal(view.owners.get("2"), b.id);
	assert.equal(view.results.get(a.id), first);
	assert.deepEqual(compactLines([b, first], new Set(), new Set()).items, [b, first]);
	const segments = [{ id: a.id, activities: [a] }, a, { id: first.id, activities: [first] }, first];
	assert.deepEqual(compactLines(segments, new Set(), new Set()).items, segments);
});

test("Codex 列表只关联唯一返回，独立执行项、重复输出与遮盖内容不会借用相邻命令", async t => {
	const root = mkdtempSync(join(tmpdir(), "activity-pairs-"));
	const path = join(root, "snapshot.sqlite");
	let db: IndexStore | undefined;
	t.after(() => {
		db?.close();
		rmSync(root, { recursive: true, force: true });
	});
	const trace = emptyTrace();
	const command = "pwsh -File .\\check.ps1";
	const calls = [
		event(0, { kind: "tool", title: "exec_command", attributes: { input: { cmd: command, description: "核对配置" }, output: "needle-output" } }),
		event(1, { kind: "command", attributes: { command } }),
		event(2, { kind: "tool.result", attributes: { output: "needle-output" } }),
		event(3, { kind: "tool", title: "exec_command", attributes: { input: { cmd: "echo " + "x".repeat(230) + " password=hidden_sample" } } }),
		event(4, { kind: "tool.result" }), event(5, { kind: "tool.result" })
	];
	trace.entities = calls.map(row => ({ ...row, evidence: [] }));
	trace.relations = [[2, 0], [4, 3], [5, 3]].map(([from, to]) => ({ from: String(from), to: String(to), kind: "respondsTo", confidence: "confirmed" }));
	publish(path, trace, undefined, undefined, id => id === "0" ? { action: { kind: "command.run", command: { raw: command },
		purposes: [{ source: "agent", role: "description", text: "核对配置" }] } } : undefined);
	db = new IndexStore(path);
	const { items } = await db.page("", 0, calls.length);
	assert.deepEqual(items.map(row => row.toolName), [undefined, undefined, "exec_command", undefined, undefined, undefined]);
	assert.equal(items[0]?.activity?.command?.description, "核对配置");
	assert.equal(items[1]?.activity?.command?.agent, undefined);
	assert.doesNotMatch(JSON.stringify(items), /hidden_sample/);

	// 调用详情回填的输出不能产生第二次命中，输入输出共同命中时分别保留对应端点
	assert.deepEqual((await db.page("output:needle-output", 0, 8)).items.map(row => row.id), ["2"]);
	assert.deepEqual((await db.page("input:check.ps1 output:needle-output", 0, 8)).items.map(row => row.id), ["0", "2"]);
});
