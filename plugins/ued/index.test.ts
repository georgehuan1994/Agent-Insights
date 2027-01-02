import { caption, readSource, sourceContext } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sampleHost } from "./fixture.js";
import plugin from "./index.js";

/**
 * 创建本次测试专用的宿主数据目录
 * @param t 用于在测试结束时移除合成资料
 */
function temporary(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-ued-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const channel = "[00:01:02] [info] [renderer:test] [claude-code#fixture] ";
const send = channel + "→ ";
const receive = channel + "← ";

/**
 * 在不同启动目录使用相同的连接名称，复现独立窗口的重放
 * @param root 临时 UED 目录
 * @param number 窗口序号
 * @param lines ACP 日志行
 */
function log(root: string, number: number, lines: string[]): void {
	const folder = join(root, "logs", "20260201T020304", "window-" + number);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "acpProtocol.log"), lines.join("\n"));
}

test("ACP 图片归并到当前会话的发言和工具，保留图片分片的物理行", async t => {
	const root = temporary(t);
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
	const image = { type: "image", data, mimeType: "image/png" };
	const notice = (update: unknown, sessionId = "demo") => receive + "Notification 'session/update' params=" + JSON.stringify({ sessionId, update });
	const message = { sessionUpdate: "agent_message_chunk", messageId: "answer" };
	log(root, 1, [
		send + "Request 'session/prompt' (1) params=" + JSON.stringify({ sessionId: "demo", prompt: [image, { ...image, isPrivate: true }] }),
		notice({ ...message, content: { type: "text", text: "返回截图" } }),
		notice({ ...message, content: image }),
		notice({ sessionUpdate: "tool_call", toolCallId: "screenshot", rawInput: image }),
		notice({ sessionUpdate: "tool_call_update", toolCallId: "screenshot", content: [
			{ type: "content", content: image }, { type: "content", content: { type: "image", data: "<base64 423 chars>" } },
		] }),
		notice({ sessionUpdate: "agent_thought_chunk", content: image }),
		notice({ ...message, content: image }, "other"),
		receive + 'Response \'session/prompt\' (1) result={"stopReason":"end_turn"}',
	]);

	// 同一窗口中其他会话、私有块和工具入参不生成入口，证据仍只有遮盖后内容
	const { sessions } = await readSource(plugin, root, "claude~demo");
	const ctx = sourceContext(t, plugin, root);
	const seen: unknown[] = [];
	ctx.image = (id, ref, value) => seen.push([id.slice(ref.path.length), ref.line, value]);
	const entry = sessions.find(item => item.id === "claude~demo")!.entries[0]!;
	for await (const batch of plugin.source.open(ctx, entry)) assert.doesNotMatch(JSON.stringify(batch), /iVBORw0K/);
	assert.deepEqual(seen, [["#1", 1, data], ["#2", 3, data], ["#4", 5, data], ["#4", 5, undefined]]);
});

test("一次实时展示与两次历史重放共享原生键，仅实时声明指向文件批次", async t => {
	const root = temporary(t);
	sampleHost(root, "demo", "native");
	log(root, 2, [
		send + 'Request \'session/load\' (1) params={"sessionId":"demo"}',
		receive + 'Notification \'_claude/sdkMessage\' params={"sessionId":"demo","message":{"type":"system","subtype":"init","session_id":"native"}}',
		receive + 'Notification \'session/update\' params={"sessionId":"demo","update":{"sessionUpdate":"tool_call","toolCallId":"read-left"}}',
		receive + "Response 'session/load' (1) result={}",
	]);

	const { sessions, trace } = await readSource(plugin, root, "claude~demo");
	assert.equal(sessions.filter(item => item.diagnostic === "window").length, 2);
	assert.deepEqual(sessions.find(item => item.id === "claude~demo")?.keys?.map(key => key.value), ["demo", "native"]);
	assert.equal(sessions.some(item => item.origin), false);
	const tools = trace.entities.filter(item => item.kind === "tool");
	assert.deepEqual(tools.map(item => item.phase).sort(), ["live", "replay", "replay"]);
	assert.equal(tools.every(item => item.type === "observation" && item.keys?.[0]?.scope === "native"), true);
	const live = tools.find(item => item.phase === "live")!;
	assert.equal(live.status, "failed");
	assert.equal(live.evidence.length, 2);
	assert.equal(trace.entities.find(item => item.kind === "permission")?.status, "cancelled");
	assert.deepEqual(trace.relations.filter(item => item.kind === "plugin.ued.record.writes").map(item => item.from.id), [live.id]);
	assert.equal(trace.artifacts.length, 2);
	assert.equal(trace.revisions.length, 1);
	assert.deepEqual(trace.measurements.map(item => [item.mode, item.value]), [["gauge", 25]]);
	assert.match(JSON.stringify(trace), /核对配置/);
	assert.match(JSON.stringify(trace), /mode=dev/);
	assert.doesNotMatch(JSON.stringify({ sessions, trace }), /HIDDEN/);
});

