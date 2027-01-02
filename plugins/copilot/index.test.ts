import { readPlugin } from "@agent-insights/testing";
import { caption, previews, readSource, sourceContext } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import plugin from "./index.js";

/** 合成日志的单条 SDK 事件，第三项为可选的子代理实例标识 */
type TSample = [type: string, data: Record<string, unknown>, agentId?: string];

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
function write(root: string, events: TSample[], producer = "copilot-agent", id = session) {
	const directory = join(root, "session-state", id);
	mkdirSync(directory, { recursive: true });
	const startTime = "2026-01-02T03:04:05.000Z";
	const head: TSample = ["session.start", { sessionId: id, producer, version: 1, startTime, copilotVersion: "0.0.0",
		selectedModel: "demo", context: { cwd: "D:\\demo" } }];
	const lines = [head, ...events].map(([type, data, agentId], i) => JSON.stringify({ id: "e" + i, type, data, agentId,
		timestamp: new Date(Date.parse(startTime) + 100 * i).toISOString(), parentId: i ? "e" + (i - 1) : null }));
	const path = join(directory, "events.jsonl");
	writeFileSync(path, lines.join("\r\n"));
	return path;
}

test("SDK 附件逐张引用原始资产，配对后的工具只登记一次相同输出", async t => {
	const root = workspace(t);
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
	const png = { type: "image", mimeType: "image/png", data };
	const path = "D:\\demo\\private.png";
	write(root, [
		["session.binary_asset", { ...png, assetId: "img" }],
		["user.message", { content: "", attachments: [
			{ type: "blob", mimeType: "image/png", assetId: "img" }, { type: "file", path },
			{ type: "file", path, mimeType: "image/png", assetId: "later" },
			{ type: "file", path: "D:\\demo\\note.txt" }, { ...png, hidden: true },
		] }],
		["tool.execution_start", { toolCallId: "t", toolName: "view" }],
		["tool.execution_complete", { toolCallId: "t", success: true, result: { contents: [
			png, { type: "resource", resource: { mimeType: "image/png", blob: data } },
		],
			binaryResultsForLlm: [png, { type: "image", omittedReason: "too_large" }] } }],
		["assistant.message", { attachments: [png] }],
		["assistant.message", { attachments: [png], isPrivate: true }],
		["session.binary_asset", { ...png, assetId: "later" }],
		["user.message", { attachments: [png], source: "skill-demo" }],
	]);

	// 图片数据通过登记服务提供，普通活动和证据里不含原图和附件地址
	const { sessions } = await readSource(plugin, root, session);
	const ctx = sourceContext(t, plugin, root);
	const seen: [string, number | undefined, string | undefined, string | undefined][] = [];
	ctx.image = (id, ref, value, source) => seen.push([id, ref.line, value, source]);
	for await (const batch of plugin.source.open(ctx, sessions[0]!.entries[0]!)) {
		assert.equal(batch.entities?.find(item => item.id === "e5")?.kind, "message.assistant");
		assert.doesNotMatch(JSON.stringify(batch), /iVBORw0K|private\.png/);
	}

	// 同一回执里两张相同图片均应保留，只有另一份表示中的副本被去除
	assert.deepEqual(seen.sort(([a], [b]) => a.localeCompare(b)), [
		["e2", 2, data, undefined], ["e2", 3, path, "file"], ["e2", 8, data, undefined],
		["e3", 5, data, undefined], ["e3", 5, data, undefined], ["e3", 5, undefined, undefined], ["e5", 6, data, undefined],
	]);
});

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
		const { sessions, trace } = await readSource(plugin, root, session);
		assert.equal(sessions.length, 1);
		assert.equal(caption(plugin, sessions[0]?.label), "排查失败");
		assert.equal(sessions[0]?.workspace, "D:\\demo");
		assert.equal(trace.diagnostics.length, 0);
		assert.match(trace.entities.find(item => item.id === "e1")!.evidence[0]!.raw!, /内部上下文/);
		assert.match(trace.entities.find(item => item.id === "e13")!.evidence[0]!.raw!, /内部推理/);
		assert.equal(trace.entities.find(item => item.id === "e13")?.text, "已通过");
		assert.deepEqual(trace.entities.filter(e => e.kind === "turn").map(e => caption(plugin, e.label)), ["demo", "demo-2"]);
		assert.deepEqual(trace.entities.filter(e => e.kind === "command").map(e => [
			caption(plugin, e.label), e.text, e.status, e.end! - e.start!, e.evidence.map(ref => ref.line)
		]), [["pnpm test", "FAIL", "failed", 300, [5, 8]], ["pnpm test", "PASS", "success", 100, [12, 13]]]);
		assert.deepEqual(trace.measurements.map(m => [m.subject, m.metric, m.value]), [["e13", "copilot.contextOutput", 8]]);

		// 同一轮的并行命令与读取工具应为兄弟，下一轮的复测独立归属
		const parents = new Map(trace.relations.map(r => [r.to.id, r.from.id]));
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
	const { trace } = await readSource(plugin, root);
	const [permission, edit, pending, orphan] = trace.entities.slice(1);
	assert.equal(permission?.status, "denied");
	assert.deepEqual(permission?.evidence.map(r => r.line), [2, 3]);
	assert.equal(edit?.status, "failed");
	assert.equal(edit?.text, "第二项失败");
	assert.equal(trace.artifacts[0]?.path, "D:\\demo\\a.ts");
	assert.equal(trace.revisions[0]?.entity, edit?.id);
	assert.equal(trace.revisions[0]?.after, undefined);
	assert.equal(trace.revisions[0]?.evidence?.[0]?.line, 5);
	assert.equal(pending?.status, "pending");
	assert.equal(pending?.end, undefined);
	assert.equal(orphan?.type, "event");
	assert.equal(orphan?.text, "孤立结果");
	assert.equal(trace.diagnostics[0]?.entity, orphan?.id);
});

