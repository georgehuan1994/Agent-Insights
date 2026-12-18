import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { context, readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

/** 合成日志的单条 SDK 事件，第三项为可选的子代理实例标识 */
type Sample = [type: string, data: Record<string, unknown>, agentId?: string];

const session = "123e4567-e89b-42d3-a456-426614174000";

/**
 * 创建临时 Copilot 配置根，隔离本机历史
 * @param t 当前用例的清理上下文
 */
function workspace(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-copilot-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

/**
 * 生成每行相隔 100 毫秒的 SDK 日志，前驱链故意跨越并行工具
 * @param root 临时配置根
 * @param events 头部之后的原生记录
 * @param producer 写入 SDK 日志的软件
 * @param id 物理目录名
 */
function write(root: string, events: Sample[], producer = "copilot-agent", id = session) {
	const directory = join(root, "session-state", id);
	mkdirSync(directory, { recursive: true });
	const startTime = "2026-01-02T03:04:05.000Z";
	const head: Sample = ["session.start", { sessionId: id, producer, version: 1, startTime, copilotVersion: "0.0.0",
		selectedModel: "demo", context: { cwd: "D:\\demo" } }];
	const lines = [head, ...events].map(([type, data, agentId], i) => JSON.stringify({ id: "e" + i, type, data, agentId,
		timestamp: new Date(Date.parse(startTime) + 100 * i).toISOString(), parentId: i ? "e" + (i - 1) : null }));
	const path = join(directory, "events.jsonl");
	writeFileSync(path, lines.join("\r\n"));
	return path;
}

test("VS Code 和 CLI 共用事件格式，重复的轮次号不合并，工具提议与实际执行分开", async t => {
	const root = workspace(t);
	for (const producer of ["copilot-agent", "vscode-copilot-migration"]) {
		write(root, [
			["user.message", { content: "排查失败", transformedContent: "内部上下文" }],
			["assistant.turn_start", { turnId: "0" }],
			["assistant.message", { content: "", toolRequests: [{ name: "bash", toolCallId: "test" }] }],
			["tool.execution_start", { toolCallId: "test", toolName: "bash", arguments: { command: "pnpm test" } }],
			["tool.execution_start", { toolCallId: "read", toolName: "view", arguments: { path: "demo.txt" } }],
			["tool.execution_complete", { toolCallId: "read", success: true, result: { content: "内容" } }],
			["tool.execution_complete", { toolCallId: "test", success: true, shellExecution: { exitCode: 1 }, result: { content: "FAIL" } }],
			["assistant.turn_end", { turnId: "0" }],
			["user.message", { content: "复测" }],
			["assistant.turn_start", { turnId: "0", model: "demo-2" }],
			["tool.execution_start", { toolCallId: "test", toolName: "bash", arguments: { command: "pnpm test" } }],
			["tool.execution_complete", { toolCallId: "test", success: true, result: { content: "PASS" } }],
			["assistant.message", { content: "已通过", reasoningText: "内部推理", outputTokens: 8, messageId: "reply" }],
			["assistant.turn_end", { turnId: "0" }],
		], producer);
		const { sessions, trace } = await readPlugin(plugin, root, session);
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]?.title, "排查失败");
		assert.equal(sessions[0]?.workspace, "D:\\demo");
		assert.equal(trace.diagnostics.length, 0);
		assert.doesNotMatch(JSON.stringify(trace), /内部上下文|内部推理/);
		assert.deepEqual(trace.entities.filter(e => e.kind === "turn").map(e => e.title), ["demo", "demo-2"]);
		assert.deepEqual(trace.entities.filter(e => e.kind === "command").map(e => [
			e.title, e.text, e.outcome, e.end! - e.start!, e.evidence.map(ref => ref.line)
		]), [["pnpm test", "FAIL", "failed", 300, [5, 8]], ["pnpm test", "PASS", "success", 100, [12, 13]]]);
		assert.deepEqual(trace.measurements.map(m => [m.subject, m.metric, m.value]), [["e13", "copilot.contextOutput", 8]]);

		// 同一轮的并行命令与读取工具应为兄弟，下一轮的复测独立归属
		const parents = new Map(trace.relations.map(r => [r.to, r.from]));
		assert.deepEqual(["e2", "e4", "e5", "e10", "e11", "e13"].map(id => parents.get(id)), ["e1", "e2", "e2", "e9", "e10", "e10"]);
	}
});

test("权限拒绝、部分失败的文件编辑和未完成的工具调用各自保留证据", async t => {
	const root = workspace(t);
	write(root, [
		["permission.requested", { requestId: "p1", permissionRequest: { kind: "write" } }],
		["permission.completed", { requestId: "p1", result: { kind: "denied-by-rules" } }],
		["tool.execution_start", { toolCallId: "a", toolName: "edit" }],
		["tool.execution_complete", { toolCallId: "a", success: false, error: { message: "第二项失败" },
			fileEdits: [{ kind: "edit", path: "D:\\demo\\a.ts" }] }],
		["tool.execution_start", { toolCallId: "b", toolName: "view" }],
		["tool.execution_complete", { toolCallId: "c", success: true, result: { content: "孤立结果" } }],
	]);
	const { trace } = await readPlugin(plugin, root);
	const [permission, edit, pending, orphan] = trace.entities.slice(1);
	assert.equal(permission?.outcome, "denied");
	assert.deepEqual(permission?.evidence.map(r => r.line), [2, 3]);
	assert.equal(edit?.outcome, "failed");
	assert.equal(edit?.text, "第二项失败");
	assert.equal(trace.artifacts[0]?.path, "D:\\demo\\a.ts");
	assert.equal(trace.revisions[0]?.entity, edit?.id);
	assert.equal(trace.revisions[0]?.after, undefined);
	assert.equal(trace.revisions[0]?.evidence?.[0]?.line, 5);
	assert.equal(pending?.outcome, "pending");
	assert.equal(pending?.end, undefined);
	assert.equal(orphan?.type, "event");
	assert.equal(orphan?.text, "孤立结果");
	assert.equal(trace.diagnostics[0]?.entity, orphan?.id);
});

