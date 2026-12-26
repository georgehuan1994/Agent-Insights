import codexPackage from "../plugins/codex/package.json" with { type: "json" };
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { inc } from "semver";
import { Header, create } from "tar";
import { checkPlugins, installed, managePlugin, plugins } from "../apps/cli/extensions.js";
import { digest, unpack } from "../apps/cli/plugin-package.js";
import { market, type IMarketItem } from "../apps/cli/market.js";
import { installation, records } from "../apps/cli/plugin-registry.js";

/**
 * 为每个安装流程使用独立的插件目录、用户清单及离线市场
 * @param t 当前测试，负责恢复环境变量和临时目录
 */
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-plugin-"));
	const home = join(root, "home");
	const catalog = join(root, "market.json");
	const original = process.env.AGENT_INSIGHTS_MARKET;
	process.env.AGENT_INSIGHTS_MARKET = catalog;
	writeFileSync(catalog, "[]");
	t.after(() => {
		if (original === undefined) delete process.env.AGENT_INSIGHTS_MARKET;
		else process.env.AGENT_INSIGHTS_MARKET = original;
		rmSync(root, { recursive: true, force: true, maxRetries: 4 });
	});

	/**
	 * 使用 npm pack 的 package 前缀模拟离线制品，顶层代码与生命周期分别设置独立标记
	 * @param version 静态与运行时声明的相同版本
	 * @param marker 加载当前版本时写入的标记文件
	 * @param id 插件标识，用于验证保留标识不能被上传包占用
	 * @param name 完整发布包名称
	 * @param apiVersion 安装包声明的协议，用于验证不匹配的制品会被拒绝
	 */
	function pack(version: string, marker: string, id = "reader", name = "@demo/reader", apiVersion = 2) {
		const from = join(root, "package");
		mkdirSync(from, { recursive: true });
		writeFileSync(join(from, "package.json"), JSON.stringify({
			name, version, type: "module", agentInsights: { id, entry: "entry.js", apiVersion },
			scripts: { install: "node should-not-run.js" }
		}));
		writeFileSync(join(from, "should-not-run.js"), 'import {writeFileSync} from "node:fs"; writeFileSync(' + JSON.stringify(join(root, "install-ran")) + ',"ran");');
		writeFileSync(join(from, "entry.js"), 'import {writeFileSync} from "node:fs"; writeFileSync(' + JSON.stringify(join(root, marker)) +
			',"loaded"); export default {id:"' + id + '", name:"Reader", version:"' + version + '", apiVersion:' + apiVersion + ', async *analyze() {yield {}}};');
		const file = join(root, marker + ".tgz");
		create({ file, cwd: root, gzip: true, portable: true, sync: true }, ["package"]);
		return readFileSync(file);
	}

	/**
	 * 在新进程中操作同一份配置，验证 CLI 与网页看到的状态一致
	 * @param args 插件操作与参数
	 */
	function cli(...args: string[]) {
		return spawnSync(process.execPath, [resolve("dist/cli.mjs"), "plugin", ...args], {
			cwd: root, env: { ...process.env, AGENT_INSIGHTS_HOME: home, LC_ALL: "en" }, windowsHide: true, encoding: "utf8", timeout: 30_000
		});
	}
	return { root, home, catalog, pack, cli };
}

