import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";
import { applyText } from "./edits.js";
import { Replay } from "./replay.js";

/**
 * 生成当前用例的独立 Code/User 目录
 * @param t 测试结束后清理合成资料
 */
function workspace(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-vscode-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scope = join(root, "workspaceStorage", "bookshop");
	const chat = join(scope, "chatSessions");
	const edit = join(scope, "chatEditingSessions", "demo");
	mkdirSync(chat, { recursive: true });
	mkdirSync(join(edit, "contents"), { recursive: true });
	return { root, scope, chat, edit };
}

/**
 * 生成不带末尾换行的完整操作日志
 * @param rows 按提交顺序排列的操作
 */
function lines(rows: unknown[]): string {
	return rows.map(row => JSON.stringify(row)).join("\n");
}

const entry = "workspaceStorage/bookshop/demo";
const initial = { kind: 0, v: { version: 3, sessionId: "demo", requests: [] } };
const response = ["requests", 0, "response"];

test("操作重放按最终数组计数，910 个响应片段、463 张卡片和 169 项模型提议独立保留", async t => {
	const { root, chat } = workspace(t);
	const cards = Array.from({ length: 463 }, (_, i) => ({ kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read_" + i }));
	const prose = Array.from({ length: 447 }, (_, i) => ({ value: "响应 " + i }));
	const toolCalls = cards.slice(0, 169).map((item, i) => ({
		id: item.toolCallId + "__vscode-" + i, name: "read_file", arguments: JSON.stringify({ filePath: "file-" + i }),
	}));
	const metadata = { toolCallRounds: [{ id: "round", toolCalls }],
		toolCallResults: { "read_0__vscode-0": { content: [{ value: "first result" }] } } };
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial,
		{ kind: 2, k: ["requests"], v: [{ requestId: "r", response: [], result: { metadata } }] },
		{ kind: 2, k: response, v: cards },
		{ kind: 2, k: response, i: 0, v: [...cards, ...prose] },
	]));
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.entities.filter(item => item.attributes?.responseIndex !== undefined).length, 910);
	assert.equal(trace.entities.filter(item => item.kind === "tool").length, 463);
	assert.equal(trace.entities.filter(item => item.kind === "copilot.toolCall").length, 169);
	assert.equal(trace.relations.filter(item => item.kind === "observes").length, 169);
	const first = trace.entities.find(item => item.kind === "tool")!;
	assert.equal(first.type, "observation");
	assert.deepEqual(first.evidence.map(item => item.line), [4, 3]);
	assert.equal(first.attributes?.output, "first result");
	assert.equal(first.attributes?.path, "file-0");
});

test("同一命令两次运行，按重写后卡片保留先失败后成功及交错的子代理归属", async t => {
	const { root, chat } = workspace(t);
	const command = (exitCode: number) => ({ kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "test-" + exitCode,
		isComplete: true, toolSpecificData: { kind: "terminal", commandLine: { original: "npm test -- price" }, terminalCommandState: { exitCode } } });
	const delegate = { kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "delegate", toolSpecificData: { kind: "subagent" } };
	const child = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", subAgentInvocationId: "delegate" };
	const original = [delegate, child, command(1), { ...child, toolCallId: "next" }];
	const request = { requestId: "r", timestamp: 10000, responseTimestamp: 10020, message: { text: "修复免运费边界" },
		promptTokens: 10400, completionTokens: 520, lastCallCompletionTokens: 160, elapsedMs: 24980, timeSpentWaiting: 10020 };
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial, { kind: 2, k: ["requests"], v: [request] },
		{ kind: 2, k: response, v: original },
		{ kind: 2, k: response, i: 0, v: [...original, command(0), { kind: "thinking", value: "private-thinking" }] },
		{ kind: 1, k: ["requests", 0, "modelState"], v: { value: 1, completedAt: 35000 } },
		{ kind: 1, k: ["inputState"], v: { text: "private-draft" } },
	]));
	const { trace } = await readPlugin(plugin, root, entry);
	const commands = trace.entities.filter(item => item.kind === "command");
	assert.deepEqual(commands.map(item => item.outcome), ["failed", "success"]);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 2);
	assert.equal(commands.every(item => item.actor === "Copilot"), true);
	const turn = trace.entities.find(item => item.kind === "turn")!;
	assert.deepEqual([turn.start, turn.end, turn.duration], [10000, 35000, 24980]);
	assert.deepEqual(trace.measurements.map(item => [item.mode, item.value]), [["gauge", 10400], ["cumulative", 520], ["gauge", 160]]);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
});

