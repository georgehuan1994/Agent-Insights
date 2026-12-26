import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkLanguage, installedCatalog } from "../apps/cli/language-catalog.ts";
import { digest } from "../apps/cli/plugin-package.ts";
import { commit, modulePath, records, type IRecordEntry } from "../apps/cli/plugin-registry.ts";
import { activeLanguages, installLanguage, languageProjection, languages } from "../apps/cli/settings.ts";
import { packConflicts, pluginMessage, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";

const id = "sample.reader";
const definitions = {
	result: { defaultMessage: "{file} returned {count} lines", context: "Result", args: { file: "raw", count: "integer" }, pluralBy: "count" },
	label: { defaultMessage: "File", context: "Name", args: {} },
} as const;
const pack = {
	id: "demo-ja", version: "1.0.0", locale: "ja", name: "日本語", complete: true,
	targets: { "plugin.sample.reader": "^3" },
	messages: { "plugin.sample.reader.result.other": "{file} の {count} 行", "plugin.sample.reader.label": "ファイル" },
};

test("已授权目录核验完整补译和冲突，停用或移除后不污染内置词典", t => {
	const home = mkdtempSync(join(tmpdir(), "ainsights-catalog-"));
	t.after(() => {
		setLanguagePacks([]);
		setLocale("zh-CN");
		rmSync(home, { recursive: true, force: true, maxRetries: 3 });
	});

	// 模块刻意不可执行，检查与读取只允许依赖已授权记录中的静态声明
	const code = Buffer.from("throw Error('unexpected plugin load')");
	const hash = digest(code);
	const record: IRecordEntry = {
		id, version: "3.0.1", apiVersion: 2, source: "local", enabled: true, name: "sample",
		module: modulePath(home, id, hash), digest: hash, messages: definitions,
	};
	commit(home, undefined, record, code);
	assert.equal(checkLanguage(pack, installedCatalog(records(home))).valid, true);
	assert.equal(checkLanguage(pack).valid, false);
	installLanguage(home, Buffer.from(JSON.stringify(pack)));
	assert.throws(() => installLanguage(home, Buffer.from(JSON.stringify({
		...pack, version: "1.0.1", messages: { "plugin.sample.reader.label": "名前" },
	}))));
	assert.equal(languages(home)[0]?.version, "1.0.0");

	// 高优先级包的错误占位符和失效键不能遮住有效译文，也不能出现在胜出来源中
	installLanguage(home, Buffer.from(JSON.stringify({
		...pack, id: "addon", complete: false, messages: {
			"plugin.sample.reader.result.other": "行", "plugin.sample.reader.label": "名前", "plugin.sample.reader.retired": "旧",
		},
	})));
	const rows = languageProjection(home, languages(home));
	assert.deepEqual(rows[0]?.rejected, ["plugin.sample.reader.result.other", "plugin.sample.reader.retired"]);
	const active = activeLanguages(home);
	assert.deepEqual(packConflicts(active), [{ locale: "ja", key: "plugin.sample.reader.label", winner: "addon", overridden: ["demo-ja"] }]);
	setLocale("ja");
	setLanguagePacks(active);
	assert.equal(pluginMessage(id, { key: "result", args: { file: "a", count: 3 } }, definitions), "a の 3 行");
	assert.equal(pluginMessage(id, { key: "label" }, definitions), "名前");

	const disabled = { ...record, enabled: false };
	commit(home, record, disabled);
	assert.deepEqual(activeLanguages(home), []);
	commit(home, disabled, undefined);
	assert.deepEqual(activeLanguages(home), []);
	assert.equal(checkLanguage(pack, installedCatalog(records(home))).valid, false);
});

test("正式 CLI 只在信任或确认时登记独立插件的当前版本词典", t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-plugin-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const home = join(root, "home");
	const folder = join(root, "sample");
	const marker = join(root, "load.log");
	mkdirSync(folder);
	writeFileSync(join(root, "ja.json"), JSON.stringify(pack));
	writeFileSync(join(root, "market.json"), "[]");

	/**
	 * 通过本地源目录安装一份声明版本可变的插件，并记录模块何时被执行
	 * @param version 静态包、运行清单与待确认版本共同使用的版本号
	 */
	function install(version: string) {
		writeFileSync(join(folder, "package.json"), JSON.stringify({
			name: "sample", type: "module", version, agentInsights: { id, entry: "index.mjs", apiVersion: 2 },
		}));
		const messages = version === "3.0.1" ? definitions : { title: definitions.label };
		const declaration = { id, name: "Sample", apiVersion: 2, version, messages };
		writeFileSync(join(folder, "index.mjs"), `
			import { appendFileSync } from "node:fs";
			import { definePlugin } from "@agent-insights/sdk";
			appendFileSync(` + JSON.stringify(marker) + `, "x");
			export default definePlugin({ ...` + JSON.stringify(declaration) + `, async *analyze() {} });
		`);
		cli(0, "plugin", "install", "./sample");
	}

	/**
	 * 调用发行版 CLI，每次从磁盘重建当前实例的可用目录
	 * @param status 预期退出码
	 * @param args 命令及选项
	 */
	function cli(status: number, ...args: string[]) {
		const result = spawnSync(process.execPath, [resolve("dist/cli.mjs"), ...args], {
			cwd: root, encoding: "utf8", windowsHide: true, timeout: 20_000,
			env: { ...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: join(root, "market.json") },
		});
		assert.ifError(result.error);
		assert.equal(result.status, status, result.stderr);
	}

	install("3.0.1");
	cli(1, "language", "install", "ja.json");
	assert.equal(existsSync(marker), false);
	cli(0, "plugin", "enable", id, "--trust");
	cli(0, "language", "check", "ja.json", "--installed");
	cli(0, "language", "install", "ja.json");
	assert.deepEqual(activeLanguages(home)[0]?.messages, pack.messages);
	install("4.0.0");
	assert.deepEqual(activeLanguages(home)[0]?.messages, pack.messages);
	assert.equal(readFileSync(marker, "utf8"), "x");

	// 用户确认后切换整个组件，旧版词典仍在安装清单中，但版本不兼容时不交给工作台
	cli(0, "plugin", "confirm", id, "--trust");
	assert.deepEqual(records(home).find(item => item.id === id)?.messages, { title: definitions.label });
	assert.deepEqual(activeLanguages(home), []);
	assert.equal(languages(home).length, 1);
	assert.equal(readFileSync(marker, "utf8"), "xx");
});
