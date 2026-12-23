import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { request } from "node:http";
import { once } from "node:events";
import { create } from "tar";
import { ManagementService, shouldRestart, type TManagement } from "../apps/cli/management.js";
import { activeLanguages, settings } from "../apps/cli/settings.js";
import { server } from "../apps/cli/server.js";
import { Workspace } from "../packages/engine/workspace.js";
import { managedServer } from "./managed-server.js";

test("服务器检查浏览器来源，管理接口只接收声明的请求格式", async t => {
	const { url, home, cli } = await managedServer(t, "--host", "0.0.0.0");
	const origin = new URL(url).origin;
	const headers = { "x-agent-insights": "1", "content-type": "application/json" };
	const body = JSON.stringify({ action: "save", settings: { check: false } });
	const endpoint = url + "api/settings";
	const blocked: Record<string, string>[] = [{}, { origin: "https://example.org" }, { origin, "sec-fetch-site": "cross-site" }, { origin, "x-agent-insights": "0" }];
	for (const extra of blocked) {
		assert.equal((await fetch(endpoint, { method: "POST", body, headers: { ...headers, ...extra } })).status, 403);
	}
	assert.equal((await fetch(endpoint, { method: "POST", body, headers: { ...headers, origin, "content-type": "text/plain" } })).status, 400);
	const failures = await Promise.all(["zh-CN", "en"].map(async language => {
		const response = await fetch(endpoint, { method: "POST", body: "{}", headers: { ...headers, origin, "x-agent-insights-language": language } });
		return (await response.json()).error;
	}));
	assert.deepEqual(failures, ["管理请求无效", "Invalid management request."]);
	assert.equal((await fetch(endpoint, { method: "POST", body: " ".repeat(17000), headers: { ...headers, origin } })).status, 400);
	assert.equal((await fetch(url + "api/editor", { headers })).status, 403);
	assert.match(await (await fetch(url)).text(), /data-server="true"/);
	assert.equal((await fetch(endpoint, { method: "POST", body, headers: { ...headers, origin } })).status, 200);
	assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).check, false);

	// 从 CLI 设置自动更新后，手动检查仍只返回候选，不执行应用切换
	cli("settings", "app", "on");
	const state: TManagement = await (await fetch(url + "api/update", {
		method: "POST", headers: { ...headers, origin }, body: JSON.stringify({ action: "check" }),
	})).json();
	assert.equal(state.settings.app, true);
	assert.equal(state.app.pending, undefined);
	assert.ok(state.app.checkedAt);
	assert.deepEqual(state.errors, []);
});

test("反向代理只接受声明的根地址，转发头不能扩展来源", async t => {
	const workspace = new Workspace([]);
	const app = server(workspace, { remote: true, origin: "https://insights.example.org" });
	t.after(() => { app.close(); workspace.close(); });
	app.listen(0, "127.0.0.1");
	await once(app, "listening");
	const address = app.address();
	assert.ok(address && typeof address !== "string");
	const port = address.port;

	/**
	 * 用低层 HTTP 请求模拟保留外部 Host 的代理
	 * @param host 浏览器使用的站点
	 * @param origin 操作来源
	 */
	async function status(host: string, origin: string) {
		const req = request({ host: "127.0.0.1", port, path: "/api/catalog",
			headers: { host, origin, "x-forwarded-host": "insights.example.org", "x-agent-insights": "1" } });
		req.end();
		const [res] = await once(req, "response");
		res.resume();
		return res.statusCode;
	}

	assert.equal(await status("insights.example.org", "https://insights.example.org"), 200);
	assert.equal(await status("other.example.org", "https://other.example.org"), 403);
	assert.equal(await status("insights.example.org", "http://insights.example.org"), 403);
});