test("权限与工具同号时各自配对，只有工具完成能登记文件和退出码", async t => {
	const root = workspace(t);
	// 同一执行者同时等待两种事件，权限结果中夹带的工具字段不代表实际执行
	write(root, [
		["tool.execution_start", { toolCallId: "x", toolName: "bash", arguments: { command: "pnpm test" } }],
		["permission.requested", { requestId: "x", toolCallId: "x", permissionRequest: { kind: "shell" } }],
		["permission.completed", { requestId: "x", result: { kind: "approved-once" }, shellExecution: { exitCode: 9 },
			fileEdits: [{ kind: "edit", path: "ignored.txt" }] }],
		["tool.execution_complete", { toolCallId: "x", result: { content: "摘要", detailedContent: "完整输出" },
			success: true, shellExecution: { exitCode: 0 }, fileEdits: [{ kind: "edit", path: "report.txt" }] }],
	]);
	const { trace } = await readSource(plugin, root);
	const [command, permission] = trace.entities.slice(1);
	assert.deepEqual(permission?.evidence.map(ref => ref.line), [3, 4]);
	assert.equal(permission?.attributes?.decision, "approved-once");
	assert.equal(permission?.attributes?.exitCode, undefined);
	assert.deepEqual(command?.evidence.map(ref => ref.line), [2, 5]);
	assert.equal(command?.attributes?.exitCode, 0);
	assert.equal(command?.text, "完整输出");
	assert.deepEqual(trace.artifacts.map(file => file.path), ["report.txt"]);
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
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.diagnostics, []);
	const parents = new Map(trace.relations.map(r => [r.to.id, r.from.id]));
	assert.deepEqual(["e4", "e5", "e6", "e7", "e8", "e14"].map(id => parents.get(id)), ["e2", "e4", "e5", "e6", "e2", "e2"]);
	assert.equal(trace.entities.find(e => e.id === "e8")?.attributes?.displayName, "用户补充");
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.equal(tools[0]?.text, "完整内容");
	assert.match(tools[0]!.evidence[1]!.raw!, /"detailedContent":"完整内容"/);
	assert.deepEqual(tools.map(e => e.status), ["success", "failed"]);
});

