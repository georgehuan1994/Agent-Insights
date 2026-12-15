import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createApp } from "../web/server.js";

const thread = "11111111-1111-4111-8111-111111111111";
const broken = "22222222-2222-4222-8222-222222222222";
const missing = "33333333-3333-4333-8333-333333333333";
const root = "/api/sessions";
const detail = root + "/" + thread;
const headers = { "X-Agent-Insights": "1" };
const output = ' {"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-1","output":"仅在原行可见"}} ';
const records = [
	JSON.stringify({ type: "session_meta", payload: { id: thread, base_instructions: "PRIVATE_HEADER" } }),
	JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn" } }),
	JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: "PRIVATE_MESSAGE" } }),
	JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "call-1",
		input: "查找", encrypted_content: "PRIVATE_CIPHER" } }),
	output,
];

interface IFixture {
	/** 仅在测试中由系统分配的本机端口 */
	port: number;
	/** 测试用会话原件，支持在运行中追加记录 */
	file: string;
}

/**
 * 启动不依赖本机 Codex 账号和数据库的独立 HTTP 服务
 * @param t 当前测试的资源生命周期
 */
async function fixture(t: TestContext): Promise<IFixture> {
	const home = mkdtempSync(join(tmpdir(), "insights-server-"));
	const dir = join(home, "sessions", "2026", "01", "01");
	mkdirSync(dir, { recursive: true });
	const prefix = join(dir, "rollout-2026-01-01T00-00-00-");
	const file = prefix + thread + ".jsonl";
	writeFileSync(file, records.join("\r\n") + "\r\n");
	writeFileSync(prefix + broken + ".jsonl", "PRIVATE_BAD_JSON\n");
	writeFileSync(join(home, "session_index.jsonl"), JSON.stringify({ id: thread, thread_name: "会话测试" }) + "\n");
	const server = createApp(home);
	/** 等服务结束后再清理合成数据 */
	async function cleanup(): Promise<void> {
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			await closed;
		}
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { port: address.port, file };
}

/**
 * 以原始请求路径访问本地测试服务，不让 URL 构造器预先规范化路径
 * @param port 当前用例的监听端口
 * @param path 包含查询参数的请求路径
 * @param fields 覆盖请求头，用于验证请求来源控制
 */
async function request(port: number, path: string, fields: Record<string, string> = headers): Promise<Response> {
	const client = get({ host: "127.0.0.1", port, path, headers: fields, agent: false });
	const [incoming] = await once(client, "response") as [IncomingMessage];
	const chunks: Buffer[] = [];
	for await (const chunk of incoming) chunks.push(chunk);
	const body = Buffer.concat(chunks).toString("utf8");
	assert.equal(incoming.headers["cache-control"], "no-store");
	assert.doesNotMatch(body, /PRIVATE_/);
	return new Response(body, { status: incoming.statusCode });
}

/**
 * 确认目录条目提供了可直接请求的标准文件标识
 * @param item 会话列表中单个公开条目
 */
function hasThread(item: Record<string, unknown>): boolean {
	return item.id === thread && item.preferred === thread && Array.isArray(item.branches) && item.branches.includes(thread);
}

/**
 * 逐步验证目录、回放和点选记录的接口边界
 * @param t 测试上下文
 */
async function replay(t: TestContext): Promise<void> {
	const { port, file } = await fixture(t);
	const html = await (await request(port, "/", {})).text();
	assert.match(html, /<script src="\/app\.js"/);
	assert.doesNotMatch(html, /仅在原行可见|id="snapshot"/);
	const list = await request(port, root, { ...headers, Origin: "http://127.0.0.1:" + port });
	assert.equal(list.status, 200);
	const catalog = await list.json();
	assert.equal(catalog.degraded, true);
	assert.doesNotMatch(JSON.stringify(catalog), /rollout-|仅在原行可见/);
	assert.ok(catalog.items.some(hasThread));

	const result = await request(port, detail + "?branch=" + thread);
	assert.equal(result.status, 200);
	const data = await result.json();
	assert.ok(data.snapshot);
	assert.doesNotMatch(JSON.stringify(data), /仅在原行可见/);
	const entry = data.replay.rounds[0].entries[1];
	assert.equal(entry.key, "A-4");
	assert.equal(entry.lines[1].raw, "");
	const query = "?snapshot=" + encodeURIComponent(data.snapshot);
	const line = await request(port, detail + "/records/A/5" + query);
	assert.equal(line.status, 200);
	assert.equal((await line.json()).raw, output);
	const masked = await request(port, detail + "/records/A/4" + query);
	assert.equal((await masked.json()).masked, true);
	const hidden = await request(port, detail + "/search" + query + "&q=PRIVATE_");
	assert.deepEqual((await hidden.json()).matches, {});
	for (const term of ["A:5", "仅在原行可见"]) {
		const hits = await request(port, detail + "/search" + query + "&q=" + encodeURIComponent(term));
		assert.deepEqual((await hits.json()).matches, { "A-4": 5 });
	}
	const changes = detail + "/changes" + query;
	assert.equal((await (await request(port, changes)).json()).changed, false);
	appendFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn" } }) + "\n");
	assert.equal((await (await request(port, changes)).json()).changed, true);
	const refreshed = await (await request(port, detail)).json();
	assert.notEqual(refreshed.snapshot, data.snapshot);
	assert.equal(refreshed.replay.rounds[0].entries.at(-1).kind, "task_complete");
}

/**
 * 未授权、越界和损坏记录均不得返回原文
 * @param t 测试上下文
 */
async function rejected(t: TestContext): Promise<void> {
	const { port } = await fixture(t);
	const blocked: Record<string, string>[] = [
		{}, { ...headers, Origin: "https://other.invalid" }, { ...headers, Host: "other.invalid" },
	];
	for (const fields of blocked) {
		const response = await request(port, root, fields);
		assert.ok(response.status >= 400 && response.status < 500);
	}
	const data = await (await request(port, detail)).json();
	const query = "?snapshot=" + encodeURIComponent(data.snapshot);
	for (const path of [root + "/" + missing, detail + "?branch=" + missing, detail + "/records/A/4?snapshot=unknown",
		root + "/" + broken + "/records/A/4" + query, detail + "/records/A/4",
		detail + "/records/A/1" + query, detail + "/records/A/3" + query, detail + "/records/A/100" + query,
		detail + "/records/%2E%2E%2Fsession_index.jsonl/1" + query]) {
		const response = await request(port, path);
		assert.ok(response.status >= 400 && response.status < 500, path);
		assert.equal(typeof (await response.json()).error, "string");
	}
	const corrupt = await request(port, root + "/" + broken);
	assert.ok(corrupt.status >= 400);
	assert.equal(typeof (await corrupt.json()).error, "string");
	assert.equal((await request(port, detail)).status, 200);
}

void test("HTTP API 按快照从合成会话检索工具返回并检测 JSONL 追加", replay);
void test("HTTP API 拒绝跨域、越界与隐藏行，坏文件不影响正常会话", rejected);
