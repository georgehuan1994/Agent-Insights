import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeLanguages, languageProjection, languages, manageLanguage } from "../apps/cli/settings.ts";
import { pluginText, selectPlugin, w } from "../apps/workbench/messages.ts";
import { getLocale, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";
import claude from "../plugins/claude-code/index.ts";

test("同地区离线补译保留原包，错误占位符逐键回退且不能改写原文件确认", async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-lang-"));
	const home = join(root, "home");
	const catalog = join(root, "market.json");
	const original = process.env.AGENT_INSIGHTS_MARKET;
	const locale = getLocale();
	t.after(() => {
		if (original === undefined) delete process.env.AGENT_INSIGHTS_MARKET;
		else process.env.AGENT_INSIGHTS_MARKET = original;
		selectPlugin();
		setLanguagePacks([]);
		setLocale(locale);
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});

	// 只从临时市场读包，使用未装包时的内置提示核对受保护文案
	process.env.AGENT_INSIGHTS_MARKET = catalog;
	setLocale("ja");
	selectPlugin(claude);
	const prompt = w("openOriginalFileInVsCode");
	const warning = w("theOriginalFileMayContainInformationRedacted");

	/**
	 * 让两个独立发布者依次成为本地目录中唯一的日语来源，走正式摘要校验和落盘流程
	 * @param id 同时作为市场和语言包身份的合成标识
	 * @param version 市场和语言包一致的版本号
	 * @param messages 覆盖工作台与 Claude 回执的独立消息
	 */
	async function install(id: string, version: string, messages: Record<string, string>) {
		const pack = { id, locale: "ja", name: id, version, messages };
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
		"web.operationList": "基本操作一覧",
		"plugin.claude.matchedItems.other": "{count} 件一致"
	});
	const items = { key: "matchedItems", args: { count: 3 } };
	assert.equal(w("settings"), "設定");
	assert.equal(w("operationList"), "基本操作一覧");
	assert.equal(pluginText("", items), "3 件一致");

	// 保留两个包，冲突键按优先级选择，缺参回退到下层日语项，未覆盖的设置仍为日语
	await install("demo-addon", "2.0.0", {
		"web.operationList": "操作リスト",
		"plugin.claude.matchedItems.other": "一致",
		"plugin.claude.matchedFiles.other": "{count} ファイル"
	});
	assert.deepEqual(languages(home).map(pack => pack.name), ["demo-addon", "demo-base"]);
	assert.deepEqual(languageProjection(home, languages(home))[0]?.rejected, ["plugin.claude.matchedItems.other"]);
	assert.equal(w("operationList"), "操作リスト");
	assert.equal(w("settings"), "設定");
	assert.equal(pluginText("", items), "3 件一致");
	assert.equal(pluginText("", { key: "matchedFiles", args: { count: 2 } }), "2 ファイル");

	// 带有受保护键的升级会整体失败，原始清单与正在使用的普通译文不变
	const path = join(home, "languages.json");
	const baseline = readFileSync(path);
	await assert.rejects(install("demo-addon", "2.0.1", {
		"web.operationList": "変更",
		"web.openOriginalFileInVsCode": "外部の確認",
		"web.theOriginalFileMayContainInformationRedacted": "外部の説明",
	}));
	assert.deepEqual(readFileSync(path), baseline);
	assert.equal(w("operationList"), "操作リスト");
	assert.equal(w("openOriginalFileInVsCode"), prompt);
	assert.equal(w("theOriginalFileMayContainInformationRedacted"), warning);

	// 有歧义时拒绝只指定地区，单独移除补译包会恢复下层译文
	await assert.rejects(manageLanguage(home, "remove", "ja"));
	await manageLanguage(home, "remove", "ja:demo-addon");
	setLanguagePacks(activeLanguages(home));
	assert.equal(w("operationList"), "基本操作一覧");
	assert.deepEqual(languages(home).map(pack => pack.id), ["demo-base"]);
	await manageLanguage(home, "remove", "ja");
	setLanguagePacks(activeLanguages(home));
	assert.deepEqual(languages(home), []);

	// 移除最后一个日语包后仍有内置日语，无内置资源的地区则回退英语
	assert.equal(w("operationList"), "操作一覧");
	setLocale("fr");
	assert.equal(w("operationList"), "Operations");
});
