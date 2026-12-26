import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ICatalog, IOverview, ISnapshot } from "../packages/engine/protocol.js";

const cli = resolve("dist/cli.mjs");

test("外部来源可独立打开，分析器失败不阻塞其他分析或主快照", { timeout: 30_000 }, async t => {
	const { cwd, options, invoke } = fixture(t);
	for (const id of ["local-test", "counter", "broken"]) {
		if (id !== "local-test") {
			assert.equal(invoke("create", id).status, 0);
			const body = id === "counter" ? 'yield { diagnostics:[{ code:"plugin.counter.count", message:{ key:"count", args:{ n:(await view.page("entities", 0, 100)).length } } }] }' : 'throw new Error("private_failure")';
			writeFileSync(join(cwd, id, "index.ts"), `export default {
				id:"${id}",name:"${id}",apiVersion:2,version:"0.1.0",
				messages:{ count:{ defaultMessage:"Count {n}", args:{ n:"integer" }, context:"Test count" } },
				async *analyze(view) { ${body} }
			}`);
		}
		assert.equal(invoke("install", "./" + id).status, 0);
		assert.equal(invoke("enable", id, "--trust").status, 0);
	}

	// 隔离真实用户目录，只验证已安装的样本及两个独立的分析插件
	const none = join(cwd, "missing");
	const child = spawn(process.execPath, [cli, "--no-open", "--port", "0"], {
		...options, stdio: ["ignore", "pipe", "pipe", "ipc"],
		env: { ...options.env, CODEX_HOME: none, CLAUDE_CONFIG_DIR: none, UED_HOME: none, COPILOT_HOME: none, VSCODE_USER_HOME: none },
	});
	try {
		const [line] = await once(child.stdout!, "data");
		const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(line))?.[0];
		assert.ok(url);
		const api = async <T>(route: string): Promise<T> => {
			const res = await fetch(url + "api/" + route, { headers: { "x-agent-insights": "1" } });
			assert.equal(res.status, 200);
			return res.json() as Promise<T>;
		};
		let data = await api<ICatalog>("catalog");
		for (let n = 0; n < 100 && !data.sessions.length; n++) {
			await delay(80);
			data = await api<ICatalog>("catalog");
		}
		const entry = data.sessions[0]?.entries[0];
		assert.ok(entry && !entry.resource && !entry.data);
		const snap = await api<ISnapshot>("open?entry=" + entry.id);
		assert.equal(snap.count, 16);
		let info = await api<IOverview>("summary?snapshot=" + snap.id);
		assert.ok(info.pending);
		for (let n = 0; n < 100 && info.pending; n++) {
			await delay(80);
			info = await api<IOverview>("summary?snapshot=" + snap.id);
		}
		assert.equal(info.pending, false);
		assert.deepEqual(info.diagnostics.map(d => d.message).sort(), ["Count 16", "analysis.failed"]);
		assert.equal(info.diagnostics.find(d => d.message === "analysis.failed")?.analysisFailure, "broken");
		assert.doesNotMatch(JSON.stringify(info), /private_failure/);
	} finally {
		if (child.connected) {
			const stopped = once(child, "exit");
			child.disconnect();
			await stopped;
		}
	}
});

/**
 * 为每个命令场景隔离工作目录和用户安装清单
 * @param t 测试上下文
 */
function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "agent-insights-extensions-"));

	// Windows 在监听进程退出后可能短暂占用插件目录，有限重试后仍无法删除就报告失败
	t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
	const home = join(cwd, "config");
	// 固定测试文案语言，防止宿主终端偏好影响中文断言
	const options = { cwd, env: { ...process.env, LC_ALL: "zh_CN.UTF-8", AGENT_INSIGHTS_HOME: home,
		AGENT_INSIGHTS_MARKET: resolve("market.json") }, windowsHide: true };
	const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, "plugin", ...args], {
		...options, encoding: "utf8", timeout: 30000
	});
	const create = invoke("create", "local-test");
	assert.equal(create.status, 0, create.stderr);
	return { home, cwd, options, invoke, source: join(cwd, "local-test", "index.ts") };
}