test("代理标识冲突时单列结果，缺少结束代理标识时按唯一派发匹配并清理归属", async t => {
	const root = workspace(t);
	write(root, [
		["subagent.started", { toolCallId: "a" }, "worker1"],
		["subagent.started", { toolCallId: "b" }, "worker2"],
		["subagent.completed", { toolCallId: "a" }, "worker2"],
		["assistant.message", { content: "继续审查" }, "worker1"],
		["assistant.message", { content: "继续复核" }, "worker2"],
		["user.message", { content: "补查用量" }, "worker1"],
		["assistant.turn_start", { turnId: "0", parentToolCallId: "a" }],
		["subagent.failed", { toolCallId: "a", error: "执行失败" }],
		["assistant.message", { content: "后续独立消息" }, "worker1"],
		["assistant.message", { content: "结束后抵达", parentToolCallId: "a" }],
		["subagent.completed", { toolCallId: "b" }, "worker2"],
	]);
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.entities.filter(item => item.kind === "agent").map(item =>
		[item.type, item.status, item.evidence.map(ref => ref.line)]), [
		["span", "failed", [2, 9]], ["span", "success", [3, 12]], ["event", "success", [4]],
	]);
	assert.deepEqual(trace.diagnostics.map(d => d.entity), ["e3"]);
	assert.match(caption(plugin, trace.diagnostics[0]!.message), /代理起止标识不一致/);

	// 误报结束后两个代理均继续工作，正确结束后按代理或派发标识都不会挂回旧任务
	assert.deepEqual(trace.relations.filter(r => r.kind === "contains").map(r => [r.from.id, r.to.id]), [["e1", "e4"], ["e2", "e5"], ["e1", "e6"], ["e1", "e7"]]);
	const turn = trace.entities.find(item => item.kind === "turn");
	assert.equal(turn?.status, "unknown");
	assert.equal(turn?.end, undefined);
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
	const { trace } = await readSource(plugin, root);
	const tools = trace.entities.filter(item => item.kind === "tool");
	assert.deepEqual(tools.map(e => [e.status, e.evidence.map(ref => ref.line)]), [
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
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.entities.filter(e => e.kind === "tool").map(e => [e.type, e.status, e.evidence.length]), [
		["span", "unknown", 1], ["span", "unknown", 1], ["event", "success", 1],
	]);
	assert.equal(trace.entities.find(e => e.kind === "turn")?.status, "cancelled");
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
	const { sessions } = await readSource(plugin, root);
	assert.equal(sessions.length, 1);
	assert.equal(caption(plugin, sessions[0]?.label), "password=〔内容已遮盖〕");

	// 模拟选择之后日志被替换，不能使用旧描述符继续读取另一会话
	writeFileSync(path, JSON.stringify({ type: "session.start", id: "other", data: { sessionId: "different" } }));
	const entry = sessions[0]!.entries[0]!;
	for await (const batch of plugin.source.open(sourceContext(t, plugin, root), entry)) {
		assert.equal(batch.entities?.length, 0);
		assert.equal(batch.diagnostics?.[0]?.severity, "error");
	}
	const refreshed = await readPlugin(plugin, root);
	assert.equal(refreshed.sessions[0]?.entries.length, 0);
	assert.match(caption(plugin, refreshed.sessions[0]!.notice)!, /标识/);
});

test("目录标题只采用主线改名或首问，子代理消息和插话仍保留在回放中", async t => {
	const root = workspace(t);
	write(root, [
		["user.message", { content: "子代理提问" }, "worker"],
		["user.message", { content: "派发内容", parentToolCallId: "a" }],
		["user.message", { content: "插话", delivery: "steering" }],
		["user.message", { content: "主线首问" }],
		["session.title_changed", { title: "代理标题" }, "worker"],
		["session.title_changed", { title: "派发标题", parentToolCallId: "a" }],
	]);
	const { sessions, trace } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "主线首问");
	assert.deepEqual(trace.entities.filter(e => e.kind === "message.user").map(e => e.text), ["子代理提问", "派发内容", "插话", "主线首问"]);
	assert.equal(trace.entities.filter(e => e.attributes?.sourceType === "session.title_changed").length, 2);
});

