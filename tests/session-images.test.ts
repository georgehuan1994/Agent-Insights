import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import type { ICatalog, IDetail, IPage, ISnapshot } from "../packages/engine/protocol.js";
import { startCliServer } from "./cli-server.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const headers = { "x-agent-insights": "1" };

/**
 * 使用相同的合成会话验证普通和压缩日志，临时附件目录与所有插件来源均按进程隔离
 * @param t 测试上下文，负责回收服务与样本
 * @param remote 是否以个人服务器模式加载压缩日志并授权两个图片目录
 */
async function fixture(t: TestContext, remote: boolean) {
	// macOS 临时目录可能经符号链接访问，附件记录必须与服务器授权的真实目录一致
	const root = mkdtempSync(join(realpathSync(tmpdir()), "ainsights-images-"));
	const env = {
		...process.env, TEMP: root, TMP: root, TMPDIR: root, AGENT_INSIGHTS_HOME: join(root, "profile"),
		AGENT_INSIGHTS_MARKET: resolve("market.json"), AGENT_INSIGHTS_RELEASES: join(root, "releases"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), COPILOT_HOME: join(root, "copilot"),
		VSCODE_USER_HOME: join(root, "vscode"), UED_HOME: join(root, "ued"),
	};
	const id = "019b6000-1111-7000-8000-000000000001";
	const dir = join(env.CODEX_HOME, remote ? "archived_sessions" : "sessions/2026/12/10");
	const first = join(root, "图片"), second = join(root, "captures"), other = join(root, "captures-other");
	for (const folder of [dir, first, second, other]) mkdirSync(folder, { recursive: true });
	const clipboard = join(root, "codex-clipboard-" + id + ".png");
	const file = join(first, "sample.png");
	const big = Buffer.from(png, "base64");
	big.writeUInt32BE(40_000_001, 16);
	for (const path of [clipboard, file, join(other, "secret.png")]) writeFileSync(path, png, "base64");
	writeFileSync(join(second, "sample.gif"), gif, "base64");
	writeFileSync(join(second, "large.png"), big);
	writeFileSync(join(second, "invalid.jpg"), "not an image");
	symlinkSync(other, join(second, "link"), "junction");

	// 以非 ASCII 前缀、转义斜杠和 CRLF 验证物理字节定位，正文中的路径不应被识别为附件
	const paths = [clipboard, file, join(second, "sample.gif"), join(second, "missing.png"), join(other, "secret.png"),
		join(second, "link", "secret.png"), join(second, "large.png"), join(second, "invalid.jpg")];
	const rows = [
		{ type: "session_meta", payload: { id, cwd: "D:\\demo", originator: "Codex Desktop" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "demo" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: [
			{ type: "input_text", text: "对比两张图片 sample.png" },
			{ type: "input_image", image_url: "data:image/png;base64," + png },
			...paths.map(path => ({ type: "local_image", path })),
		] } },
		{ type: "response_item", payload: { type: "image_generation_call", id: "generated", status: "completed", result: gif } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "picture",
			output: JSON.stringify([{ type: "output_image", data: png }]) } },
	];
	const log = rows.map((row, ordinal) => JSON.stringify({ ...row, ordinal, timestamp: "2026-12-10T08:00:00Z" })
		.replaceAll("/", "\\/") + "\r\n").join("");
	const path = join(dir, "rollout-2026-12-10T08-00-00-" + id + ".jsonl" + (remote ? ".zst" : ""));
	writeFileSync(path, remote ? zstdCompressSync(Buffer.from(log)) : log);
	if (remote) otherSources(root, file);
	const args = remote ? ["serve", "--public-url", "https://insights.example.org", "--image-root", first, "--image-root", second] : [];
	const url = await startCliServer(t, args, root, env);

	/**
	 * 通过工作台公开接口检查快照数据
	 * @param route 查询路由和参数
	 */
	async function api<T>(route: string): Promise<T> {
		const response = await fetch(url + "api/" + route, { headers, signal: t.signal });
		assert.equal(response.status, 200, route);
		return await response.json() as T;
	}

	// 等待异步目录发现完成，不能误用已安装的插件或用户目录
	let catalog = await api<ICatalog>("catalog");
	while (catalog.plugins.some(item => item.status === "loading")) {
		await delay(30, undefined, { signal: t.signal });
		catalog = await api<ICatalog>("catalog");
	}
	const entry = catalog.sessions.find(session => session.id === id)?.entries[0]?.id;
	assert.ok(entry);
	const snapshot = (await api<ISnapshot>("open?entry=" + encodeURIComponent(entry))).id;
	const page = await api<IPage>("events?snapshot=" + encodeURIComponent(snapshot));
	const images = page.items.filter(item => item.images);
	assert.deepEqual(images.map(item => item.images), [paths.length + 1, 1, 1]);
	const entity = images[0]!.id;
	const detail = await api<IDetail>("inspect?" + new URLSearchParams({ snapshot, entity }));
	assert.equal(detail.entity.images, paths.length + 1);
	const visible = JSON.stringify({ page, detail });
	for (const value of [png, gif, "secret.png", "invalid.jpg"]) assert.ok(!visible.includes(value), value);

	/** 仅以快照内的活动标识和图序号访问图片 */
	const base = url + "api/image?" + new URLSearchParams({ snapshot, entity }) + "&index=";
	const generated = url + "api/image?" + new URLSearchParams({ snapshot, entity: images[1]!.id, index: "0" });
	const serialized = url + "api/image?" + new URLSearchParams({ snapshot, entity: images[2]!.id, index: "0" });
	return { base, generated, serialized, path, log, file, catalog, api, url };
}