test("重叠的两个 prompt 只产生 589 个声明，六条保留双候选", async t => {
	const root = temporary(t);
	const calls = (start: number, size: number) => Array.from({ length: size }, (_, i) =>
		receive + "Notification 'session/update' params=" + JSON.stringify({ sessionId: "outer",
			update: { sessionUpdate: "tool_call", toolCallId: "tool_" + (i + start) } }));
	log(root, 1, [
		send + 'Request \'session/prompt\' (1) params={"sessionId":"outer"}',
		...calls(0, 29),
		send + 'Request \'session/prompt\' (2) params={"sessionId":"outer"}',
		...calls(29, 6),
		receive + 'Response \'session/prompt\' (1) result={"stopReason":"end_turn"}',
		...calls(35, 554),
		receive + 'Response \'session/prompt\' (2) result={"stopReason":"end_turn"}',
	]);
	const { trace } = await readSource(plugin, root, "claude~outer");
	assert.equal(trace.entities.filter(item => item.kind === "tool").length, 589);
	const ambiguous = trace.diagnostics.filter(item => item.candidates?.length === 2);
	assert.equal(ambiguous.length, 6);
	assert.equal(trace.relations.some(edge => ambiguous.some(item => item.entity === edge.to.id)), false);
});

test("计划续接保留外层会话和两次初始化身份，创建来源只指向确认的 ID", async t => {
	const root = temporary(t);
	const logPath = sampleHost(root, "outer", "native-a");
	appendFileSync(logPath, [
		receive + 'Notification \'_claude/sdkMessage\' params={"sessionId":"outer","message":{"type":"system","subtype":"init","session_id":"native-b"}}',
		receive + 'Notification \'session/update\' params={"sessionId":"outer","update":{"sessionUpdate":"tool_call","toolCallId":"other"}}',
		send + "Request 'session/new' (9) params={}",
		receive + 'Response \'session/new\' (9) result={"sessionId":"outer"}',
		receive + 'Response \'session/new\' (8) result={"sessionId":"unknown"}',
	].join("\n"));
	const { trace, sessions } = await readSource(plugin, root, "claude~outer");
	const descriptor = sessions.find(item => item.id === "claude~outer")!;
	assert.equal(descriptor.origin, "UED");
	assert.deepEqual(descriptor.keys?.map(key => key.value), ["outer", "native-a", "native-b"]);
	assert.deepEqual(descriptor.originKeys?.map(key => key.value), ["outer"]);
	assert.equal(sessions.find(item => item.id === "claude~unknown")?.origin, undefined);
	assert.equal(trace.entities.find(item => item.attributes?.toolCallId === "other")?.keys?.[0]?.scope, "native-b");
});

test("分片文件索引优先，校验代次和比较键，保留局部补丁", async t => {
	const root = temporary(t);
	sampleHost(root, "outer", "native");
	const hash = (input: string) => createHash("sha256").update(input).digest("hex").slice(0, 32);
	const dir = join(root, "session-changes", "test", "sessions", hash("outer"));
	mkdirSync(join(dir, "files"), { recursive: true });
	const valid = { key: "d:/demo.ts", path: "D:/demo.ts", origin: "agent", gen: "aa12", batchCount: 1 };
	const invalid = { ...valid, key: "d:/missing.ts", path: "D:/missing.ts", gen: "../private" };
	writeFileSync(join(dir, "index.json"), JSON.stringify({ data: { sessionId: "outer", schemaVersion: 2, files: [valid, invalid] } }));
	const hunks = [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 2, lines: ["-left", "+password=HIDDEN_SECRET", "+right"] }];
	writeFileSync(join(dir, "files", hash(valid.key) + ".aa12.json"), JSON.stringify({ data: { batches: [{ toolCallId: "read-left", hunks }] } }));
	const { trace } = await readSource(plugin, root, "changes~outer");
	assert.equal(trace.artifacts.length, 2);
	assert.equal(trace.revisions.length, 1);
	assert.equal(trace.revisions[0]?.patch, "@@ -2,1 +2,2 @@\n-left\n+password=〔内容已遮盖〕\n+right");
	assert.equal(trace.diagnostics.length, 1);
	assert.doesNotMatch(JSON.stringify(trace), /private|HIDDEN/);
});