test("目录保留最新标题，逐次改名、恢复和模型切换可回到各自证据", async t => {
	const root = workspace(t);
	write(root, [
		["session.title_changed", { title: "检查配置" }],
		["session.title_changed", { title: "修复配置" }],
		["session.model_change", { newModel: "demo-2" }],
		["session.resume", { continuePendingWork: true }],
		["session.resume", { sessionWasActive: false }],
		["assistant.turn_start", { turnId: "0" }],
		["assistant.turn_end", { turnId: "0" }],
	], "copilot-cli");
	const { sessions, trace } = await readSource(plugin, root, session);
	assert.equal(caption(plugin, sessions[0]?.label), "修复配置");
	assert.equal(trace.entities[0]?.attributes?.preview, "copilot-cli · demo · D:\\demo");
	assert.deepEqual(trace.entities.filter(e => e.attributes?.sourceType === "session.title_changed").map(e =>
		[caption(plugin, e.label), e.attributes?.preview, e.evidence[0]?.line]), [["会话标题变更", "检查配置", 2], ["会话标题变更", "修复配置", 3]]);
	assert.deepEqual(trace.entities.slice(3, 6).map(e => e.attributes?.preview), ["demo → demo-2", "延续已有工作", "冷恢复"]);
	assert.equal(trace.entities[3]?.attributes?.track, "model");

	// 上一条选择和继承模型只用于说明，不能伪装成当前物理行的原始字段
	assert.doesNotMatch(trace.entities[3]!.evidence[0]!.raw!, /previousModel/);
	const turn = trace.entities.at(-1)!;
	assert.equal(turn.attributes?.model, "demo-2");
	assert.doesNotMatch(turn.evidence[0]!.raw!, /demo-2/);
	assert.equal(turn.attributes?.endSourceType, "assistant.turn_end");
	assert.equal(turn.attributes?.endEventId, "e7");
	assert.deepEqual(turn.evidence.map(ref => ref.line), [7, 8]);
});

test("工具提议、上下文输出和分块接口用量分别说明，零读数保留", async t => {
	const root = workspace(t);
	write(root, [
		["assistant.message", { toolRequests: [{ toolCallId: "read", name: "view" }], apiCallId: "call", outputTokens: 10 }],
		["assistant.usage", { apiCallId: "call", inputTokens: 12, outputTokens: 0, cacheReadTokens: 0 }],
		["assistant.usage", { apiCallId: "call", outputTokens: 14 }],
		["assistant.message", { content: "已完成", toolRequests: [{ name: "grep" }] }],
	]);
	const { trace } = await readSource(plugin, root);
	const [request, usage, update, reply] = trace.entities.slice(1);
	assert.equal(request?.kind, "model");
	assert.match(String(request?.attributes?.preview), /view · 1 项提议/);
	assert.match(String(request?.attributes?.explanation), /工具提议/);
	assert.equal(usage?.attributes?.preview, "demo · 输入 12 · 输出 0 · 缓存命中 0");
	assert.equal(update?.attributes?.preview, "demo · 输出 14");
	assert.equal(reply?.kind, "message.assistant");
	assert.equal(trace.entities.some(e => e.kind === "tool"), false);

	// 两份输出读数交给宿主按调用标识取末次，消息读数使用独立指标
	assert.deepEqual(trace.measurements.map(m => [m.metric, m.value, m.deduplicationKey]), [
		["copilot.contextOutput", 10, "call"], ["tokens.input", 12, "call"], ["tokens.output", 0, "call"],
		["tokens.cached", 0, "call"], ["tokens.output", 14, "call"]
	]);
	assert.deepEqual(trace.measurements.at(-1)?.at, { clock: "unix", ms: Date.parse("2026-01-02T03:04:05.300Z") });
});

