import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { TManagement } from "../apps/cli/management.js";
import { market } from "../apps/cli/market.js";
import { activeLanguages, installLanguage, languageLimit, languages, manageLanguage, settings } from "../apps/cli/settings.js";
import { managedServer } from "./managed-server.js";

const addon = { id: "z-addon", locale: "ja", name: "追加翻訳", version: "1.0.0", messages: { "web.operationList": "操作リスト" } };

/**
 * 为每个样本建立空的语言配置目录，避免访问用户已安装的语言包
 * @param t 测试结束后释放目录的上下文
 */
function profile(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "ainsights-lang-"));
	t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
	return home;
}

/**
 * 按实际本地安装协议编码合成词典
 * @param value 未经校验的语言包或配置记录
 */
function encode(value: unknown) {
	return Buffer.from(JSON.stringify(value));
}

test("CLI 的语言选项缺值与非法偏好错误遵循终端语言和已保存的选择", t => {
	const home = profile(t);
	const env = { ...process.env, AGENT_INSIGHTS_HOME: home, LC_ALL: "ko_KR.UTF-8", NODE_NO_WARNINGS: "1" };
	const run = (...args: string[]) => spawnSync(process.execPath, ["dist/cli.mjs", ...args], { env, encoding: "utf8" });
	assert.match(run("--help", "--lang").stderr, /--lang 값이 누락되었습니다/);
	assert.match(run("language", "use", "invalid!").stderr, /설정이 올바르지 않습니다/);
	settings(home, { locale: "ja" });
	assert.match(run("--lang", "--help").stderr, /--lang の値が指定されていません/);
});

test("更新失败原子保留旧包、启停与用户优先级", async t => {
	const home = profile(t);
	installLanguage(home, encode(addon));
	await manageLanguage(home, "priority", "ja:z-addon", 8);
	await manageLanguage(home, "disable", "ja:z-addon");
	const path = join(home, "languages.json");
	const original = readFileSync(path);

	// 完整包必须覆盖目标组件，预览包也不能覆盖宿主配置、受保护文案或降级已安装版本
	for (const fields of [
		{ id: undefined }, { version: undefined }, { version: "0.9.9" }, { priority: 99 }, { enabled: true }, { fromMarket: true },
		{ targets: { app: ">=99" } }, { targets: { app: "*" }, complete: true }, { messages: { "web.manage.trustRisk": "確認" } },
	]) assert.throws(() => installLanguage(home, encode({ ...addon, ...fields })));
	assert.throws(() => installLanguage(home, Buffer.alloc(languageLimit + 1)));
	assert.throws(() => installLanguage(home, Buffer.from([0xff])));
	await assert.rejects(manageLanguage(home, "priority", "ja:z-addon", 0.5));
	assert.deepEqual(readFileSync(path), original);

	// 用户主动更新时保留原配置，启用后再参与译文选择
	installLanguage(home, encode({ ...addon, version: "1.1.0" }));
	assert.deepEqual(activeLanguages(home), []);
	await manageLanguage(home, "enable", "ja:z-addon");
	assert.equal(activeLanguages(home)[0]?.priority, 8);
	assert.equal(activeLanguages(home)[0]?.version, "1.1.0");
});

test("按组件最长标识匹配版本，失配插件不影响应用及同前缀插件", t => {
	const home = profile(t);
	const messages = {
		...addon.messages, "plugin.claude.readFile": "読み取り", "plugin.claude.sub.readFile": "別プラグイン", "plugin.codex.open": "開く",
	};
	installLanguage(home, encode({
		...addon, messages, targets: { app: "*", "plugin.claude": "^1", "plugin.claude.sub": "^1", "plugin.codex": ">=99" },
	}));
	assert.deepEqual(languages(home)[0]?.messages, messages);
	assert.deepEqual(activeLanguages(home)[0]?.messages, { ...addon.messages, "plugin.claude.readFile": "読み取り" });
});