test("Codex 分块只在同一请求中合并，列表和加载都不证明创建来源", async t => {
	const root = temporary(t);
	const chunk = (text: string) => receive + "Notification 'session/update' params=" + JSON.stringify({ sessionId: "codex-id",
		update: { sessionUpdate: "agent_message_chunk", messageId: "msg1", content: { type: "text", text } } });
	log(root, 1, [
		send + 'Request \'session/load\' (1) params={"sessionId":"codex-id"}', chunk("保留 "), chunk("空白"),
		chunk("提问").replace("agent_message_chunk", "user_message_chunk"),
		receive + "Response 'session/load' (1) result={}",
		send + 'Request \'session/prompt\' (2) params={"sessionId":"codex-id"}', chunk("实时"),
		receive + 'Response \'session/prompt\' (2) result={"stopReason":"end_turn"}',
		receive + 'Response \'session/list\' (3) result={"sessions":[{"sessionId":"unrelated"}]}',
	].map(line => line.replace("claude-code#", "codex#")));
	const { sessions, trace } = await readSource(plugin, root, "codex~codex-id");
	assert.equal(sessions.some(item => item.id.includes("unrelated") || item.origin), false);
	const messages = trace.entities.filter(item => item.kind === "message.assistant");
	assert.deepEqual(messages.map(item => item.text), ["保留 空白", "实时"]);
	assert.equal(messages[0]?.keys?.[0]?.namespace, "codex.message");

	// 同号的不同角色分别记录，只有同一请求中的助手分片共享证据
	assert.deepEqual(messages.map(item => item.evidence.length), [2, 1]);
	assert.deepEqual(messages.map(item => item.message), [
		{ speaker: "assistant", stage: "unknown" }, { speaker: "assistant", stage: "unknown" },
	]);
	const question = trace.entities.find(item => item.kind === "message.user");
	assert.equal(question?.text, "提问");
	assert.deepEqual(question?.message, { speaker: "user", stage: "input" });
});

test("清单保留缺失索引，独立窗口保留无状态更新中的差异报告", async t => {
	const root = temporary(t);
	const dir = join(root, "session-changes", "global");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest: { schemaVersion: 1, sessions: [{ sessionId: "demo" }] } }));
	const update = (value: object) => receive + "Notification 'session/update' params=" + JSON.stringify({ sessionId: "demo",
		update: { toolCallId: "edit", ...value } });
	log(root, 1, [
		send + "Request 'session/prompt' (1) params=" + JSON.stringify({ sessionId: "demo" }),
		update({ sessionUpdate: "tool_call", _meta: { claudeCode: { toolName: "Edit" } },
			content: [{ type: "diff", path: "preview", oldText: "a", newText: "b" }] }),
		update({ sessionUpdate: "tool_call_update", _meta: { claudeCode: { toolResponse: {
			filePath: "demo.ts", structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ["-a", "+b"] }],
		} } } }),
		receive + "Response 'session/prompt' (1) result=" + JSON.stringify({ stopReason: "end_turn" }),
	]);
	const { trace, sessions } = await readSource(plugin, root, "claude~demo");
	assert.equal(sessions.some(item => item.id === "changes~demo"), true);
	assert.match(caption(plugin, trace.diagnostics[0]!.message), /清单/);
	assert.deepEqual(trace.artifacts.map(item => item.path), ["demo.ts"]);
	assert.equal(trace.revisions[0]?.evidence?.[0]?.line, 3);
	assert.equal(trace.revisions[0]?.patch, "@@ -3,1 +3,1 @@\n-a\n+b");
});

test("缺失的可选资料保留无定位诊断，越界路径仍交给宿主拒绝", async t => {
	const ctx = sourceContext(t, plugin, temporary(t));
	const entry = { id: "demo", root: "default", resource: "missing.log" };
	const { value: batch } = await plugin.source.open(ctx, entry).next();
	assert.equal(batch?.diagnostics?.length, 1);
	assert.deepEqual(batch?.diagnostics?.[0]?.evidence, []);

	await assert.rejects(plugin.source.open(ctx, { ...entry, resource: "../outside.log" }).next(),
		{ code: "resource.path" });
});
