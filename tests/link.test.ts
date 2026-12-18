import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Catalog, Detail, Page, Snapshot } from "../packages/engine/protocol.js";

const primary = "123e4567-e89b-42d3-a456-426614174000";
const other = "123e4567-e89b-42d3-a456-426614174001";
const codex = "019b6000-1111-7000-8000-000000000001";
const desktop = "019b6000-1111-7000-8000-000000000002";
const copilot = "123e4567-e89b-42d3-a456-426614174002";
const local = "workspaceStorage/bookshop/demo";
const localFile = "workspaceStorage/bookshop/chatSessions/demo.jsonl";
const tool = "call_shared";

/**
 * 生成四个独立来源，故意复用同一工具标识以检验命名空间和会话范围
 * @param root 合成数据根
 * @param generation 写入内容的版本标记
 */
function fixtures(root: string, generation: string) {
	const env = {
		CODEX_HOME: join(root, "codex"),
		CLAUDE_CONFIG_DIR: join(root, "claude"),
		UED_HOME: join(root, "ued"),
		COPILOT_HOME: join(root, "copilot"),
		VSCODE_USER_HOME: join(root, "Code", "User"),
		AGENT_INSIGHTS_HOME: join(root, "insights"),
	};

	/**
	 * 保留真实目录布局并写入换行分隔的合成记录
	 * @param path 合成文件位置
	 * @param rows 协议行或 JSON 对象
	 */
	function write(path: string, rows: unknown[]) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, rows.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n");
	}

	for (const sessionId of [primary, other]) {
		const text = sessionId === primary ? "主会话" : "其他会话";
		write(join(env.CLAUDE_CONFIG_DIR, "projects", "D--demo", sessionId + ".jsonl"), [
			{ sessionId, type: "user", uuid: "user", cwd: "D:\\demo", entrypoint: "cli", message: { content: text } },
			{ sessionId, type: "assistant", uuid: "answer", message: { id: "assistant", model: "test-model",
				content: [{ type: "tool_use", id: tool, name: "Read", input: { file_path: text + generation } }] } },
			{ sessionId, type: "user", uuid: "result", sourceToolAssistantUUID: "answer", message: {
				content: [{ type: "tool_result", tool_use_id: tool, content: text + generation }] } },
		]);
	}
	for (const id of [codex, desktop]) {
		const name = "rollout-2026-12-10T08-00-00-" + id + ".jsonl";
		write(join(env.CODEX_HOME, "sessions", "2026", "12", "10", name), [
			{ ordinal: 0, type: "session_meta", payload: { id, cwd: "D:\\demo",
				originator: id === desktop ? "Codex Desktop" : "@agentclientprotocol/codex-acp" } },
			{ ordinal: 1, type: "response_item", payload: { type: "function_call", name: "read", call_id: tool, arguments: "{}" } },
			{ ordinal: 2, type: "response_item", payload: { type: "function_call_output", call_id: tool, output: "codex" } },
		]);
	}

	// Copilot SDK 的 parentId 指向上一条事件，工具起止记录通过 toolCallId 关联
	const prefix = "123e4567-e89b-42d3-a456-42661417401";
	const startTime = "2026-12-10T08:00:00.000Z";
	write(join(env.COPILOT_HOME, "session-state", copilot, "events.jsonl"), [
		{ type: "session.start", data: { sessionId: copilot, version: 1, startTime, copilotVersion: "0.0.0",
			producer: "vscode-copilot-migration", context: { cwd: "D:\\demo" } } },
		{ type: "user.message", data: { content: "读取示例文件", source: "user" } },
		{ type: "assistant.turn_start", data: { turnId: "0" } },
		{ type: "tool.execution_start", data: { toolCallId: tool, toolName: "view", arguments: { path: "demo.txt" } } },
		{ type: "tool.execution_complete", data: { toolCallId: tool, success: true, result: { content: generation } } },
		{ type: "assistant.message", data: { messageId: prefix + "8", content: "读取完成" } },
		{ type: "assistant.turn_end", data: { turnId: "0" } },
	].map((row, index) => ({
		...row, id: prefix + (index + 1), parentId: index ? prefix + index : null,
		timestamp: new Date(Date.parse(startTime) + index * 1000).toISOString(),
	})));

	// VS Code 本地聊天单独保存请求和工具卡片，同号调用应定位到工作台日志的第 3 行
	write(join(env.VSCODE_USER_HOME, "workspaceStorage", "bookshop", "workspace.json"), [{ folder: "file:///d%3A/bookshop" }]);
	write(join(env.VSCODE_USER_HOME, localFile), [
		{ kind: 0, v: { version: 3, sessionId: "demo", customTitle: "书店运费检查", requests: [] } },
		{ kind: 2, k: ["requests"], v: [{ requestId: "book", timestamp: Date.parse(startTime), agent: { id: "github.copilot.editsAgent" },
			message: { text: "读取运费配置" }, response: [] }] },
		{ kind: 2, k: ["requests", 0, "response"], v: [{ kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: tool }] },
	]);

	// 三个窗口分别看到一次实时声明和两次历史重放，另外两个窗口复用同号调用
	for (const [index, sessionId] of [primary, primary, primary, other, codex].entries()) {
		const backend = sessionId === codex ? "codex" : "claude-code";
		const header = "[10:01:01] [info] [renderer:1] [" + backend + "#test] ";
		const send = header + "→ ";
		const receive = header + "← ";
		const method = index === 1 || index === 2 ? "session/load" : "session/prompt";
		const session = JSON.stringify({ sessionId });
		const lines = [];
		if (index === 0 || sessionId === codex) {
			lines.push(send + "Request 'session/new' (1) params={}", receive + "Response 'session/new' (1) result=" + session);
		}
		if (sessionId === codex) {
			lines.push(send + "Request 'session/list' (2) params={}", receive + "Response 'session/list' (2) result="
				+ JSON.stringify({ sessions: [{ sessionId: desktop }] }));
		}
		lines.push(send + "Request '" + method + "' (3) params=" + session,
			receive + "Notification 'session/update' params=" + JSON.stringify({ sessionId, update: {
				sessionUpdate: "tool_call", toolCallId: tool, status: "completed", title: backend + " " + generation + " " + index,
			} }),
			receive + "Response '" + method + "' (3) result=" + JSON.stringify({ stopReason: "end_turn" }));
		write(join(env.UED_HOME, "logs", "20261210T100000", "window-" + (index + 1), "acpProtocol.log"), lines);
	}
	return env;
}