test("市场包必须自行声明身份，自动更新不恢复已卸载或替换本地来源", async t => {
	const home = profile(t);
	const item = { id: addon.id, locale: "ja", name: addon.name, kind: "language" as const, version: addon.version, description: addon.name };
	assert.throws(() => installLanguage(home, encode({ ...addon, id: undefined }), item));
	assert.throws(() => installLanguage(home, encode({ ...addon, version: undefined }), item));
	installLanguage(home, encode(addon), item);
	await manageLanguage(home, "disable", "ja:z-addon");
	await manageLanguage(home, "priority", "ja:z-addon", -1);
	const upgrade = { ...addon, version: "1.1.0" };
	const next = { ...item, version: upgrade.version };
	installLanguage(home, encode(upgrade), next, true);
	assert.deepEqual(languages(home)[0], { ...upgrade, enabled: false, priority: -1, fromMarket: true });
	await manageLanguage(home, "remove", "ja:z-addon");
	installLanguage(home, encode(upgrade), next, true);
	assert.deepEqual(languages(home), []);

	// 不同地区可以沿用同一发布者标识，自动更新不能覆盖本地补译
	installLanguage(home, encode(addon));
	installLanguage(home, encode({ ...addon, locale: "ja-JP" }));
	installLanguage(home, encode(upgrade), next, true);
	await manageLanguage(home, "remove", "ja-jp:z-addon");
	assert.equal(languages(home).length, 1);
	assert.equal(languages(home)[0]?.version, addon.version);
	assert.equal(languages(home)[0]?.locale, "ja");
});

test("市场按规范地区和标识去重", async t => {
	const home = profile(t);
	const path = join(home, "market.json");
	const original = process.env.AGENT_INSIGHTS_MARKET;
	process.env.AGENT_INSIGHTS_MARKET = path;
	t.after(() => {
		if (original === undefined) delete process.env.AGENT_INSIGHTS_MARKET;
		else process.env.AGENT_INSIGHTS_MARKET = original;
	});
	const item = { ...addon, kind: "language", description: addon.name, url: "sample.json", sha256: "a".repeat(64) };
	writeFileSync(path, encode([item, { ...item, locale: "ja-jp" }]));
	assert.deepEqual((await market()).filter(row => row.kind === "language").map(row => row.locale), ["ja", "ja-JP"]);
	writeFileSync(path, encode([item, { ...item, locale: "JA" }]));
	await assert.rejects(market());
});

test("缺少语言包身份或安装策略时不恢复授权，也不覆盖安装清单", t => {
	const home = profile(t);
	const path = join(home, "languages.json");
	const record = { ...addon, enabled: false, priority: 3, fromMarket: true };

	// 每次仅移除一个必需字段，防止按地区猜测发布者或自动启用已停用的词典
	for (const key of ["id", "version", "enabled", "priority", "fromMarket"]) {
		const original = encode([{ ...record, [key]: undefined }]);
		writeFileSync(path, original);
		assert.throws(() => languages(home), /languages\.json/);
		assert.throws(() => installLanguage(home, encode(addon)), /languages\.json/);
		assert.deepEqual(readFileSync(path), original);
	}
});