test("上传和列举不执行插件，同版本内容变化也必须重新授权，确认前保留当前版本", async t => {
	const { root, home, pack, cli } = fixture(t);
	const first = pack("0.0.0", "first");
	await managePlugin(home, { action: "install", target: "", archive: first });
	const current = plugins(home).find(item => item.id === "reader")!;
	assert.equal(current.enabled, false);
	assert.equal(current.root, join(home, "data", "reader"));
	assert.equal(existsSync(join(root, "first")), false);
	assert.equal(existsSync(join(root, "install-ran")), false);

	// 网页必须提交用户看到的摘要，CLI 则在独立进程中明确确认
	await assert.rejects(managePlugin(home, { action: "enable", target: "reader", trust: true, digest: "old" }));
	assert.equal(existsSync(join(root, "first")), false);
	const started = cli("enable", "reader", "--trust", "--digest", current.digest);
	assert.equal(started.status, 0, started.stderr);
	assert.equal(existsSync(join(root, "first")), true);
	await assert.rejects(managePlugin(home, { action: "install", target: "", archive: first }));

	// 即使使用 0.0.0 也不能更换包名，同版本的不同内容仍要重新授权
	await assert.rejects(managePlugin(home, { action: "install", target: "", archive: pack("0.0.0", "other", "reader", "another") }));
	await managePlugin(home, { action: "install", target: "", archive: pack("0.0.0", "second") });
	const next = plugins(home).find(item => item.id === "reader")!;
	assert.notEqual(next.pending?.digest, current.digest);
	assert.equal(next.digest, current.digest);
	assert.equal(installed(home).find(entry => entry.id === "reader")?.module.endsWith(current.digest + ".mjs"), true);
	assert.notEqual(cli("confirm", "reader", "--trust", "--digest", current.digest).status, 0);
	assert.equal(existsSync(join(root, "second")), false);
	const result = cli("confirm", "reader", "--trust", "--digest", next.pending!.digest);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(root, "second")), true);
	assert.equal(plugins(home).find(item => item.id === "reader")?.digest, next.pending!.digest);

	// CLI 导入新版后可从另一端取消，当前版本不变
	pack("2.0.0", "third");
	assert.equal(cli("update", "reader", "third.tgz").status, 0);
	assert.equal(plugins(home).find(item => item.id === "reader")?.pending?.version, "2.0.0");
	await managePlugin(home, { action: "cancel", target: "reader" });
	assert.equal(existsSync(join(root, "third")), false);
	assert.equal(plugins(home).find(item => item.id === "reader")?.pending, undefined);
});

test("预装插件的卸载与禁用跨进程生效，恢复时保留双来源和原标识", async t => {
	const { cli, home, pack } = fixture(t);
	await assert.rejects(managePlugin(home, { action: "install", target: "", archive: pack("1.1.0", "fake", "claude", "@agent-insights/plugin-claude-code") }));
	assert.equal(cli("remove", "claude").status, 0);
	assert.equal(cli("disable", "copilot").status, 0);
	assert.equal(plugins(home).some(item => item.id === "claude"), false);
	assert.match(cli("list").stdout, /copilot Disabled/);
	await managePlugin(home, { action: "restore", target: "claude" });
	assert.match(cli("list").stdout, /claude Enabled @agent-insights\/plugin-claude-code/);
	assert.equal(cli("enable", "copilot").status, 0);
	assert.match(cli("list").stdout, /copilot Enabled/);
	const config = installation(home, records(home).find(item => item.id === "copilot")!);
	assert.equal(config.apiVersion, 2);
	assert.ok(config.roots?.vscode);
	assert.notEqual(config.root, config.roots.vscode);
});

test("安装清单损坏、身份缺失或协议不匹配时拒绝执行与改写", async t => {
	const { root, home, pack, cli } = fixture(t);
	await managePlugin(home, { action: "install", target: "", archive: pack("1.0.0", "loaded") });
	const file = join(home, "plugins.json");
	const item = records(home).find(row => row.id === "reader")!;

	// 使用摘要正确的真实模块，确保拒绝执行来自清单校验而非文件损坏
	const current = { ...item, enabled: true };
	const invalid = [
		{ ...current, source: undefined }, { ...current, version: undefined }, { ...current, name: undefined },
		{ ...current, apiVersion: undefined }, { ...current, apiVersion: 1 },
		{ ...current, pending: { ...item, name: "another" } },
	];
	for (const original of ["[", "[{}]", ...invalid.map(row => JSON.stringify([row]))]) {
		writeFileSync(file, original);
		assert.throws(() => installed(home), /plugins\.json/);
		await assert.rejects(managePlugin(home, { action: "remove", target: "reader" }), /plugins\.json/);
		assert.equal(readFileSync(file, "utf8"), original);
	}

	// 即使显式信任，错误的候选也不能绕过校验或覆盖用户配置
	const before = JSON.stringify([{ ...current, pending: { ...item, apiVersion: 1 } }]);
	writeFileSync(file, before);
	const result = cli("confirm", "reader", "--trust", "--digest", item.digest);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /plugins\.json.*reinstall/);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.equal(existsSync(join(root, "loaded")), false);
	assert.equal(digest(readFileSync(item.module)), item.digest);
});

