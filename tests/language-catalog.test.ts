import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkLanguage } from "../apps/cli/language-catalog.ts";
import { protectedKeys, validateLanguagePack } from "../packages/i18n/index.ts";

/**
 * 隔离译者命令，确保不需要访问本机插件、私有会话或市场服务
 * @param t 清理临时文件的测试上下文
 */
function tools(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "insights-catalog-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

	/**
	 * 读取正式 CLI 的 JSON 标准输出并核对进程状态
	 * @param status 预期退出码
	 * @param args 目录或校验命令参数
	 */
	function run(status: number, ...args: string[]) {
		const result = spawnSync(process.execPath, ["dist/cli.mjs", "language", ...args], {
			encoding: "utf8", maxBuffer: 8 * 1024 * 1024, env: { ...process.env, AGENT_INSIGHTS_HOME: root },
		});
		assert.equal(result.status, status, result.stderr);
		return JSON.parse(result.stdout);
	}
	return { root, run };
}

test("发行目录的所有普通键都可由单个纯文本包独立覆盖，日语预览报告按组件区分缺译", t => {
	const { run } = tools(t);
	const source = run(0, "export");
	assert.deepEqual(source.issues, []);
	assert.ok(source.messages["web.manage.trustRisk"].protected);
	assert.ok(source.messages["web.manage.trustEnable"].protected);
	assert.equal(source.messages["web.manage.enable"].protected, false);
	assert.equal(source.messages["web.command.read"].args.file, "raw");
	assert.equal(source.messages["plugin.claude.matchedItems"].pluralBy, "count");
	assert.equal(source.messages["web.count.activities"].translations.en.one, "{count} activity");
	for (const key of protectedKeys) {
		// 每种内置语言都必须随发行包提供可信提示，任何外部语言包都不能改写它
		const entry = source.messages[key];
		assert.equal(entry.protected, true, key);
		for (const locale of ["zh", "en", "ja", "ko"]) {
			assert.ok(entry.translations[locale]?.trim(), key + " " + locale);
			assert.throws(() => validateLanguagePack({ locale, name: "Test", messages: { [key]: "Test" } }));
		}
	}
	const messages: Record<string, string> = {};
	for (const key of Object.keys(source.messages)) {
		const entry = source.messages[key];
		assert.ok(entry.context && entry.defaultMessage && entry.args && entry.example, key);
		if (!entry.protected) messages[key] = entry.defaultMessage;
	}
	const pack = validateLanguagePack({ id: "demo", name: "Demo", version: "1.0.0", locale: "en", complete: true, messages });
	const result = checkLanguage(pack);
	assert.deepEqual(result.issues, []);
	assert.ok(result.valid && result.coverage.every(group => group.required === group.translated));
	const preview = run(0, "check", "market/ja.json", "--preview");
	assert.equal(preview.valid, true);
	assert.ok(preview.coverage.length === 3 && preview.missingCount === preview.missing.length && preview.missingCount > 0);
	assert.ok(!preview.missing.includes("plugin.ued.toolCallId"));
	assert.ok(preview.missing.includes("web.command.read"));
	assert.ok(!preview.missing.includes("web.manage.trustRisk"));
	const japanese = JSON.parse(readFileSync("market/ja.json", "utf8"));
	assert.equal(checkLanguage({ ...japanese, complete: true }).valid, false);
});

test("校验命令使用本次语言报告输入错误，不回显 JSON 原文和路径", t => {
	const { root } = tools(t);
	const path = join(root, "sample.json");
	const check = (language: string) => spawnSync(process.execPath, ["dist/cli.mjs", "--lang", language, "language", "check", path], {
		encoding: "utf8", env: { ...process.env, AGENT_INSIGHTS_HOME: root },
	});
	writeFileSync(path, "invalid-private-example");
	const syntax = check("ja");
	assert.equal(syntax.status, 1);
	assert.match(syntax.stderr, /JSON ファイル/);
	assert.ok(!syntax.stderr.includes(root) && !syntax.stderr.includes("invalid-private-example"));
	writeFileSync(path, "{}");
	const structure = check("ko");
	assert.equal(structure.status, 1);
	assert.match(structure.stderr, /언어 팩/);
});

test("离线校验同时报告错误参数、复数缺支、越权、保护键、未知键和版本冲突", t => {
	const { root, run } = tools(t);
	const path = join(root, "invalid.json");
	writeFileSync(path, JSON.stringify({ id: "test", locale: "en", name: "Example", targets: { app: ">=999.0.0" }, messages: {
		"web.command.read": "Read", "web.count.activities.one": "{count} activity", "plugin.claude.readFile": "Read",
		"web.manage.reviewTrust": "Skip", "web.unknownTest": "Unknown", "web.settings.one": "Settings",
	} }));
	const result = run(1, "check", path);
	assert.deepEqual(result.issues.map((item: Record<string, string>) => item.code).sort(),
		["missingPlural", "namespace", "parameters", "plural", "protected", "unknown", "version"]);
	assert.equal(result.missing, undefined);
});

test("带点的独立组件可以仅凭 JSON 声明生成译者目录并接受完整包检查", t => {
	const { root, run } = tools(t);
	const path = join(root, "author.json");
	const pack = join(root, "ja.json");
	const entry = { defaultMessage: "{file} returned {count} lines", args: { count: "integer", file: "raw" },
		context: "Test result", pluralBy: "count" };
	writeFileSync(path, JSON.stringify({ id: "sample.reader", version: "3.0.1", messages: { result: entry } }));
	writeFileSync(pack, JSON.stringify({ id: "demo-ja", version: "1.0.0", locale: "ja", name: "日本語", complete: true,
		targets: { "plugin.sample.reader": "^3" }, messages: { "plugin.sample.reader.result.other": "{count} 行を {file} から取得" } }));
	assert.deepEqual(run(0, "export", "--plugin", path).messages["plugin.sample.reader.result"].args, entry.args);
	const result = run(0, "check", pack, "--plugin", path);
	assert.deepEqual(result.coverage, [{ component: "plugin.sample.reader", compatible: true, required: 1, translated: 1, protected: 0 }]);
	assert.equal(result.missingCount, 0);
});
