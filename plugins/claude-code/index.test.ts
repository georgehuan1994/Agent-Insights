import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

const sessionId = "123e4567-e89b-42d3-a456-426614174010";
const prompt = { type: "user", uuid: "u1", cwd: "D:\\demo", entrypoint: "universe-editor", message: { content: "检查库存" } };

/**
 * 写入独立来源，保留主流和子代理不同的目录层次
 * @param t 测试上下文
 * @param rows 合成主文件记录
 */
function fixture(t: TestContext, rows: unknown[]) {
	const root = mkdtempSync(join(tmpdir(), "ai-claude-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "projects", "D--demo");
	const children = join(project, sessionId, "subagents");
	mkdirSync(children, { recursive: true });
	const body = rows.map(row => JSON.stringify({ sessionId, ...Object(row) })).join("\n");
	writeFileSync(join(project, sessionId + ".jsonl"), body);
	return { root, children };
}

/**
 * 构造带原始消息标识和本地用量的模型输出
 * @param uuid 物理行标识
 * @param id 模型消息标识
 * @param content 保留原始下标的内容块
 * @param tokens 当前行输出读数
 * @param stop 是否已报告停止原因
 */
function assistant(uuid: string, id: string, content: unknown[], tokens = 0, stop = false) {
	return { type: "assistant", uuid, message: { id, content, model: "demo", stop_reason: stop ? "end_turn" : null,
		usage: { input_tokens: 320, cache_creation_input_tokens: 1200, cache_read_input_tokens: 8000, output_tokens: tokens } } };
}

/**
 * 构造带行级工具回执的结果
 * @param id 对应声明 ID
 * @param toolUseResult 补充回执
 * @param sourceToolAssistantUUID 声明行 UUID
 */
function result(id: string, toolUseResult = {}, sourceToolAssistantUUID = "a1") {
	return { type: "user", sourceToolAssistantUUID, toolUseResult, uuid: "r_" + id,
		message: { content: [{ type: "tool_result", tool_use_id: id, content: "output-" + id }] } };
}

test("同一行的四个并行工具以原始块下标和调用 ID 配对乱序返回", async t => {
	const calls = ["a", "b", "c", "d"].map(id => ({ type: "tool_use", id, name: "Bash", input: { command: id } }));
	const { root } = fixture(t, [prompt, assistant("a1", "msg", [{ type: "thinking", thinking: "不可展示" }, ...calls]),
		...["a", "c", "d", "b"].map(id => result(id, { exitCode: id === "b" ? 1 : 0 }))]);
	const { trace, sessions } = await readPlugin(plugin, root);
	assert.equal(sessions[0]?.client, "UED");
	assert.equal(sessions[0]?.title, "检查库存");
	assert.equal(sessions[0]?.keys?.[0]?.value, sessionId);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 1);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(tools.map(e => e.evidence[0]?.block), [1, 2, 3, 4]);
	assert.deepEqual(tools.map(e => e.evidence[1]?.line), [3, 6, 4, 5]);
	assert.deepEqual(tools.map(e => e.attributes?.output), ["output-a", "output-b", "output-c", "output-d"]);
	assert.equal(tools[1]?.outcome, "failed");
	assert.equal(tools[1]?.keys?.[0]?.scope, sessionId);
	assert.ok(!JSON.stringify(trace).includes("不可展示"));
});

test("六份相同读数只计一次，变化组保留 0 到 353 的全部来源", async t => {
	const { root } = fixture(t, [prompt,
		...Array.from({ length: 6 }, (_, i) => assistant("a" + i, "first", [], 727)),
		...Array.from({ length: 5 }, (_, i) => assistant("b" + i, "second", [], i === 4 ? 353 : 0, i === 4))]);
	const { trace } = await readPlugin(plugin, root);
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.output").map(m => m.value), [727, 353]);
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.input").map(m => m.value), [9520, 9520]);
	const models = trace.entities.filter(e => e.kind === "model");
	assert.equal(models[0]?.evidence.length, 6);
	assert.deepEqual((models[1]?.attributes?.samples as any[]).map(sample => sample.usage.output_tokens), [0, 0, 0, 0, 353]);
	assert.equal(trace.measurements.filter(m => m.metric === "tokens.output")[1]?.evidence?.[0]?.line, 12);
});

test("独立子流复用调用 ID，元数据与回执核对派发关系", async t => {
	const agentId = "a7777777777777777";
	const call = { type: "tool_use", name: "Agent", id: "k" };
	const { root, children } = fixture(t, [prompt, assistant("a1", "first", [call]), result("k", { agentId, status: "completed" })]);
	const child = join(children, "agent-" + agentId);
	writeFileSync(child + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId: "k" }));
	writeFileSync(child + ".jsonl", [assistant("a1", "first", [{ ...call, name: "Read" }], 7), result("k")]
		.map(row => JSON.stringify({ ...row, agentId, sessionId, isSidechain: true })).join("\n"));
	const { trace } = await readPlugin(plugin, root);
	assert.equal(trace.actors.length, 2);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(tools.map(e => e.outcome), ["success", "success"]);
	assert.ok(trace.relations.some(r => r.from === tools[0]?.id && r.to === agentId && r.kind === "contains"));
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.output").map(m => m.value), [0, 7]);
});

test("文件历史读取保存的备份，压缩只保留边界和计量", async t => {
	const name = "012a3b4567c89def@v1";
	const call = { type: "tool_use", name: "Edit", id: "k", input: { file_path: "src/demo.ts" } };
	const { root } = fixture(t, [prompt, { type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: {} } },
		assistant("a1", "first", [call]), { type: "file-history-delta", messageId: "a1", snapshotMessageId: "u1",
			trackingPath: "src/demo.ts", backup: { backupFileName: name } },
		result("k", { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-A", "+B"] }] }),
		{ type: "system", subtype: "compact_boundary", compactMetadata: { postTokens: 21, preservedSegment: { anchorUuid: "summary" } } },
		{ type: "user", isCompactSummary: true, message: { content: "私有摘要" }, uuid: "summary" }]);
	const dir = join(root, "file-history", sessionId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), "A");
	const { trace } = await readPlugin(plugin, root);
	assert.equal(trace.revisions[0]?.before, "A");
	assert.equal(trace.revisions[1]?.patch, "@@ -1,1 +1,1 @@\n-A\n+B");
	assert.ok(trace.relations.some(r => r.kind === "checkpoint"));
	assert.equal(trace.measurements.find(m => m.metric === "context.tokens")?.value, 21);
	assert.ok(!JSON.stringify(trace).includes("私有摘要"));
});

test("重复声明和不符的来源 UUID 都保留为诊断", async t => {
	const tool = { type: "tool_use", name: "Bash", id: "k" };
	const { root } = fixture(t, [prompt, assistant("a1", "first", [tool, tool, { ...tool, id: "other" }]),
		result("k"), result("other", {}, "unknown")]);
	const { trace } = await readPlugin(plugin, root);
	assert.deepEqual(trace.diagnostics.map(d => d.candidates?.length), [2, 1]);
	assert.ok(trace.entities.filter(e => e.kind === "tool").every(e => e.outcome === "pending"));
});