test("手动 npm 安装固定实际版本并忽略生命周期脚本，更新仅提示候选", { timeout: 40_000 }, async t => {
	const { home, root, pack } = fixture(t);
	const bytes = pack("1.0.0", "npm-code", "reader", "sample-reader");
	let origin = "";
	const server = createServer((req, res) => {
		if (req.url === "/sample.tgz") {
			res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(bytes);
			return;
		}
		// 从回环服务模拟指定版本安装和最新版本查询，测试无需公网
		const name = "sample-reader";
		const dist = { tarball: origin + "/sample.tgz" };
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
			name, "dist-tags": { latest: "1.2.0" }, versions: {
				"1.0.0": { name, version: "1.0.0", dist, hasInstallScript: true },
				"1.2.0": { name, version: "1.2.0", dist }
			}
		}));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	origin = "http://127.0.0.1:" + address.port;
	const original = process.env.npm_config_registry;
	const cache = process.env.npm_config_cache;
	process.env.npm_config_registry = origin + "/";
	process.env.npm_config_cache = join(root, "cache");
	t.after(() => {
		server.close();
		if (original === undefined) delete process.env.npm_config_registry;
		else process.env.npm_config_registry = original;
		if (cache === undefined) delete process.env.npm_config_cache;
		else process.env.npm_config_cache = cache;
	});
	await managePlugin(home, { action: "install", target: "sample-reader@1.0.0" });
	const current = (await checkPlugins(home, true)).find(item => item.id === "reader");
	assert.equal(current?.source, "npm");
	assert.equal(current.version, "1.0.0");
	assert.equal(current.update, "1.2.0");
	assert.equal(current.enabled, false);
	assert.equal(existsSync(join(root, "install-ran")), false);
	assert.equal(existsSync(join(root, "npm-code")), false);
});

test("市场收录的第三方包不自动替换，官方条目校验完整性和身份", async t => {
	const { home, root, catalog, pack } = fixture(t);
	const entry: IMarketItem = {
		id: "reader", name: "Reader", version: "1.0.0", kind: "plugin", apiVersion: 2, description: "Demo",
		url: "first.tgz", package: "@demo/reader", sha256: digest(pack("1.0.0", "first"))
	};
	writeFileSync(catalog, JSON.stringify([entry]));
	await managePlugin(home, { action: "install", target: "market:reader" });

	// 只有高于预装版本的官方插件才会下载并校验归档，第三方样本独立维护版本
	const candidate = inc(codexPackage.version, "patch")!;
	const release: IMarketItem = {
		...entry, id: "codex", name: "Codex", kind: "official", package: "@agent-insights/plugin-codex",
		version: candidate, url: "codex.tgz", sha256: digest(pack(candidate, "codex", "codex", "@agent-insights/plugin-codex"))
	};
	entry.version = "1.1.0";
	entry.url = "next.tgz";
	entry.sha256 = digest(pack("1.1.0", "next"));
	writeFileSync(catalog, JSON.stringify([entry, { ...release, sha256: "0".repeat(64) }]));
	await assert.rejects(checkPlugins(home, true));
	assert.equal(plugins(home).find(item => item.id === "codex")?.version, codexPackage.version);

	// 官方自动更新仍保留禁用选择，第三方只提示可更新
	await managePlugin(home, { action: "disable", target: "codex" });
	writeFileSync(catalog, JSON.stringify([entry, release]));
	const list = await checkPlugins(home, true);
	assert.equal(list.find(item => item.id === "codex")?.version, candidate);
	assert.equal(list.find(item => item.id === "codex")?.enabled, false);
	assert.equal(list.find(item => item.id === "reader")?.update, "1.1.0");
	assert.equal(list.find(item => item.id === "reader")?.version, "1.0.0");
	assert.equal(existsSync(join(root, "next")), false);
	assert.equal(existsSync(join(root, "codex")), false);
	writeFileSync(catalog, JSON.stringify([{ ...entry, kind: "official" }]));
	await assert.rejects(market());
});