test("正式 CLI 离线导入后与管理接口共享优先级、冲突来源及启停", async t => {
	const { root, url, home, cli } = await managedServer(t);
	const headers = { "x-agent-insights": "1", origin: new URL(url).origin };
	const path = join(root, "addon.json");
	writeFileSync(path, encode(addon));
	cli("language", "install", "ja");
	cli("language", "use", "ja");
	cli("language", "install", path);
	assert.match(cli("--help"), /個人用サーバー/);

	/** 直接从运行中的工作台查看跨进程变更 */
	async function status(): Promise<TManagement> {
		const response = await fetch(url + "api/management", { headers });
		assert.equal(response.status, 200);
		return response.json();
	}

	// 同优先级下以稳定 ID 决定胜者，与安装先后无关
	assert.deepEqual((await status()).conflicts, [{ locale: "ja", key: "web.operationList", winner: "lang-ja", overridden: ["z-addon"] }]);
	cli("language", "priority", "ja:z-addon", "10");
	const response = await fetch(url + "api/language-upload", {
		method: "POST", headers: { ...headers, "content-type": "application/octet-stream" },
		body: new Uint8Array(encode({ ...addon, version: "1.2.0" })),
	});
	assert.equal(response.status, 200);
	assert.deepEqual((await status()).conflicts, [{ locale: "ja", key: "web.operationList", winner: "z-addon", overridden: ["lang-ja"] }]);
	cli("language", "disable", "ja:z-addon");
	assert.deepEqual((await status()).conflicts, []);
	cli("language", "enable", "ja:z-addon");
	assert.equal((await status()).conflicts[0]?.winner, "z-addon");
	cli("language", "remove", "ja:z-addon");
	assert.equal(settings(home).locale, "ja");
	assert.equal((await status()).packs[0]?.id, "lang-ja");
});

test("正式启动器在工作台已运行时按已安装的市场日语包、显式地区和启停状态回退", { timeout: 35_000 }, async t => {
	const root = profile(t);
	const home = join(root, "home");
	const launcher = resolve("dist/launcher.mjs");
	const env = {
		...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: resolve("market.json"),
		AGENT_INSIGHTS_RELEASES: join(root, "releases"), CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
		COPILOT_HOME: join(root, "copilot"), VSCODE_USER_HOME: join(root, "vscode"), UED_HOME: join(root, "ued"),
		LC_ALL: "en", NODE_NO_WARNINGS: "1",
	};
	const options = { env, cwd: root, timeout: 10_000, windowsHide: true, encoding: "utf8" as const };
	const args = ["--port", "0", "--no-open"];
	settings(home, { check: false });
	execFileSync(process.execPath, [launcher, "language", "install", "ja:lang-ja"], options);
	execFileSync(process.execPath, [launcher, "language", "use", "ja"], options);
	const pack = JSON.parse(readFileSync("market/ja.json", "utf8"));
	const japanese = pack.messages["cli.update.running"];
	assert.match(japanese, /ワークベンチ/);

	/**
	 * 对同一实例发起第二次启动，报错须在启动器创建下游 CLI 之前生成
	 * @param overrides 第二次启动使用的显式语言选项
	 */
	function conflict(...overrides: string[]) {
		const result = spawnSync(process.execPath, [launcher, ...overrides, ...args], options);
		assert.equal(result.status, 1, result.error?.message);
		return result.stderr.trim();
	}

	// 第一个真实进程就绪后保留实例锁，一次性管理命令可以修改同一目录的语言配置
	const child = fork(launcher, args, { env, cwd: root, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
	try {
		const file = join(home, "launcher.json");
		for (let step = 0; step < 200 && !existsSync(file) && child.exitCode === null; step++) await delay(50);
		assert.ok(existsSync(file), "启动器未完成工作台就绪握手");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, child.pid);
		assert.equal(conflict(), japanese);
		assert.equal(conflict("--lang", "ja-JP"), japanese);
		assert.equal(conflict("--lang", "zh-CN"), "此配置目录已有工作台正在运行");
		execFileSync(process.execPath, [launcher, "language", "disable", "ja:lang-ja"], options);

		// 日语不依赖预览包，卸载时也应保留显式选择，其他地区仍按需回退
		assert.equal(conflict(), "この設定ディレクトリではすでにワークベンチが実行中です");
		execFileSync(process.execPath, [launcher, "language", "remove", "ja:lang-ja"], options);
		assert.equal(settings(home).locale, "ja");
		assert.equal(conflict(), japanese);
		assert.equal(conflict("--lang", "fr-CA"), "A workbench is already running for this configuration directory");
	} finally {
		if (child.connected) {
			const stopped = once(child, "exit", { signal: AbortSignal.timeout(8_000) });
			child.disconnect();
			assert.equal((await stopped)[0], 0);
		}
	}
});
