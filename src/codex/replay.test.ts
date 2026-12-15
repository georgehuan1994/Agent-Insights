import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadSession } from "./source.js";
import { renderPage } from "../replay/build.js";
import { buildReplay, type IReplay } from "../replay/model.js";

/** 构造用于验证物理字节、行号与转义边界的合成记录 */
function sample(): string[] {
	const id = "11111111-1111-1111-1111-111111111111";
	return [
		JSON.stringify({ type: "session_meta", payload: { id, base_instructions: "PRIVATE_HEADER" } }),
		JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t" } }),
		JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: "PRIVATE_INSTRUCTION" } }),
		JSON.stringify({ type: "response_item", payload: { type: "reasoning", encrypted_content: "PRIVATE_THOUGHT" } }),
		' {"type":"response_item", "payload":{"type":"custom_tool_call","name":"exec","input":"查找","call_id":"a"}}  ',
		JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "a",
			output: "</script><script>unsafe()</script>$&" } }),
		JSON.stringify({ type: "compacted", payload: { replacement_history: ["PRIVATE_HISTORY"] } }),
		JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "ContextCompaction" } } }),
		JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "b",
			encrypted_content: "PRIVATE_CIPHER", arguments: '{"base_instructions":"PRIVATE_NESTED"}' } }),
		JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t", duration_ms: 1024 } }),
	];
}

/** 用真正的读取器验证 CRLF 和中文对行偏移的影响 */
function fixture(): IReplay {
	const root = mkdtempSync(join(tmpdir(), "insights-page-"));
	try {
		const path = join(root, "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");
		writeFileSync(path, sample().join("\r\n"));
		return buildReplay(loadSession(path, root));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** 检查无须改写的 JSONL 行逐字不变 */
function fidelity(): void {
	const entries = fixture().rounds[0]!.entries;
	assert.equal(entries.length, 5);
	const call = entries[1]!;
	assert.equal(call.title, "exec");
	assert.equal(call.lines[0]?.raw, sample()[4]);
	assert.equal(call.lines[1]?.line, 6);
	assert.equal(call.lines[1]?.offset, Buffer.byteLength(sample().slice(0, 5).join("\r\n") + "\r\n"));
	assert.equal(call.lines[1]?.masked, false);
	assert.equal(entries[3]?.status, "未见返回");
	assert.equal(entries[4]?.duration, 1024);
}

/** 检查 HTML 分隔符和敏感记录不会越过展示边界 */
function isolated(): void {
	const replay = fixture();
	assert.equal(replay.rounds[0]?.entries[2]?.lines[1]?.masked, true);
	assert.equal(replay.rounds[0]?.entries[3]?.lines[0]?.masked, true);
	const name = "</script><img src=x>$&";
	const page = renderPage(replay, name);
	assert.doesNotMatch(page, /PRIVATE_|<script>unsafe|<img src=x>/);
	assert.match(page, /default-src 'none'/);
	const data = /<script id="snapshot" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
	assert.ok(data?.[1]);
	assert.deepEqual(JSON.parse(data[1]), JSON.parse(JSON.stringify({ ...replay, name })));
}

test("buildReplay 保留 JSONL 原始空白、中文偏移和未返回状态", fidelity);
test("renderPage 限制展示字段并安全处理 script 结束标签", isolated);