test("市场与安装入口共同核对协议，拒绝不匹配的归档和缺失的声明", async t => {
	const { home, root, catalog, pack, cli } = fixture(t);
	const incompatible = pack("1.0.0", "obsolete", "reader", "@demo/reader", 1);
	const item = { id: "reader", version: "1.0.0", package: "@demo/reader", name: "Reader",
		kind: "plugin", description: "Demo", url: "obsolete.tgz", sha256: digest(incompatible) };

	// 自定义目录必须声明受支持的协议，不能按默认值解释
	for (const apiVersion of [undefined, 1, "2", 3]) {
		writeFileSync(catalog, JSON.stringify([{ ...item, apiVersion }]));
		await assert.rejects(market(), /plugin\.apiVersion/);
		assert.match(cli("search", "reader").stderr, /Unsupported plugin API/);
	}

	// 市场声明正确与归档摘要匹配也不足以替代包本身的协议声明
	writeFileSync(catalog, JSON.stringify([{ ...item, apiVersion: 2 }]));
	await assert.rejects(managePlugin(home, { action: "install", target: "market:reader" }), /plugin\.apiVersion/);
	await assert.rejects(managePlugin(home, { action: "install", target: "", archive: incompatible }), /plugin\.apiVersion/);
	assert.equal(existsSync(join(root, "obsolete")), false);
	assert.equal(existsSync(join(home, "plugins.json")), false);
});

test("预装附加根的显式覆盖及撤销跨进程保留，恢复不会撤销用户的限制", t => {
	const { root, home, cli } = fixture(t);
	const config = () => records(home).find(item => item.id === "copilot")!;
	const binding = join(root, "custom");
	mkdirSync(binding);
	assert.equal(cli("enable", "copilot", "--bind", "vscode=" + binding).status, 0);
	assert.deepEqual(config().roots, { vscode: binding });
	assert.equal(cli("disable", "copilot").status, 0);
	assert.equal(cli("enable", "copilot").status, 0);
	assert.deepEqual(config().roots, { vscode: binding });
	assert.equal(cli("enable", "copilot", "--clear-bindings").status, 0);
	assert.equal(cli("restore", "copilot").status, 0);
	const item = config();
	assert.deepEqual(item.roots, {});
	const live = installation(home, item, item.root, item.roots);
	assert.equal(live.roots, undefined);
	assert.equal(live.fallbackRoot, undefined);
});

test("归档拒绝越界、链接、设备名和过大的压缩内容，网页不接受服务器目录", async t => {
	const { home, root } = fixture(t);

	// 保留正常清单文件，确保拒绝来自非法条目本身
	mkdirSync(join(root, "package"));
	writeFileSync(join(root, "package", "package.json"), "{}");
	for (const path of ["package/../escaped", "package/..\\escaped", "package/C:/escaped", "package/CON", "package/link"]) {
		const header = new Header({ path, size: 0, type: path.endsWith("link") ? "SymbolicLink" : "File" });
		header.encode();
		assert.throws(() => unpack(gzipSync(header.block!), root));
	}
	assert.equal(existsSync(join(root, "escaped")), false);
	assert.throws(() => unpack(Buffer.alloc(16 * 1024 * 1024 + 1), root));
	await assert.rejects(managePlugin(home, { action: "install", target: root }));
});
