import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadSession } from "./source.js";
import { renderPage } from "../replay/build.js";
import { buildReplay } from "../replay/model.js";
import { projectReplay } from "../shared/projection.js";
import type { TCodexReplay } from "../shared/replay.js";

/** 构造含私密字段、中文文本和特殊 HTML 字符的会话记录 */
function sample(): string[] {
	const id = "11111111-1111-1111-1111-111111111111";

	// 让带额外空白和中文的调用紧邻含脚本结束标签的返回，用于核对原文与转义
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

/**
 * 从临时会话文件生成离线回放数据
 * @param lines 合成的逐行 JSON 记录，默认包含私密字段和特殊 HTML 字符
 */
function fixture(lines = sample()): TCodexReplay {
	const root = mkdtempSync(join(tmpdir(), "insights-page-"));
	try {
		const path = join(root, "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");

		// 使用 CRLF 分隔记录，测试换行符和多字节字符对后续行偏移的影响
		writeFileSync(path, lines.join("\r\n"));
		return buildReplay(loadSession(path, root));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** 验证回放保留原始行文本、字节偏移和工具执行状态 */
function fidelity(): void {
	const replay = fixture();
	assert.equal(replay.provider, "codex");
	assert.equal(replay.files[0]?.role, "main");
	assert.equal(replay.rounds[0]?.role, "native");
	const entries = replay.rounds[0]!.entries;
	assert.equal(entries.length, 5);
	const call = entries[1]!;
	assert.equal(call.origin, "native");
	assert.equal(call.lines[0]?.sourceKind, "codex");
	assert.equal(call.title, "exec");
	assert.equal(call.lines[0]?.raw, sample()[4]);
	assert.equal(call.lines[1]?.line, 6);

	// 返回行的位置应包含前五行的 UTF-8 字节及每一组 CRLF
	assert.equal(call.lines[1]?.offset, Buffer.byteLength(sample().slice(0, 5).join("\r\n") + "\r\n"));
	assert.equal(call.lines[1]?.masked, false);
	assert.equal(entries[3]?.status, "未见返回");
	assert.equal(entries[4]?.duration, 1024);
}

/** 验证条目耗时、轮次总耗时和子代理标识各自取自对应事件 */
function timing(): void {
	// 在完成事件中混入轮次耗时，命令仍应从起止时间计算耗时并保留零退出码
	const lines = sample().slice(0, 2);
	lines.push(JSON.stringify({ type: "event_msg", payload: {
		type: "item_completed", started_at_ms: 10, completed_at_ms: 61, duration_ms: 999,
		item: { type: "CommandExecution", exit_code: 0 },
	} }));

	// 新的活动类型仍能关联代理，逆序时间不能用于估算耗时
	const peer = "123e4567-e89b-12d3-a456-426614174002";
	lines.push(JSON.stringify({ type: "event_msg", payload: {
		type: "item_completed", started_at_ms: 61, completed_at_ms: 10,
		item: { type: "SubAgentActivity", kind: "waiting", agent_thread_id: peer },
	} }));
	lines.push(JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t", duration_ms: 0 } }));
	const entries = fixture(lines).rounds[0]!.entries;
	assert.equal(entries[1]?.status, "exit 0");
	assert.equal(entries[1]?.duration, 51);
	assert.equal(entries[2]?.kind, "agent_other");
	assert.equal(entries[2]?.peer, peer);
	assert.equal(entries[2]?.duration, undefined);
	assert.equal(entries[3]?.duration, 0);
}

/** 验证离线页面遮盖敏感记录并安全嵌入回放数据 */
function isolated(): void {
	const replay = fixture();
	assert.equal(replay.rounds[0]?.entries[2]?.lines[1]?.masked, true);
	assert.equal(replay.rounds[0]?.entries[3]?.lines[0]?.masked, true);

	// 在标题中也加入脚本结束标签和替换字符串，检查整个页面的嵌入结果
	const name = "</script><img src=x>$&";
	const page = renderPage(replay, name);
	assert.doesNotMatch(page, /PRIVATE_|<script>unsafe|<img src=x>/);
	assert.match(page, /default-src 'none'/);

	// 重新读取嵌入的 JSON，确认 HTML 转义没有改变快照内容
	const data = /<script id="snapshot" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
	assert.ok(data?.[1]);
	const snapshot = JSON.parse(data[1]);
	assert.deepEqual(snapshot, JSON.parse(JSON.stringify({ ...projectReplay(replay), name })));

	// 沿用旧版 Codex 离线格式，内部判别标记不进入嵌入的快照
	assert.equal("provider" in snapshot, false);
	assert.equal("role" in snapshot.files[0], false);
	assert.equal("role" in snapshot.rounds[0], false);
	const call = snapshot.rounds[0].entries[1];
	assert.equal("origin" in call, false);
	assert.equal("sourceKind" in call.lines[0], false);
}

test("buildReplay 保留 JSONL 原始空白、中文偏移和未返回状态", fidelity);
test("buildReplay 按记录类型读取命令耗时、代理身份和轮次总耗时", timing);
test("renderPage 限制展示字段并安全处理 script 结束标签", isolated);