test("SDK 只有调用报告的总量可以单独计量，助手消息的同名字段不能补成用量", async t => {
	const root = workspace(t);
	write(root, [
		["assistant.message", { content: "处理完成", totalTokens: 30 }],
		["assistant.usage", { apiCallId: "call", totalTokens: 32 }]
	]);
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.measurements.map(m => [m.metric, m.value, m.deduplicationKey]), [["tokens.total", 32, "call"]]);
	assert.equal(trace.entities.at(-1)?.attributes?.tokenTotal, 32);
});

test("SDK 同一调用键的分块更正不覆盖子代理的独立用量", async t => {
	const root = workspace(t);
	write(root, [
		["assistant.usage", { apiCallId: "call", inputTokens: 12, outputTokens: 0 }],
		["assistant.usage", { apiCallId: "call", inputTokens: 21, outputTokens: 9 }, "worker"],
		["assistant.usage", { apiCallId: "call", outputTokens: 14 }]
	]);
	const { trace } = await readSource(plugin, root);
	const [early, child, final] = trace.measurements.filter(m => m.metric === "tokens.output");
	assert.equal(early?.scope, final?.scope);
	assert.notEqual(early?.scope, child?.scope);
	assert.equal(child?.deduplicationKey, early?.deduplicationKey);
	assert.equal(final?.at?.ms, Date.parse("2026-01-02T03:04:05.300Z"));
});

test("授权与执行分开，失败命令保留已写入的文件，工具参数能说明操作范围", async t => {
	const root = workspace(t);
	write(root, [
		["permission.requested", { requestId: "p", permissionRequest: { kind: "shell" }, commandSummary: "pnpm test" }],
		["permission.completed", { requestId: "p", toolCallId: "s", result: { kind: "approved-once" } }],
		["tool.execution_start", { toolName: "bash", toolCallId: "s", arguments: { command: "pnpm test", cwd: "D:\\demo" } }],
		["tool.execution_complete", { toolCallId: "s", success: true, shellExecution: { exitCode: 3 },
			fileEdits: [{ kind: "unknown" }, { kind: "edit", path: "summary.txt" }] }],
		["tool.execution_start", { toolName: "view", toolCallId: "v", arguments: { path: "src/demo.ts", view_range: [4, 10] } }],
		["tool.execution_complete", { toolCallId: "v", success: true }],
		["tool.execution_start", { toolName: "grep", toolCallId: "g", arguments: { pattern: "Config", path: "src" } }],
	]);
	const { trace } = await readSource(plugin, root);
	const [permission, command, read, grep] = trace.entities.slice(1);
	assert.equal(permission?.attributes?.preview, "shell · 已批准 · pnpm test");
	assert.equal(permission?.attributes?.toolCallId, "s");
	assert.equal(caption(plugin, command?.label), "pnpm test");
	assert.equal(command?.attributes?.displayName, "执行命令");
	assert.equal(command?.attributes?.preview, "pnpm test · summary.txt");
	assert.deepEqual(previews(command)?.map(ref => [ref.key, ref.args]), [["commandExit", { code: "3" }], ["fileChanges", { count: 1 }]]);
	assert.equal(command?.attributes?.cwd, "D:\\demo");
	assert.equal(command?.status, "failed");
	assert.equal(trace.revisions[0]?.evidence?.[0]?.pointer, "/data/fileEdits/1");
	assert.equal(read?.attributes?.preview, "view · src/demo.ts");
	assert.deepEqual(previews(read)?.[0]?.args, { start: 4, end: 10 });
	assert.equal(grep?.attributes?.preview, "grep · Config · src");
	assert.equal(grep?.status, "pending");
});

