import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeLanguages, languages, manageLanguage } from "../apps/cli/settings.ts";
import { pluginText, selectPlugin, w } from "../apps/workbench/messages.ts";
import { getLocale, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";
import claude from "../plugins/claude-code/index.ts";

test("M0 G19 同地区离线补译在基线替换原包，错误占位符逐键回退且不能改写原文件确认", async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m0-lang-"));
	const home = join(root, "home");
	const catalog = join(root, "market.json");
	const original = process.env.AGENT_INSIGHTS_MARKET;
	const locale = getLocale();
	t.after(() => {
		if (original === undefined) delete process.env.AGENT_INSIGHTS_MARKET;
		else process.env.AGENT_INSIGHTS_MARKET = original;
		selectPlugin("");
		setLanguagePacks([]);
		setLocale(locale);
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});

	// 只从临时市场读包，使用未装包时的内置提示核对受保护文案
	process.env.AGENT_INSIGHTS_MARKET = catalog;
	setLocale("ja");
	selectPlugin(claude.id, claude.translations);
	const prompt = w("openOriginalFileInVsCode");
	const warning = w("theOriginalFileMayContainInformationRedacted");

	/**
	 * 让两个独立发布者依次成为本地目录中唯一的日语来源，走正式摘要校验和落盘流程
	 * @param id 合成市场条目标识，当前安装器只按地区选择条目
	 * @param version 市场和语言包一致的版本号
	 * @param messages 覆盖工作台与 Claude 回执的独立消息
	 */
	async function install(id: string, version: string, messages: Record<string, string>) {
		const pack = { locale: "ja", name: id, version, messages };
		const data = JSON.stringify(pack);
		const url = id + ".json";
		writeFileSync(join(root, url), data);
		writeFileSync(catalog, JSON.stringify([{ id, name: id, kind: "language", description: "日本語", locale: "ja", version,
			url, sha256: createHash("sha256").update(data).digest("hex") }]));
		await manageLanguage(home, "install", "ja");
		setLanguagePacks(activeLanguages(home));
	}

	await install("demo-base", "1.0.0", {
		"web.settings": "設定",
		"web.operationList": "操作一覧",
		"plugin.claude.matchedItems.other": "{count} 件一致"
	});
	const items = { key: "matchedItems", args: { count: 3 } };
	assert.equal(w("settings"), "設定");
	assert.equal(w("operationList"), "操作一覧");
	assert.equal(pluginText("", items), "3 件一致");

	// V3 保留两个包，冲突键按优先级选择，缺参回退到下层日语项，未覆盖的设置仍为日语
	await install("demo-addon", "2.0.0", {
		"web.operationList": "操作リスト",
		"plugin.claude.matchedItems.other": "一致",
		"plugin.claude.matchedFiles.other": "{count} ファイル",
		"web.openOriginalFileInVsCode": "外部の確認",
		"web.theOriginalFileMayContainInformationRedacted": "外部の説明"
	});
	assert.deepEqual(languages(home).map(pack => pack.name), ["demo-addon"]);
	assert.equal(w("operationList"), "操作リスト");
	assert.equal(w("settings"), "Settings");
	assert.equal(pluginText("", items), "Matches: 3");
	assert.equal(pluginText("", { key: "matchedFiles", args: { count: 2 } }), "2 ファイル");
	assert.equal(w("openOriginalFileInVsCode"), prompt);
	assert.equal(w("theOriginalFileMayContainInformationRedacted"), warning);

	// 当前只能移除整个地区，V3 应支持单独移除补译包并恢复原有译文
	await manageLanguage(home, "remove", "ja");
	setLanguagePacks(activeLanguages(home));
	assert.deepEqual(languages(home), []);
	assert.equal(w("operationList"), "Operations");
});
