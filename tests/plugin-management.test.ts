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
	 * @param apiVersion 安装包声明的协议，用于模拟旧制品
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

test("上传和列举不执行插件，同版本内容变化也必须重新授权，确认前保留旧版", async t => {
	const { root, home, pack, cli } = fixture(t);
	const first = pack("1.0.0", "first");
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

	// 新上传的内容即使未变更版本号，也不能继承当前摘要对应的授权
	await managePlugin(home, { action: "install", target: "", archive: pack("1.0.0", "second") });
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

test("旧版安装清单迁移时保留用户数据根，不能根据同名标识推测 npm 来源", async t => {
	const { root, home, pack } = fixture(t);
	await managePlugin(home, { action: "install", target: "", archive: pack("1.0.0", "old") });
	const file = join(home, "plugins.json");
	const backup = join(home, "plugins.json.bak");
	const item = records(home).find(row => row.id === "reader")!;

	// 保留旧格式的缩进和换行，确认仅列举时不写文件，首次提交前按字节备份
	const data = join(root, "existing-data");
	const legacy = [{ id: item.id, enabled: true, digest: item.digest, module: item.module, root: data }];
	const original = JSON.stringify(legacy, null, 4) + "\r\n";
	writeFileSync(file, original);
	assert.equal(installed(home).some(row => row.id === "reader"), false);
	assert.equal(plugins(home).find(row => row.id === "reader")?.incompatible, true);
	assert.equal(records(home).find(row => row.id === "reader")?.root, data);
	assert.equal(existsSync(backup), false);
	await managePlugin(home, { action: "disable", target: "reader" });
	assert.equal(readFileSync(backup, "utf8"), original);
	const migrated = records(home).find(row => row.id === "reader")!;
	assert.equal(migrated.source, "local");
	assert.equal(migrated.root, data);
	assert.equal(migrated.enabled, false);
	await assert.rejects(managePlugin(home, { action: "update", target: "reader" }));

	// 卸载后恢复备份清单只找回原始安装记录和数据根，不允许旧协议代码重新执行
	await managePlugin(home, { action: "remove", target: "reader" });
	assert.equal(records(home).some(row => row.id === "reader"), false);
	assert.equal(digest(readFileSync(item.module)), item.digest);
	writeFileSync(file, readFileSync(backup));
	assert.equal(installed(home).some(row => row.id === "reader"), false);
	assert.equal(plugins(home).find(row => row.id === "reader")?.incompatible, true);
	assert.equal(records(home).find(row => row.id === "reader")?.root, data);

	// 旧版再次修改配置后，下一次迁移另存备份，不覆盖第一次的恢复点
	const changed = Buffer.from(JSON.stringify([{ ...legacy[0], enabled: false }]));
	writeFileSync(file, changed);
	await managePlugin(home, { action: "remove", target: "reader" });
	assert.equal(readFileSync(backup, "utf8"), original);
	assert.deepEqual(readFileSync(join(home, "plugins.json." + digest(changed) + ".bak")), changed);
	assert.equal(existsSync(item.module), true);

	// 清单损坏时拒绝写入，避免按首次启动覆盖已移除的预装项
	writeFileSync(file, "[{}]");
	await assert.rejects(managePlugin(home, { action: "remove", target: "codex" }));
	assert.equal(readFileSync(file, "utf8"), "[{}]");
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

test("M7 市场与安装入口共同核对 API 2，旧归档和缺失声明不能进入执行流程", async t => {
	const { home, root, catalog, pack, cli } = fixture(t);
	const legacy = pack("1.0.0", "obsolete", "reader", "@demo/reader", 1);
	const item = { id: "reader", version: "1.0.0", package: "@demo/reader", name: "Reader",
		kind: "plugin", description: "Demo", url: "obsolete.tgz", sha256: digest(legacy) };

	// 未接入新协议的自定义目录必须报告升级提示，不能按默认版本解释
	for (const apiVersion of [undefined, 1, "2", 3]) {
		writeFileSync(catalog, JSON.stringify([{ ...item, apiVersion }]));
		await assert.rejects(market(), /plugin\.apiVersion/);
		assert.match(cli("search", "reader").stderr, /Upgrade to plugin API 2/);
	}

	// 市场声明正确与归档摘要匹配也不足以替代包本身的协议声明
	writeFileSync(catalog, JSON.stringify([{ ...item, apiVersion: 2 }]));
	await assert.rejects(managePlugin(home, { action: "install", target: "market:reader" }), /plugin\.apiVersion/);
	await assert.rejects(managePlugin(home, { action: "install", target: "", archive: legacy }), /plugin\.apiVersion/);
	assert.equal(existsSync(join(root, "obsolete")), false);
	assert.equal(existsSync(join(home, "plugins.json")), false);
});

test("M7 预装附加根的显式覆盖及撤销跨进程保留，恢复不会撤销用户的限制", t => {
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
