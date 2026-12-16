import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createApp } from "../web/server/index.js";

const thread = "11111111-1111-4111-8111-111111111111";
const broken = "22222222-2222-4222-8222-222222222222";
const missing = "33333333-3333-4333-8333-333333333333";
const indexed = "55555555-5555-4555-8555-555555555555";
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

/** 本地 HTTP 测试服务的监听端口和会话数据位置 */
interface IFixture {
	/** 系统为测试服务分配的本机端口号 */
	port: number;

	/** 可追加记录的测试会话文件路径 */
	file: string;
}

/**
 * 使用合成会话数据启动独立的本地 HTTP 测试服务
 * @param t 测试上下文
 */
async function fixture(t: TestContext): Promise<IFixture> {
	const home = mkdtempSync(join(tmpdir(), "insights-server-"));
	const dir = join(home, "sessions", "2026", "01", "01");
	mkdirSync(dir, { recursive: true });
	const prefix = join(dir, "rollout-2026-01-01T00-00-00-");
	const file = prefix + thread + ".jsonl";

	// 在同一目录放置有效和损坏的文件，便于检查单个会话读取失败时的影响
	writeFileSync(file, records.join("\r\n") + "\r\n");
	writeFileSync(prefix + broken + ".jsonl", "PRIVATE_BAD_JSON\n");
	writeFileSync(join(home, "session_index.jsonl"), [
		JSON.stringify({ id: thread, thread_name: "会话测试" }),
		JSON.stringify({ id: indexed, thread_name: "仅有索引" }),
	].join("\n") + "\n");
	const server = createApp(home);

	/** 关闭 HTTP 服务并清理临时会话目录 */
	async function cleanup(): Promise<void> {
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			await closed;
		}
		rmSync(home, { recursive: true, force: true });
	}

	t.after(cleanup);

	// 由系统选择空闲端口，避免并发测试争用固定端口
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { port: address.port, file };
}

/**
 * 向本地测试服务发送 GET 请求并返回响应状态和正文
 * @param port 当前用例的监听端口
 * @param path 可带查询参数的请求路径，如 `/api/sessions/123e4567-e89b-12d3-a456-426614174000`
 * @param fields 本次请求使用的请求头
 */
async function request(port: number, path: string, fields: Record<string, string> = headers): Promise<Response> {
	// 直接传入原始路径，避免 URL 构造器预先规范化待测试的路径片段
	const client = get({ host: "127.0.0.1", port, path, headers: fields, agent: false });
	const [incoming] = await once(client, "response") as [IncomingMessage];
	const chunks: Buffer[] = [];
	for await (const chunk of incoming) chunks.push(chunk);
	const body = Buffer.concat(chunks).toString("utf8");

	// 成功与失败响应都应禁止缓存，且正文中不能出现预设的私密标记
	assert.equal(incoming.headers["cache-control"], "no-store");
	assert.doesNotMatch(body, /PRIVATE_/);
	return new Response(body, { status: incoming.statusCode });
}

/**
 * 判断公开目录条目是否包含预期的线程和默认分支
 * @param item 会话列表中单个公开条目
 */
function hasThread(item: Record<string, unknown>): boolean {
	return item.id === thread && item.preferred === thread && Array.isArray(item.branches) && item.branches.includes(thread);
}

/**
 * 验证从会话目录加载快照、按行查询和检测文件更新的完整流程
 * @param t 测试上下文
 */