test("子代理取消、孤立结果和会话错误各自保留依据，不为缺失的轮次补时", async t => {
	const root = workspace(t);
	write(root, [
		["assistant.turn_start", { turnId: "one" }],
		["subagent.started", { toolCallId: "a", agentName: "review", model: "demo-2" }, "worker"],
		["subagent.failed", { toolCallId: "a", cancelled: true, error: "已停止" }, "worker"],
		["assistant.turn_end", { turnId: "two" }],
		["permission.completed", { requestId: "p", result: { kind: "denied-by-rules" } }],
		["session.error", { turnId: "one", errorType: "network", message: "服务不可用" }],
		["assistant.turn_end", { turnId: "one" }],
	]);
	const { trace } = await readSource(plugin, root);
	const [turn, agent, end, permission, error] = trace.entities.slice(1);
	assert.equal(agent?.attributes?.preview, "review · demo-2 · 已停止");
	assert.equal(agent?.status, "cancelled");
	assert.equal(turn?.status, "failed");
	assert.deepEqual(turn?.evidence.map(ref => ref.line), [2, 8]);
	assert.equal(error?.attributes?.preview, "network · 服务不可用");
	assert.equal(permission?.status, "denied");
	assert.match(String(permission?.attributes?.explanation), /没有唯一的开始记录/);
	for (const item of [permission, end]) {
		assert.equal(item?.type, "event");
		assert.equal(item?.duration, undefined);
		assert.equal(item?.end, undefined);
		assert.equal(item?.evidence.length, 1);
	}
});

test("先替换标题、参数和输出中的凭据，未知 SDK 事件保留原始证据", async t => {
	const root = workspace(t);

	// 长凭据跨过目录和活动的预览长度，截断后的开头已不足以识别完整凭据
	const secret = "x".repeat(93) + " sk-private-" + "x".repeat(180);
	write(root, [
		["user.message", { content: "公开提问", attachments: [{ text: "private-attachment" }] }],
		["session.title_changed", { title: secret }],
		["tool.execution_start", { toolName: "bash", toolCallId: "a", arguments: {
			command: secret, env: { NAME: "private-env" }, reasoningText: "private-thought", attachments: ["private-data"]
		} }],
		["tool.execution_complete", { toolCallId: "a", result: { content: "首段\npassword=private-key\n可见尾段" },
			fileEdits: [{ path: "demo.txt", kind: "edit", content: "private-file" }] }],
		["future.operation", { parentToolCallId: "private-call", content: "private-payload", command: "private-command" }],
	]);
	const { sessions, trace } = await readSource(plugin, root);
	assert.ok(caption(plugin, sessions[0]?.label).startsWith("x".repeat(90)));
	assert.doesNotMatch(JSON.stringify({ sessions, trace }), /private-key|sk-private-/);
	assert.match(JSON.stringify(trace), /private-attachment/);
	assert.match(JSON.stringify(trace), /private-env/);
	assert.match(JSON.stringify(trace), /private-thought/);
	assert.match(JSON.stringify(trace), /private-file/);
	const [, title, command, other] = trace.entities.slice(1);
	assert.equal(title?.attributes?.masked, true);
	assert.equal(command?.attributes?.masked, true);
	assert.equal(command?.text, "首段\npassword=〔内容已遮盖〕\n可见尾段");
	assert.ok(command?.evidence.every(ref => ref.masked));
	assert.equal(other?.attributes?.sourceType, "future.operation");
	assert.equal(other?.evidence[0]?.line, 6);
	assert.equal(JSON.parse(other!.evidence[0]!.raw!).data.content, "private-payload");
});

test("自定义工具的嵌套参数保留字段、空值和数组位置，只替换敏感值", async t => {
	const root = workspace(t);
	const filters = { labels: ["demo", ""], enabled: false, offset: 0, cursor: null };
	write(root, [
		["tool.execution_start", { toolName: "lookup", toolCallId: "a", arguments: {
			options: { filters, credentials: { name: "private-name" }, accessToken: "private-token" },
			parts: [{ type: "document", data: "private-document" }, { type: "text", text: "可见" }]
		} }],
	]);
	const { trace } = await readSource(plugin, root);
	const tool = trace.entities[1]!;
	const expected = { options: { filters, credentials: { name: "private-name" }, accessToken: "〔内容已遮盖〕" },
		parts: [{ type: "document", data: "private-document" }, { type: "text", text: "可见" }] };
	assert.deepEqual(tool.attributes?.arguments, expected);
	assert.deepEqual(JSON.parse(tool.evidence[0]!.raw!).data.arguments, expected);
	assert.doesNotMatch(JSON.stringify(trace), /private-token/);
});