test("请求基线、两次游标边界及撤销停止点，内容按原始字节验证七位摘要", async t => {
	const { root, chat, edit } = workspace(t);
	const before = "return subtotal > 100 ? 0 : 8;\n";
	const after = "return subtotal >= 100 ? 0 : 8;\n";
	const resource = "file:///d%3A/Projects/bookshop/src/price.ts";
	const uri = { scheme: "file", path: "/d:/Projects/bookshop/src/price.ts" };
	const requestId = "r";
	const range = { startLineNumber: 1, startColumn: 18, endLineNumber: 1, endColumn: 18 };
	const timeline = { currentEpoch: 5, fileBaselines: [[resource + "::r", { uri, requestId, epoch: 2, content: before }]],
		operations: [{ type: "textEdit", uri, requestId, epoch: 3, edits: [{ range, text: "=" }] }],
		checkpoints: [{ checkpointId: "cp-1", epoch: 1, requestId }, { checkpointId: "cp-2", epoch: 4, requestId, undoStopId: "stop" }] };
	const state = { version: 2, timeline, initialFileContents: [[resource, "642e51f"]],
		recentSnapshot: { entries: [{ resource, originalHash: "642e51f", currentHash: "010e1aa", state: 0 }] } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [{ requestId, response: [{ kind: "undoStop", id: "stop" }] }] }));
	writeFileSync(join(edit, "contents", "642e51f"), before);
	writeFileSync(join(edit, "contents", "010e1aa"), after);
	for (const cursor of [3, 5]) {
		timeline.currentEpoch = cursor;
		writeFileSync(join(edit, "state.json"), JSON.stringify(state));
		const { trace } = await readPlugin(plugin, root, entry);
		assert.equal(trace.diagnostics.length, 0);
		assert.equal(trace.artifacts.length, 1);
		const change = trace.revisions.find(item => item.epoch === 3)!;
		assert.deepEqual([change.before, change.after, change.active, change.checkpoint], [before, after, cursor === 5, "cp-2"]);
		assert.equal(trace.revisions.at(-1)?.after, after);
		assert.equal(trace.relations.filter(item => item.kind === "references").length, 1);
	}
	writeFileSync(join(edit, "contents", "010e1aa"), "wrong hash");
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.revisions.at(-1)?.after, undefined);
	assert.match(trace.diagnostics[0]!.message, /摘要/);
});

test("SQLite 只读索引识别 CLI、Agent Host、云端和空窗口，重复会话 ID 依工作区区分", async t => {
	const { root, scope, chat } = workspace(t);
	const global = join(root, "globalStorage", "emptyWindowChatSessions");
	mkdirSync(global, { recursive: true });
	writeFileSync(join(global, "demo.json"), JSON.stringify(initial.v));
	writeFileSync(join(chat, "demo.jsonl"), JSON.stringify(initial));
	writeFileSync(join(chat, "demo.json"), "{invalid snapshot");
	writeFileSync(join(scope, "workspace.json"), JSON.stringify({ folder: "file:///d%3A/books" }));
	const entries = { demo: { title: "书店", sessionId: "demo", lastMessageDate: 30 },
		"agent-host-copilotcli:/untitled-other": { isExternal: true }, "copilotcli:/session": { isExternal: true },
		"vscode-chat-session://copilot-cloud-agent/cloud": { isExternal: true }, "empty": { isEmpty: true } };
	const db = new DatabaseSync(join(scope, "state.vscdb"));
	try {
		db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
		db.prepare("INSERT INTO ItemTable VALUES (?,?)").run("chat.ChatSessionStore.index", Buffer.from(JSON.stringify({ version: 1, entries })));
	} finally {
		db.close();
	}
	const { sessions, trace } = await readPlugin(plugin, root, entry);
	assert.equal(sessions.length, 6);
	assert.equal(sessions.find(item => item.id === entry)?.workspace, "file:///d:/books");
	assert.equal(sessions.find(item => item.id === entry)?.title, "书店");
	assert.equal(sessions.filter(item => item.entries.length > 0).length, 2);
	assert.ok(sessions.some(item => item.client === "Copilot CLI"));
	assert.ok(sessions.some(item => item.client?.includes("Agent Host")));
	assert.ok(sessions.some(item => item.client?.includes("云端")));
	assert.equal(trace.diagnostics.length, 0);
});

