import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

const thread = "019b6000-1111-7000-8000-000000000001";
const branch = "019b6000-1111-7000-8000-000000000002";
const subagent = "019b6000-1111-7000-8000-000000000003";
const folder = "sessions/2026/12/10";
const stem = "rollout-2026-12-10T08-00-00-";

/**
 * 创建独立来源并为每份测试材料写入真实序号和 CRLF
 * @param t 测试上下文
 */
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ai-codex-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, folder), { recursive: true });
	mkdirSync(join(root, "archived_sessions"));
	return {
		root,
		/**
		 * 写入一份可选压缩的物理日志
		 * @param id 文件名中的单段或双段 ID
		 * @param rows 从首行开始排列的记录
		 * @param first 第一条记录的序号
		 * @param compress 是否使用 Zstandard
		 */
		write(id: string, rows: unknown[], first = 0, compress = false) {
			const name = stem + id + ".jsonl";
			const lines = rows.map((row, i) => JSON.stringify({ ordinal: first + i, ...Object(row) }) + "\r\n");
			const bytes = Buffer.from(lines.join(""));
			const path = join(root, compress ? "archived_sessions" : folder, name + (compress ? ".zst" : ""));
			writeFileSync(path, compress ? zstdCompressSync(bytes) : bytes);
			return { lines, path };
		}
	};
}

/**
 * 包装事件通知
 * @param type 事件类别
 * @param data 附加字段
 */
function event(type: string, data = {}) {
	return { type: "event_msg", payload: { type, turn_id: "turn_1", ...data } };
}

const header = { type: "session_meta", payload: { id: thread, cwd: "D:\\库存", originator: "Codex Desktop", base_instructions: "隐藏指令" } };

test("历史分支用解压字节和排他序号同时截断，507 + 169 行只还原 669 条", async t => {
	const { write, root } = fixture(t);
	const rows = Array.from({ length: 506 }, (_, i) => event("sample_" + (i + 1)));
	const { lines } = write(thread, [header, ...rows], 0, true);
	const base = { thread_id: thread, end_ordinal_exclusive: 500, end_byte_offset: Buffer.byteLength(lines.slice(0, 500).join("")) };
	const meta = { ...header, payload: { ...header.payload, history_base: base } };
	const next = write(thread + "_" + branch, [meta, ...rows.slice(0, 168)], 500);

	// 状态库中的路径只能选中已枚举的入口
	const db = new DatabaseSync(join(root, "state_5.sqlite"));
	db.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
	db.prepare("INSERT INTO threads VALUES(?,?)").run(thread, next.path);
	db.close();
	const { trace, sessions } = await readPlugin(plugin, root, branch);
	assert.equal(sessions.length, 1);
	assert.equal(sessions[0]?.entries.length, 2);
	assert.equal(sessions[0]?.preferred, branch);
	assert.equal(sessions[0]?.client, "Codex Desktop");
	assert.equal(trace.entities[0]?.attributes?.records, 669);
	assert.equal(trace.entities.length, 669);
	assert.ok(!trace.entities.some(e => e.title === "sample_500"));
	assert.ok(!JSON.stringify(trace).includes("隐藏指令"));

	// 相同的序号无法掩盖一个字节的偏差
	base.end_byte_offset--;
	write(thread + "_" + branch, [meta], 500);
	await assert.rejects(readPlugin(plugin, root, branch), /字节/);
});

test("并行命令独立计时，执行条目不依照文本或时间猜测调用方", async t => {
	const { root, write } = fixture(t);
	const windows = [[8324, 9813], [8185, 9865], [8277, 9895]] as const;
	const calls = windows.map((_, i) => ({ type: "response_item", payload: {
		type: "function_call", call_id: "call_" + i, name: "exec_command", arguments: '{"cmd":"pnpm test"}'
	} }));
	const commands = windows.map(([started_at_ms, completed_at_ms], i) => event("item_completed", {
		started_at_ms, completed_at_ms, item: { type: "CommandExecution", id: "cmd_" + i, command: ["pnpm", "test"], exit_code: i }
	}));
	const results = [2, 0, 1].map(i => ({ type: "response_item", payload: { type: "function_call_output", call_id: "call_" + i, output: i } }));
	write(thread, [header, event("task_started"), ...calls, ...commands, ...results, event("task_complete")]);
	const { trace } = await readPlugin(plugin, root);
	const runs = trace.entities.filter(e => e.kind === "command");
	assert.equal(Math.max(...runs.map(e => e.end!)) - Math.min(...runs.map(e => e.start!)), 1710);
	assert.equal(runs.reduce((sum, run) => sum + run.duration!, 0), 4787);
	assert.equal(runs[1]?.outcome, "failed");
	assert.equal(trace.diagnostics.filter(d => d.candidates?.length === 3).length, 3);
	const turn = trace.entities.find(e => e.kind === "turn");
	assert.ok(runs.every(e => trace.relations.some(r => r.from === turn?.id && r.to === e.id)));
	assert.deepEqual(trace.entities.filter(e => e.kind === "tool").map(e => e.attributes?.output), [0, 1, 2]);
});

test("区分继承片段、同一响应的重复明细、压缩读数和独立文件变更", async t => {
	const { root, write } = fixture(t);
	const usage = { type: "token_usage_record", payload: { response_id: "r", usage: { input_tokens: 7, output_tokens: 3 } } };
	const child = event("item_completed", { item: { type: "SubAgentActivity", id: "item_1", kind: "started", agent_thread_id: subagent } });
	const file = event("item_completed", { item: { type: "FileChange", id: "item_2", status: "completed",
		changes: { "src/demo.ts": { type: "update", unified_diff: "@@\n-A\n+B" } } } });
	write(thread, [header, event("task_started"), usage, usage, child, file,
		{ type: "compacted", payload: { compaction_response_id: "r", replacement_history: ["私有历史"] } },
		event("token_count", { info: { last_token_usage: { total_tokens: 21 } } }), event("task_complete")]);
	write(subagent, [{ type: "session_meta", payload: { id: subagent, parent_thread_id: thread, subagent_history_start_ordinal: 3 } },
		header, usage, event("task_started"), event("task_complete")]);
	const { trace } = await readPlugin(plugin, root, thread);
	assert.equal(trace.actors.length, 2);
	assert.equal(trace.entities.filter(e => e.kind === "model").length, 1);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 2);
	assert.equal(trace.measurements.filter(m => m.mode === "delta").reduce((s, m) => s + m.value, 0), 10);
	assert.equal(trace.measurements.find(m => m.mode === "gauge")?.value, 21);
	assert.equal(trace.revisions[0]?.patch, "@@\n-A\n+B");
	assert.equal(trace.revisions[0]?.evidence?.[0]?.pointer, "/payload/item/changes/src~1demo.ts");
	assert.ok(!JSON.stringify(trace).includes("私有历史"));
});