test("跨终端完成网页上传、命令行授权、网页禁用、命令行卸载和语言包切换", async t => {
	const { root, url, cli } = await managedServer(t);
	const headers = { "x-agent-insights": "1", origin: new URL(url).origin };

	/**
	 * 向工作台提交管理操作并读取最新清单
	 * @param route 接口名称
	 * @param input 归档字节或命令参数
	 */
	async function post(route: string, input: object): Promise<TManagement> {
		const file = Buffer.isBuffer(input);
		const result = await fetch(url + "api/" + route, {
			method: "POST", headers: { ...headers, "content-type": file ? "application/octet-stream" : "application/json" },
			body: file ? new Uint8Array(input) : JSON.stringify(input),
		});
		const data = await result.json();
		assert.equal(result.status, 200, JSON.stringify(data));
		return data;
	}

	const file = join(root, "example.tgz");
	await create({ file, cwd: "examples/my-agent", gzip: true, prefix: "package/" }, ["index.ts", "package.json"]);
	const state = await post("upload", readFileSync(file));
	const item = state.plugins.find(plugin => plugin.id === "my-agent");
	assert.ok(item && !item.enabled);
	cli("plugin", "enable", item.id, "--trust", "--digest", item.digest);
	const catalog = await (await fetch(url + "api/catalog", { headers })).json();
	assert.equal(catalog.plugins.length, 5);
	assert.equal((await post("plugin", { action: "disable", target: item.id })).plugins.filter(plugin => plugin.enabled).length, 4);
	cli("plugin", "remove", item.id);
	assert.equal((await post("language", { action: "install", target: "ja" })).plugins.length, 4);
	assert.match(cli("--lang", "ja", "--help"), /個人用サーバー/);
	cli("language", "remove", "ja");
	assert.deepEqual(await (await fetch(url + "api/languages", { headers })).json(), []);
	assert.equal((await fetch(url + "api/plugin", {
		method: "POST", headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify({ action: "install", target: resolveExample() }),
	})).status, 400);

	/** 构造确实存在的服务器目录，验证网页不会将其当作插件安装来源 */
	function resolveExample() {
		writeFileSync(join(root, "package.json"), '{"name":"example","version":"1.0.0"}');
		return root;
	}
});

test("本地等待下次启动，服务器需要候选版本且连续空闲满两分钟", () => {
	assert.equal(shouldRestart(false, "1.2.0", 300000), false);
	assert.equal(shouldRestart(true, undefined, 300000), false);
	assert.equal(shouldRestart(true, "1.2.0", 119999), false);
	assert.equal(shouldRestart(true, "1.2.0", 120000), true);
});

test("可见页面阻止空闲重启，隐藏后轮询状态不会推迟切换", t => {
	const home = mkdtempSync(join(tmpdir(), "ainsights-idle-"));
	const workspace = new Workspace([]);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	settings(home, { check: false, app: true });
	writeFileSync(join(home, "launcher.json"), JSON.stringify({ id: "test", pid: process.pid, current: "1.0.0" }));
	writeFileSync(join(home, "updates.json"), JSON.stringify({ active: "1.0.0", pending: "1.1.0", job: { phase: "ready", id: "next", version: "1.1.0" } }));
	const service = new ManagementService(home, workspace, true);
	t.after(() => {
		service.close();
		workspace.close();
		rmSync(home, { recursive: true, force: true });
	});
	const request = join(home, "restart.json");
	for (let i = 0; i < 10; i++) {
		t.mock.timers.tick(15_000);
		service.pulse();
	}
	assert.ok(!existsSync(request));
	t.mock.timers.tick(117_000);
	assert.equal(service.status().app.pending, "1.1.0");
	assert.ok(!existsSync(request));
	t.mock.timers.tick(3000);
	assert.equal(JSON.parse(readFileSync(request, "utf8")).job, "next");
});

test("词典按组件匹配版本，不把失配插件的文案用于新版", t => {
	const home = mkdtempSync(join(tmpdir(), "ainsights-translations-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const result = activeLanguages(home, [{
		locale: "fr", name: "Français", targets: { app: "*", "plugin.claude": "^1.0", "plugin.codex": ">=99" },
		messages: { "web.language": "Langue", "plugin.claude.open": "Ouvrir", "plugin.codex.old": "Ancien", "plugin.ued.key": "Autre" },
	}]);
	assert.deepEqual(result[0]?.messages, { "web.language": "Langue", "plugin.claude.open": "Ouvrir" });
});