test("插话不重置主轮次，嵌套代理使用派发关系，同名工具按执行者隔离", async t => {
	const root = workspace(t);
	write(root, [
		["user.message", { content: "核对实现" }],
		["assistant.turn_start", { turnId: "0" }],
		["tool.execution_start", { toolName: "view", toolCallId: "read" }],
		["subagent.started", { toolCallId: "a", agentDisplayName: "审查" }, "a1"],
		["assistant.turn_start", { turnId: "0" }, "a1"],
		["subagent.started", { toolCallId: "b", parentId: "a1", agentDisplayName: "复核" }, "b1"],
		["tool.execution_start", { toolName: "view", toolCallId: "read" }, "b1"],
		["user.message", { content: "补充测试", delivery: "steering" }],
		["tool.execution_complete", { toolCallId: "read", success: true, result: { content: "摘要", detailedContent: "完整内容" } }],
		["tool.execution_complete", { toolCallId: "read", success: false }, "b1"],
		["subagent.completed", { toolCallId: "b" }, "b1"],
		["assistant.turn_end", { turnId: "0" }, "a1"],
		["subagent.completed", { toolCallId: "a" }, "a1"],
		["assistant.message", { content: "已核对" }],
		["assistant.turn_end", { turnId: "0" }],
	]);
	const { trace } = await readPlugin(plugin, root);
	assert.deepEqual(trace.diagnostics, []);
	const parents = new Map(trace.relations.map(r => [r.to, r.from]));
	assert.deepEqual(["e4", "e5", "e6", "e7", "e8", "e14"].map(id => parents.get(id)), ["e2", "e4", "e5", "e6", "e2", "e2"]);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.equal(tools[0]?.text, "完整内容");
	assert.match(tools[0]!.evidence[1]!.raw!, /"detailedContent":"完整内容"/);
	assert.deepEqual(tools.map(e => e.outcome), ["success", "failed"]);
});

test("第二个客户端加入时沿用进行中的执行，冷恢复不把新的同名工具接到旧记录上", async t => {
	const root = workspace(t);
	write(root, [
		["tool.execution_start", { toolName: "view", toolCallId: "a" }],
		["session.resume", { sessionWasActive: true }],
		["tool.execution_complete", { toolCallId: "a", success: true }],
		["tool.execution_start", { toolName: "view", toolCallId: "a" }],
		["session.resume", {}],
		["tool.execution_start", { toolName: "view", toolCallId: "a" }],
		["tool.execution_complete", { toolCallId: "a", success: false }],
	]);
	const { trace } = await readPlugin(plugin, root);
	const tools = trace.entities.filter(item => item.kind === "tool");
	assert.deepEqual(tools.map(e => [e.outcome, e.evidence.map(ref => ref.line)]), [
		["success", [2, 4]], ["unknown", [5]], ["failed", [7, 8]],
	]);
	assert.equal(tools[1]?.end, undefined);
	assert.deepEqual(trace.diagnostics.map(d => d.entity), ["e4"]);
});

test("同一执行者并发重用调用标识时拒绝猜测归属，取消状态保留到轮次结束", async t => {
	const root = workspace(t);
	write(root, [
		["assistant.turn_start", { turnId: "0" }],
		["tool.execution_start", { toolName: "view", toolCallId: "a" }],
		["tool.execution_start", { toolName: "view", toolCallId: "a" }],
		["tool.execution_complete", { toolCallId: "a", success: true }],
		["abort", { reason: "user_initiated" }],
		["assistant.turn_end", { turnId: "0" }],
	]);
	const { trace } = await readPlugin(plugin, root);
	assert.deepEqual(trace.entities.filter(e => e.kind === "tool").map(e => [e.type, e.outcome, e.evidence.length]), [
		["span", "unknown", 1], ["span", "unknown", 1], ["event", "success", 1],
	]);
	assert.equal(trace.entities.find(e => e.kind === "turn")?.outcome, "cancelled");
	assert.equal(trace.diagnostics.length, 2);
});

test("忽略空白聊天与无正文的 SDK 目录，拒绝身份冲突并在打开时重新检查", async t => {
	const root = workspace(t);
	const legacy = join(root, "workspaceStorage", "demo", "chatSessions");
	mkdirSync(legacy, { recursive: true });
	writeFileSync(join(legacy, "old.jsonl"), '{"kind":0,"v":{"version":3,"requests":[]}}');
	mkdirSync(join(root, "session-state", "empty"), { recursive: true });
	writeFileSync(join(root, "session-state", "empty", "workspace.yaml"), "summary: 只有索引");
	const path = write(root, [["user.message", { content: "password=sample" }]]);
	const { sessions } = await readPlugin(plugin, root);
	assert.equal(sessions.length, 1);
	assert.equal(sessions[0]?.title, session);

	// 模拟选择之后日志被替换，不能使用旧描述符继续读取另一会话
	writeFileSync(path, JSON.stringify({ type: "session.start", id: "other", data: { sessionId: "different" } }));
	const entry = sessions[0]!.entries[0]!;
	for await (const batch of plugin.source!.open(context(root), entry)) {
		assert.equal(batch.entities?.length, 0);
		assert.equal(batch.diagnostics?.[0]?.severity, "error");
	}
	const refreshed = await readPlugin(plugin, root);
	assert.equal(refreshed.sessions[0]?.entries.length, 0);
	assert.match(refreshed.sessions[0]!.notice!, /标识/);
});