/**
 * 构造内嵌在消息、写入独立资产行及保存在 VS Code 文件字段中的三种图片
 * @param root 运行个人服务器的隔离目录
 * @param file 额外授权目录中的本机附件，路径包含非 ASCII 字符
 */
function otherSources(root: string, file: string) {
	const claude = join(root, "claude", "projects", "D--demo");
	const sdk = join(root, "copilot", "session-state", sdkId);
	const local = join(root, "vscode", "workspaceStorage", "demo", "chatSessions");
	for (const dir of [claude, sdk, local]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(claude, claudeId + ".jsonl"), JSON.stringify({
		type: "user", sessionId: claudeId, uuid: "u1", cwd: "D:\\demo", entrypoint: "cli",
		message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] },
	}) + "\n");

	// 资产行晚于实际消息，工作台不应从用户消息的字节范围回读
	const startTime = "2026-12-10T08:00:00.000Z";
	writeFileSync(join(sdk, "events.jsonl"), [
		{ type: "session.start", data: { sessionId: sdkId, producer: "copilot-agent", version: 1,
			startTime, copilotVersion: "0.0.0", context: { cwd: "D:\\demo" } } },
		{ type: "user.message", data: { content: "图片", attachments: [{ type: "blob", mimeType: "image/gif", assetId: "a" }] } },
		{ type: "session.binary_asset", data: { type: "image", mimeType: "image/gif", assetId: "a", data: gif } },
	].map((row, i) => JSON.stringify({ ...row, timestamp: startTime, id: "e" + i, parentId: i ? "e" + (i - 1) : null })).join("\n") + "\n");

	// 命名根的单文件多行 JSON 同时覆盖本机 URI 和分解后的盘符路径
	const uri = pathToFileURL(file);
	const variables = [{ kind: "image", value: uri.href }, { kind: "image", value: { scheme: "file", path: decodeURI(uri.pathname) } }];
	writeFileSync(join(local, "chat.json"), JSON.stringify({ version: 3, sessionId: "chat", requests: [
		{ requestId: "r", message: { text: "两张图片" }, variableData: { variables }, response: [] },
	] }, null, 2));
}

const claudeId = "123e4567-e89b-42d3-a456-426614174000";
const sdkId = "123e4567-e89b-42d3-a456-426614174001";