test("无效后缀终止回放，拒绝原型路径和稀疏数组，Delete 保持原数组长度", () => {
	const prefix = [initial, { kind: 2, k: ["requests"], v: [{}, {}, {}] }, { kind: 2, k: ["requests"], i: 2 },
		{ kind: 3, k: ["requests", 0] }, { kind: 1, k: ["title"], v: "valid" }, { kind: 3, k: ["title"] }];
	for (const bad of [initial, { kind: 2, k: ["requests"], i: 8 }, { kind: 1, k: ["__proto__", "unsafe"], v: true },
		{ kind: 1, k: ["requests", 8], v: {} }, { kind: 1, k: ["missing", "path"], v: 1 }]) {
		const result = new Replay("a.jsonl", lines([...prefix, bad, { kind: 1, k: ["requests"], v: [] }]));
		assert.deepEqual(result.state?.requests, [null, {}]);
		assert.equal(result.issue?.evidence?.[0]?.line, 7);
		assert.equal(Object.hasOwn(result.state!, "title"), false);
	}
	const partial = new Replay("a.jsonl", lines(prefix) + "\n{");
	assert.equal(partial.issue?.evidence?.[0]?.line, 7);
	const spaced = new Replay("a.jsonl", "\r\n" + lines(prefix).replaceAll("\n", "\r\n\r\n"));
	assert.equal(spaced.issue, undefined);
	assert.equal(spaced.evidence(["requests", 1])[0]?.line, 4);
	assert.equal(Object.hasOwn(Object.prototype, "unsafe"), false);
});

test("批量文本修改按 UTF-16 和 CRLF 定位，拒绝重叠或越界范围", () => {
	const replace = (line: number, start: number, end: number, text: string) => ({
		range: { startLineNumber: line, endLineNumber: line, startColumn: start, endColumn: end }, text,
	});
	assert.equal(applyText("😀a\r\nb", [replace(1, 3, 4, "A"), replace(2, 1, 2, "B")]), "😀A\r\nB");
	assert.equal(applyText("123", [replace(1, 1, 3, ""), replace(1, 2, 4, "")]), undefined);
	assert.equal(applyText("123", [replace(2, 1, 1, "")]), undefined);
});

test("跨请求摘要定位原轮次，重复卡片保留候选，模型汇总覆盖已有累计输出", async t => {
	const { root, chat } = workspace(t);
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "same", isComplete: true };
	const metadata = { toolCallRounds: [{ id: "round", toolCalls: [{ id: "same__vscode-1", name: "read_file" }] }] };
	const requests = [
		{ requestId: "r1", response: [{ ...card, isConfirmed: { type: 0 } }, card], result: { metadata } },
		{ requestId: "r2", result: { metadata: { summaries: [{ toolCallRoundId: "round", text: "private-summary" }] } }, completionTokens: 630,
			modelTotals: [{ inputTokens: 27600, outputTokens: 520, cachedTokens: 6000 }, { inputTokens: 3200, outputTokens: 110, cachedTokens: 500 }] },
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "summarizes").length, 1);
	assert.equal(trace.diagnostics[0]?.candidates?.length, 2);
	assert.deepEqual(trace.entities.filter(item => item.kind === "tool").map(item => item.outcome), ["denied", "unknown"]);
	assert.deepEqual(trace.measurements.map(item => item.value), [30800, 630, 6500]);
	assert.doesNotMatch(JSON.stringify(trace), /private-summary/);
});

test("循环委派停止展开，未出现的调用不会成为默认父工具", async t => {
	const { root, chat } = workspace(t);
	const task = (toolCallId: string, subAgentInvocationId: string) => ({
		kind: "toolInvocationSerialized", toolCallId, subAgentInvocationId, toolId: "runSubagent",
	});
	const requests = [{ requestId: "r", response: [task("a", "b"), task("b", "a"), task("c", "missing")] }];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 1);
	assert.ok(trace.diagnostics.some(item => item.message.includes("循环")));
	assert.ok(trace.diagnostics.some(item => item.message.includes("缺失")));
});