/**
 * 启动真实打包入口，限定各数据根并等待回环监听地址
 * @param t 测试生命期
 * @param root 临时数据根
 */
async function start(t: TestContext, root: string) {
	const child = fork(new URL("../dist/cli.mjs", import.meta.url), ["--port", "0", "--no-open"], {
		env: { ...process.env, ...fixtures(root, "v1") }, execArgv: [], silent: true,
	});
	const exit = once(child, "exit");
	const output = createInterface({ input: child.stdout! });
	let errors = "";
	child.stderr!.on("data", chunk => errors += chunk);
	t.after(async () => {
		if (child.connected) child.disconnect();
		const timer = setTimeout(() => child.kill(), 5000);
		try {
			await exit;
		} finally {
			clearTimeout(timer);
			output.close();
			rmSync(root, { recursive: true, force: true, maxRetries: 4 });
		}
	});
	for await (const line of output) {
		const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)?.[0];
		if (url) return url;
	}
	throw new Error("服务未启动 " + errors);
}

test("打包应用共享目录、双向关联、来源证据与跨快照隔离", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-link-"));
	const url = await start(t, root);

	/**
	 * 仅通过浏览器可用的公开路由获取查询结果
	 * @param route API 端点名称
	 * @param params 服务返回的不透明入口、版本和对象键
	 */
	async function api<T>(route: string, params: Record<string, string> = {}): Promise<T> {
		const response = await fetch(url + "api/" + route + "?" + new URLSearchParams(params), {
			headers: { "x-agent-insights": "1" }, signal: AbortSignal.timeout(10_000),
		});
		assert.equal(response.status, 200, route + " " + response.status);
		return await response.json() as T;
	}

	/** 等待所有插件独立完成发现，核验没有回退到真实用户资料 */
	async function catalog() {
		for (let attempt = 0; attempt < 200; attempt++) {
			const data = await api<Catalog>("catalog");
			if (data.plugins.some(item => item.status === "loading")) {
				await delay(30);
				continue;
			}
			assert.deepEqual(data.plugins.map(item => item.id).sort(), ["claude", "codex", "copilot", "ued"]);
			assert.ok(data.plugins.every(item => item.status === "ready"), JSON.stringify(data.plugins));
			return data.sessions;
		}
		throw new Error("目录发现超时");
	}

	/**
	 * 等待后台关联完成，始终复查同一对象和快照
	 * @param snapshot 工作台快照
	 * @param entity 当前活动
	 */
	async function detail(snapshot: string, entity: string) {
		for (let attempt = 0; attempt < 200; attempt++) {
			const result = await api<Detail>("inspect", { snapshot, entity });
			if (!result.pending) return result;
			await delay(30);
		}
		throw new Error("关联等待超时");
	}

	let sessions = await catalog();
	assert.equal(sessions.find(item => item.id === "D--demo/" + primary)?.client, "UED");
	assert.notEqual(sessions.find(item => item.id === "D--demo/" + other)?.client, "UED");
	assert.equal(sessions.find(item => item.id === codex)?.client, "UED");
	assert.equal(sessions.find(item => item.id === desktop)?.client, "Codex Desktop");
	assert.equal(sessions.filter(item => item.diagnostic === "window").length, 5);

	// 按 VS Code 客户端筛选时，两种存储格式都应归入同一个 Copilot 插件
	const chats = sessions.filter(item => item.plugin === "copilot");
	assert.deepEqual(chats.map(item => item.id).sort(), [copilot, local]);
	assert.ok(chats.every(item => item.agent === "GitHub Copilot" && item.client === "VS Code"));
	assert.equal(chats.find(item => item.id === local)?.title, "书店运费检查");

	/**
	 * 按目录入口打开并定位唯一的工具对象
	 * @param id 本地合成会话标识
	 */
	async function open(id: string) {
		const entry = sessions.find(item => item.id === id)?.entries[0]?.id;
		assert.ok(entry, id);
		const snapshot = await api<Snapshot>("open", { entry });
		const page = await api<Page>("events", { snapshot: snapshot.id });
		const calls = page.items.filter(item => item.kind === "tool");
		assert.equal(calls.length, 1);
		return { snapshot: snapshot.id, entity: calls[0]!.id, items: page.items };
	}

	// 只打开原生会话，即可发现三个窗口的宿主展示；反向核验同一执行及证据
	const first = await open("D--demo/" + primary);
	const pending = await api<Detail>("inspect", { snapshot: first.snapshot, entity: first.entity });
	assert.equal(pending.pending, true);
	const result = await detail(first.snapshot, first.entity);
	assert.deepEqual(result.related.map(item => item.entity.phase).sort(), ["live", "replay", "replay"]);
	assert.ok(result.related.every(item => item.confidence === "confirmed" && item.entity.title.includes("v1")));
	const peer = result.related[0]!;
	const reverse = await detail(peer.snapshot, peer.entity.id);
	assert.equal(reverse.related.length, 1);
	assert.equal(reverse.related[0]?.snapshot, first.snapshot);
	assert.equal(reverse.related[0]?.entity.id, first.entity);
	assert.equal(reverse.related[0]?.entity.evidence[0]?.block, 0);

	// 其他后端和工作区复用相同调用 ID，必须保持独立
	const second = await open("D--demo/" + other);
	const isolated = await detail(second.snapshot, second.entity);
	assert.deepEqual(isolated.related.map(item => item.entity.title), ["claude-code v1 3"]);
	const acp = await open(codex);
	const linked = await detail(acp.snapshot, acp.entity);
	assert.deepEqual(linked.related.map(item => item.entity.title), ["codex v1 4"]);

	// 工作台读取 SDK 日志后应仅展示一次工具调用，并可追溯到开始和完成两条原始记录
	const sdk = await open(copilot);
	assert.equal(sdk.items.filter(item => item.kind === "message.user").length, 1);
	const call = await detail(sdk.snapshot, sdk.entity);
	assert.equal(call.related.length, 0);
	assert.equal(call.entity.type, "span");
	const path = "session-state/" + copilot + "/events.jsonl";
	assert.deepEqual(call.entity.evidence.map(ref => [ref.path, ref.line]), [[path, 4], [path, 5]]);

	// 本地工具卡片只记录展示状态，编辑器链接必须指向 VS Code 用户目录下的原始操作
	const chat = await open(local);
	const card = await detail(chat.snapshot, chat.entity);
	assert.equal(card.entity.type, "observation");
	assert.equal(card.related.length, 0);
	assert.deepEqual(card.entity.evidence.map(ref => [ref.path.endsWith(localFile), ref.line]), [[true, 3]]);
	const { uri } = await api<{
		/** 可直接打开本地证据行的 VS Code 链接 */
		uri: string;
	}>("editor", { snapshot: chat.snapshot, entity: chat.entity, index: "0" });
	assert.ok(uri.endsWith("/Code/User/" + localFile + ":3:1"), uri);

	// 只保留 VS Code 的本地聊天，SDK 目录缺失时仍应能重新发现并打开该会话
	const env = fixtures(root, "new-version");
	renameSync(env.COPILOT_HOME, join(root, "offline"));
	await api("catalog", { refresh: "1" });
	sessions = await catalog();
	assert.deepEqual(sessions.filter(item => item.plugin === "copilot").map(item => item.id), [local]);
	assert.equal((await open(local)).items.filter(item => item.kind === "message.user").length, 1);

	// 替换会话材料并刷新目录后，旧对象仍可检查但不得读到新版本的展示
	assert.deepEqual(await api("changes", { snapshot: first.snapshot }), { changed: true });
	const renewed = await open("D--demo/" + primary);
	assert.notEqual(renewed.snapshot, first.snapshot);
	const fresh = await detail(renewed.snapshot, renewed.entity);
	assert.equal(fresh.related.length, 3);
	assert.ok(fresh.related.every(item => item.entity.title.includes("new-version")));
	const stale = await detail(first.snapshot, first.entity);
	assert.equal(stale.related.length, 0);
	assert.match(stale.notice ?? "", /快照/);
	assert.equal(stale.entity.attributes?.output, "主会话v1");
	assert.doesNotMatch(JSON.stringify(stale), /new-version/);
});