async function replay(t: TestContext): Promise<void> {
	const { port, file } = await fixture(t);

	// 应用首页只加载静态资源，当前会话的快照由接口提供
	const html = await (await request(port, "/", {})).text();
	assert.match(html, /<script src="\/app\.js"/);
	assert.doesNotMatch(html, /仅在原行可见|id="snapshot"/);

	// Codex 沿用不带产品名的目录入口，未创建状态库时仍应列出分支并隐藏文件名和返回正文
	const list = await request(port, root, { ...headers, Origin: "http://127.0.0.1:" + port });
	assert.equal(list.status, 200);
	const catalog = await list.json();
	assert.equal(catalog.degraded, true);
	assert.doesNotMatch(JSON.stringify(catalog), /rollout-|仅在原行可见/);
	assert.equal("provider" in catalog, false);
	const listed = catalog.items.find(hasThread);
	assert.ok(listed);
	assert.equal("provider" in listed, false);
	assert.deepEqual(listed.branches, [thread]);

	// 打开分支后应得到快照标识和行引用，工具返回仍保留在服务端
	const result = await request(port, detail + "?branch=" + thread);
	assert.equal(result.status, 200);
	const data = await result.json();
	assert.ok(data.snapshot);
	assert.equal(data.replay.files[0]?.thread, thread);
	assert.doesNotMatch(JSON.stringify(data), /仅在原行可见/);
	const entry = data.replay.rounds[0].entries[1];
	assert.equal(entry.key, "A-4");
	assert.equal(entry.lines[1].raw, "");

	// 线上快照和离线页面保持相同的 Codex 产品缺省值与公开字段
	assert.equal("provider" in data.replay, false);
	assert.equal("role" in data.replay.files[0], false);
	assert.equal("role" in data.replay.rounds[0], false);
	assert.equal("origin" in entry, false);
	assert.equal("sourceKind" in entry.lines[1], false);

	// 同一快照下，普通返回应保留原始空白，含私密字段的调用应已遮盖
	const query = "?snapshot=" + encodeURIComponent(data.snapshot);
	const line = await request(port, detail + "/records/A/5" + query);
	assert.equal(line.status, 200);
	const record = await line.json();
	assert.equal(record.raw, output);
	assert.equal("sourceKind" in record, false);
	const masked = await request(port, detail + "/records/A/4" + query);
	assert.equal((await masked.json()).masked, true);

	// 隐藏内容不能命中搜索，按行号或正文都应定位到同一调用的返回行
	const hidden = await request(port, detail + "/search" + query + "&q=PRIVATE_");
	assert.deepEqual((await hidden.json()).matches, {});
	for (const term of ["A:5", "仅在原行可见"]) {
		const hits = await request(port, detail + "/search" + query + "&q=" + encodeURIComponent(term));
		assert.deepEqual((await hits.json()).matches, { "A-4": 5 });
	}

	// 追加一条完成记录后，应能检测到变更并在新快照中看到终态
	const changes = detail + "/changes" + query;
	assert.equal((await (await request(port, changes)).json()).changed, false);
	appendFileSync(file, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn" } }) + "\n");
	assert.equal((await (await request(port, changes)).json()).changed, true);
	const refreshed = await (await request(port, detail)).json();
	assert.notEqual(refreshed.snapshot, data.snapshot);
	assert.equal(refreshed.replay.rounds[0].entries.at(-1).kind, "task_complete");
}

/**
 * 验证仅启用 Codex 时的当前线程标记和其他产品的访问限制
 * @param t 测试上下文
 */
async function codexOnly(t: TestContext): Promise<void> {
	const { port } = await fixture(t);
	const previous = process.env.CODEX_THREAD_ID;
	try {
		// 只有目录中存在的逻辑线程才可标记为当前线程
		process.env.CODEX_THREAD_ID = thread;
		const matched = await request(port, root);
		assert.equal(matched.status, 200);
		assert.equal((await matched.json()).current, thread);

		// 刷新时不再匹配，应省略标记并避免泄露其他目录的线程 ID
		process.env.CODEX_THREAD_ID = missing;
		const unmatched = await request(port, root);
		assert.equal(unmatched.status, 200);
		assert.equal("current" in (await unmatched.json()), false);
	} finally {
		if (previous === undefined) delete process.env.CODEX_THREAD_ID;
		else process.env.CODEX_THREAD_ID = previous;
	}

	// 未启用的产品在目录、详情和快照查询中均应返回 404，优先于快照参数校验
	for (const [directory, id] of [["/api/claude/sessions", thread], ["/api/ued/sessions", "codex~" + thread]] as const) {
		const session = directory + "/" + id;
		for (const path of [directory, session, session + "/changes", session + "/changes?snapshot=unknown"]) {
			const response = await request(port, path);
			assert.equal(response.status, 404, path);
			assert.equal((await response.json()).error, "not-found", path);
		}
	}
}

/**
 * 验证 HTTP 在无候选、显式空选择和多物理分支之间的处理顺序
 * @param t 测试上下文
 */
async function branches(t: TestContext): Promise<void> {
	const { port, file } = await fixture(t);

	// 只有名称索引的线程仍出现在目录中，显式传空值也不能绕过空候选检查
	const catalog = await (await request(port, root)).json();
	const absent = catalog.items.find((item: Record<string, unknown>): boolean => item.id === indexed);
	assert.ok(absent);
	assert.deepEqual(absent.branches, []);
	assert.equal("preferred" in absent, false);
	const unavailable = await request(port, root + "/" + indexed + "?branch=");
	assert.equal(unavailable.status, 404);
	assert.equal((await unavailable.json()).error, "not-found");

	// 单候选已有首选值，显式传空串仍要求选择，未知 ID 和本机路径都不能代替合法分支
	const empty = await request(port, detail + "?branch=");
	assert.equal(empty.status, 409);
	assert.equal((await empty.json()).error, "choose-branch");
	for (const branch of [missing, file]) {
		const unknown = await request(port, detail + "?branch=" + encodeURIComponent(branch));
		assert.equal(unknown.status, 404);
		assert.equal((await unknown.json()).error, "not-found");
	}

	// 刷新目录加入第二个物理文件，无状态库指向时不能自动选择
	const branch = "44444444-4444-4444-8444-444444444444";
	const fork = file.replace(/\.jsonl$/, "_" + branch + ".jsonl");
	writeFileSync(fork, records.join("\n") + "\n");
	const refreshed = await (await request(port, root)).json();
	const item = refreshed.items.find((row: Record<string, unknown>): boolean => row.id === thread);
	assert.ok(item);
	assert.deepEqual(item.branches.sort(), [thread, branch]);
	assert.equal("preferred" in item, false);
	const ambiguous = await request(port, detail);
	assert.equal(ambiguous.status, 409);
	assert.equal((await ambiguous.json()).error, "choose-branch");

	// 按物理 ID 选定第二个文件，后续按逻辑线程 ID 读取同一快照
	const selected = await request(port, detail + "?branch=" + branch);
	assert.equal(selected.status, 200);
	const data = await selected.json();
	assert.equal(data.replay.files[0].path, fork);
	assert.equal(data.replay.files[0].thread, thread);
	const line = await request(port, detail + "/records/A/5?snapshot=" + encodeURIComponent(data.snapshot));
	assert.equal((await line.json()).raw, output);
}

/**
 * 验证服务拒绝不合规请求并隔离损坏的会话
 * @param t 测试上下文
 */
async function rejected(t: TestContext): Promise<void> {
	const { port } = await fixture(t);

	// 检查缺少应用请求头、来源不匹配和主机名不匹配三种情况
	const blocked: Record<string, string>[] = [
		{}, { ...headers, Origin: "https://other.invalid" }, { ...headers, Host: "other.invalid" },
	];
	for (const fields of blocked) {
		const response = await request(port, root, fields);
		assert.ok(response.status >= 400 && response.status < 500);
	}

	// 即使线程存在，相似的路径段也不能回退到 Codex 会话，末尾空 ID 同样无效
	for (const path of [root + "-extra/" + thread, "/api/sessionX/" + thread, root + "/"]) {
		const response = await request(port, path);
		assert.equal(response.status, 404, path);
		assert.equal((await response.json()).error, "not-found", path);
	}

	// 用有效快照区分搜索参数错误与路径错误，末尾空段不能被忽略
	const data = await (await request(port, detail)).json();
	const query = "?snapshot=" + encodeURIComponent(data.snapshot);
	for (const term of ["%20", "a".repeat(1025)]) {
		const response = await request(port, detail + "/search" + query + "&q=" + term);
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { error: "bad-request" });
	}
	for (const suffix of ["/changes/", "/records/A/4/", "/records/A/0", "/records/A/9007199254740992"]) {
		const response = await request(port, detail + suffix + query);
		assert.equal(response.status, 404, suffix);
		assert.deepEqual(await response.json(), { error: "not-found" });
	}

	// 使用有效快照对照不存在的分支、无效快照、隐藏行及越界路径
	for (const path of [root + "/" + missing, detail + "/records/A/4?snapshot=unknown",
		root + "/" + broken + "/records/A/4" + query, detail + "/records/A/4",
		detail + "/records/A/1" + query, detail + "/records/A/3" + query, detail + "/records/A/100" + query,
		detail + "/records/%2E%2E%2Fsession_index.jsonl/1" + query]) {
		const response = await request(port, path);
		assert.ok(response.status >= 400 && response.status < 500, path);
		assert.equal(typeof (await response.json()).error, "string");
	}

	// 损坏的文件只能返回错误信息，其他会话仍应可读
	const corrupt = await request(port, root + "/" + broken);
	assert.ok(corrupt.status >= 400);
	assert.equal(typeof (await corrupt.json()).error, "string");
	assert.equal((await request(port, detail)).status, 200);
}

void test("HTTP API 按快照从合成会话检索工具返回并检测 JSONL 追加", replay);
void test("仅启用 Codex 时只标记目录内的当前线程并拒绝其他产品的请求", codexOnly);
void test("HTTP API 区分空候选、空选择和未指定的多分支，物理 ID 只用于选定文件", branches);
void test("HTTP API 拒绝跨域、越界与隐藏行，坏文件不影响正常会话", rejected);