test("生成插件可以检查，安装和列举不执行代码，信任与构建产物绑定", { skip: !existsSync(cli) }, t => {
	const { home, cwd, invoke, source } = fixture(t);
	// 脚手架中的扩展动作、词典与插件命名空间必须一致，附加根只在显式绑定后可见
	const pkg = JSON.parse(readFileSync(join(cwd, "local-test", "package.json"), "utf8"));
	assert.deepEqual(pkg.agentInsights, { id: "local-test", apiVersion: 2, entry: "index.ts" });
	const language = JSON.parse(readFileSync(join(cwd, "local-test", "ja.json"), "utf8"));
	assert.deepEqual(Object.keys(language.targets), ["plugin.local-test"]);
	assert.ok(Object.keys(language.messages).every(key => key.startsWith("plugin.local-test.")));
	const bound = invoke("check", "./local-test", "--bind", "archive=./local-test/archive");
	assert.equal(bound.status, 0, bound.stderr);
	assert.match(bound.stdout, /2 个入口/);
	const check = invoke("check", "./local-test");
	assert.equal(check.status, 0, check.stderr);
	assert.match(check.stdout, /检查通过 local-test · 1 个入口/);

	// 只有明确启用后，插件顶层代码才可以创建标记文件
	const marker = join(cwd, "executed.txt");
	appendFileSync(source, '\nimport { writeFileSync } from "node:fs";\nwriteFileSync(' + JSON.stringify(marker) + ', "ran");\n');
	const install = invoke("install", "./local-test");
	assert.equal(install.status, 0, install.stderr);
	assert.match(invoke("list").stdout, /local-test 已禁用/);
	assert.notEqual(invoke("enable", "local-test").status, 0);
	assert.equal(existsSync(marker), false);
	const enable = invoke("enable", "local-test", "--trust");
	assert.equal(enable.status, 0, enable.stderr);
	assert.equal(existsSync(marker), true);
	assert.match(invoke("list").stdout, /local-test 已启用/);
	assert.equal(invoke("disable", "local-test").status, 0);

	// 外部替换不能绕过原模块摘要
	const [{ module }] = JSON.parse(readFileSync(join(home, "plugins.json"), "utf8"));
	appendFileSync(module, "\n// changed\n");
	assert.match(invoke("list").stdout, /文件已变化/);
	assert.notEqual(invoke("enable", "local-test", "--trust").status, 0);
	assert.equal(invoke("remove", "local-test").status, 0);
	assert.deepEqual(JSON.parse(readFileSync(join(home, "plugins.json"), "utf8")), []);
	assert.ok(existsSync(source));
});

test("检查命令拒绝缺失关系端点和随机对象标识", { skip: !existsSync(cli) }, t => {
	const { source, invoke } = fixture(t);
	const definition = (batch: string) => `
		export default {
			id: "local-test", name: "Test", apiVersion: 2, version: "0.1.0",
			source: {
				async *discover() { yield { id: "s", label: { raw: "Test" }, entries: [{ id: "file" }] }; },
				async *open() { yield ${batch}; }
			}
		};`;
	writeFileSync(source, definition('{ relations: [{ from:{type:"entity",id:"a"}, to:{type:"entity",id:"b"}, kind:"contains", basis:"nativeReference", confidence:"confirmed" }] }'));
	const missing = invoke("check", "./local-test");
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /stage\.danglingRef/);
	writeFileSync(source, definition('{ entities: [{ id:crypto.randomUUID(), type:"event", kind:"log", label:{raw:"x"}, sequence:0, scope:{stream:"sample",segment:"demo",history:"current"}, evidence:[] }] }'));
	const unstable = invoke("check", "./local-test");
	assert.notEqual(unstable.status, 0);
	assert.match(unstable.stderr, /不稳定/);
	assert.notEqual(invoke("create", "codex").status, 0);
	assert.notEqual(invoke("create", "copilot").status, 0);
	assert.notEqual(invoke("create", "../outside").status, 0);
});

test("开发命令监听源码并刷新同一工作台的目录", { skip: !existsSync(cli), timeout: 30000 }, async t => {
	const { options, source } = fixture(t);
	const child = spawn(process.execPath, [cli, "plugin", "dev", "./local-test", "--port", "0", "--no-open"], {
		...options, stdio: ["ignore", "pipe", "pipe", "ipc"]
	});
	let log = "";
	child.stdout!.on("data", chunk => { log += chunk.toString(); });
	child.stderr!.on("data", chunk => { log += chunk.toString(); });
	try {
		// 实际通过 CLI 的 HTTP 路由核对重新加载后的目录名
		for (let n = 0; n < 100 && !log.includes("已加载"); n++) await delay(100);
		const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(log)?.[0];
		assert.ok(url, log);
		const catalog = async () => {
			const response = await fetch(url + "api/catalog", { headers: { "x-agent-insights": "1" } });
			assert.equal(response.status, 200);
			return response.text();
		};
		assert.match(await catalog(), /local-test/);
		writeFileSync(source, `export default {
			id: "local-test", name: "Reloaded", apiVersion: 2, version: "0.1.0",
			source: {
				async *discover() { yield { id: "second", label: { raw: "Changed source" }, entries: [{ id: "demo" }] }; },
				async *open() { yield { entities: [] }; }
			}
		};`);
		let latest = "";
		for (let n = 0; n < 100 && !latest.includes("Changed source"); n++) {
			await delay(100);
			latest = await catalog();
		}
		assert.match(latest, /Changed source/, log);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, "exit");
			if (child.connected) child.disconnect();
			else child.kill();
			await exit;
		}
	}
});