test("本机工作台按证据回读内嵌和剪贴板图片，允许会话追加并拒绝替换后的字段", { timeout: 30_000 }, async t => {
	const { base, generated, serialized, path, log } = await fixture(t, false);
	assert.equal((await fetch(base + "0")).status, 403);
	assert.equal((await fetch(base + "0", { headers: { ...headers, origin: "https://other.example.org" } })).status, 403);
	assert.equal((await fetch(base + "0&path=x", { headers })).status, 400);
	assert.equal((await fetch(base + "99", { headers })).status, 404);
	assert.equal((await fetch(base.replace(/snapshot=[^&]+/, "snapshot=expired") + "0", { headers })).status, 410);

	// 同一目录中只有 Codex 明确约定的剪贴板文件自动可读
	const clip = await fetch(base + "1", { headers });
	assert.equal(clip.headers.get("x-image-source"), "file");
	assert.equal(Buffer.from(await clip.arrayBuffer()).toString("base64"), png);
	assert.equal((await fetch(base + "2", { headers })).status, 403);
	appendFileSync(path, "{}\r\n");
	const image = await fetch(base + "0", { headers });
	assert.equal(image.headers.get("content-type"), "image/png");
	assert.equal(image.headers.get("cache-control"), "no-store");
	assert.equal(image.headers.get("x-image-source"), "embedded");
	assert.equal(Buffer.from(await image.arrayBuffer()).toString("base64"), png);
	assert.equal(Buffer.from(await (await fetch(generated, { headers })).arrayBuffer()).toString("base64"), gif);
	assert.equal(Buffer.from(await (await fetch(serialized, { headers })).arrayBuffer()).toString("base64"), png);
	writeFileSync(path, log.replace("iVBOR", "iVBOX"));
	assert.equal((await fetch(base + "0", { headers })).status, 409);
});

test("个人服务器按目录授权读取当前文件，同批回读归档原图并校验预览版本", { timeout: 30_000 }, async t => {
	const { base, generated, file, catalog, api, url } = await fixture(t, true);

	// 除 Codex 外，还需经正式的快照发布和当前根校验，核实其他插件的真实字节
	for (const [id, expected] of [["D--demo/" + claudeId, [png]], [sdkId, [gif]], ["workspaceStorage/demo/chat", [png, png]]] as const) {
		const entry = catalog.sessions.find(item => item.id === id)?.entries[0]?.id;
		assert.ok(entry, id);
		const snapshot = (await api<ISnapshot>("open?entry=" + encodeURIComponent(entry))).id;
		const page = await api<IPage>("events?snapshot=" + encodeURIComponent(snapshot));
		assert.doesNotMatch(JSON.stringify(page), /iVBORw0K|R0lGODlh|sample\.png/);
		const rows = page.items.filter(row => row.images);
		assert.deepEqual(rows.map(row => row.images), [expected.length], id);
		for (const [index, bytes] of expected.entries()) {
			const params = new URLSearchParams({ snapshot, entity: rows[0]!.id, index: String(index) });
			const response = await fetch(url + "api/image?" + params, { headers });
			assert.equal(response.status, 200, id);
			assert.equal(Buffer.from(await response.arrayBuffer()).toString("base64"), bytes);
		}
	}
	const [embedded, result, first, second] = await Promise.all([base + "0", generated, base + "2", base + "3"]
		.map(async url => fetch(url, { headers })));
	assert.equal(Buffer.from(await embedded!.arrayBuffer()).toString("base64"), png);
	assert.equal(Buffer.from(await result!.arrayBuffer()).toString("base64"), gif);
	assert.equal(Buffer.from(await first!.arrayBuffer()).toString("base64"), png);
	assert.equal(Buffer.from(await second!.arrayBuffer()).toString("base64"), gif);
	const version = first!.headers.get("x-image-version");
	assert.ok(version);
	writeFileSync(file, gif, "base64");
	assert.equal((await fetch(base + "2&version=" + version, { headers })).status, 409);
	assert.equal((await fetch(base + "2", { headers })).headers.get("content-type"), "image/gif");

	// 缺失文件、同前缀的相邻目录、链接越界、过大尺寸与伪造格式独立失败
	for (const [index, status] of [404, 403, 403, 413, 415].entries()) {
		const response = await fetch(base + (index + 4), { headers });
		assert.equal(response.status, status);
		assert.ok(!(await response.text()).includes("secret.png"));
	}

	// 反向代理保留公开 Host 时也能返回原图
	const status = await new Promise<number | undefined>((resolve, reject) => {
		get(base + "0", { headers: { ...headers, host: "insights.example.org", origin: "https://insights.example.org" } }, response => {
			response.resume();
			resolve(response.statusCode);
		}).on("error", reject);
	});
	assert.equal(status, 200);
});
