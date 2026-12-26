import assert from "node:assert/strict";
import { test } from "node:test";
import { tr } from "../apps/workbench/catalog.ts";
import { changeLanguage, languagePreference, languages, refreshWebLanguages } from "../apps/workbench/i18n.ts";
import { quantity, sourceError, w } from "../apps/workbench/messages.ts";
import { getLocale, getLocaleRevision, matchLocale, renderMessage, setLocale, type ILanguagePack } from "../packages/i18n/index.ts";

test("四语地区匹配保留数字、单位和时间格式，路径中的花括号不作为模板", t => {
	const previous = getLocale();
	t.after(() => setLocale(previous));
	const usage = { context: "sample", defaultMessage: "{size} / {duration} / {at}",
		args: { size: "bytes", duration: "durationMs", at: "instantMs" } } as const;
	for (const [tag, expected] of [
		["zh-CN", "{n} 项活动"], ["en-US", "{n} activities"], ["ja-JP", "{n} 件のアクティビティ"], ["ko-KR", "활동 {n}건"],
	] as const) {
		assert.equal(matchLocale(["fr-FR", tag, "en"]), tag);
		setLocale(tag);
		for (const count of [0, 1, 2, 1234567]) {
			const value = new Intl.NumberFormat(tag).format(count);
			assert.equal(quantity("activities", count), tag === "en-US" && count === 1 ? "1 activity" : expected.replace("{n}", value));
		}
		assert.ok(tr("web.command.read", { file: "src/{line}.ts" }).includes("src/{line}.ts"));

		// 使用明确时区和相同瞬间，避免运行测试的主机时区影响预期值
		const size = new Intl.NumberFormat(tag, { style: "unit", unit: "byte" }).format(1024);
		const duration = new Intl.NumberFormat(tag, { style: "unit", unit: "millisecond" }).format(250);
		const at = new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" }).format(0);
		assert.equal(renderMessage("plugin.demo.", { key: "usage", args: { size: 1024, duration: 250, at: 0 } }, { usage }),
			[size, duration, at].join(" / "));
	}
});

test("工作台按请求顺序更新语言，丢弃迟到的旧词典并保留同地区首选名称", async t => {
	// 本用例不挂载 React，模拟文档根节点以检查语言和方向的同步
	const documentElement = { lang: "", dir: "" };
	Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement } });
	t.after(() => { Reflect.deleteProperty(globalThis, "document"); });

	const first: ILanguagePack = {
		id: "first", name: "العربية", locale: "ar", priority: 2,
		messages: { "web.executionTimeline": "المخطط الزمني", "web.count.activities.other": "أنشطة {count}" }
	};
	const other: ILanguagePack = {
		id: "other", name: "Extension", locale: "ar", priority: 1,
		messages: { "web.executionTimeline": "بديل" }
	};
	let complete!: (packs: ILanguagePack[]) => void;
	const earlier = refreshWebLanguages(() => new Promise(resolve => { complete = resolve; }));
	await refreshWebLanguages(async () => [first, other]);
	changeLanguage("ar");
	assert.deepEqual(documentElement, { lang: "ar", dir: "rtl" });
	assert.deepEqual(languages().filter(([id]) => id === "ar"), [["ar", "العربية"]]);
	assert.equal(w("executionTimeline"), "المخطط الزمني");
	assert.equal(quantity("activities", 100), "أنشطة " + new Intl.NumberFormat("ar").format(100));

	// 旧请求在新词典启用后才返回，不应清空新词典或推进版本号
	const revision = getLocaleRevision();
	complete([]);
	await earlier;
	assert.equal(getLocaleRevision(), revision);
	assert.equal(w("executionTimeline"), "المخطط الزمني");

	// 禁用高优先级包后继续使用同地区剩余资源，随后切换至内置语言
	await refreshWebLanguages(async () => [other]);
	assert.ok(getLocaleRevision() > revision);
	assert.equal(w("executionTimeline"), "بديل");
	changeLanguage("en");
	assert.deepEqual(documentElement, { lang: "en", dir: "ltr" });
	assert.equal(w("executionTimeline"), "Execution timeline");

	// 宿主诊断只插入经验证的位置、集合和根别名，忽略插件私有字段与意外路径
	assert.match(sourceError("source.partial"), /final line is incomplete/);
	assert.equal(sourceError("stage.reference", { collection: "entities", index: 0 }), "Record at index 0 in entities failed contract validation.");
	assert.match(sourceError("source.format", { line: 1200 }), /1,200/);
	assert.doesNotMatch(sourceError("resource.read", { root: "/private/demo", detail: "secret" }), /private|secret/);

	// 卸载地区包后仍应选中内置日语，不能被浏览器的其他偏好覆盖
	await refreshWebLanguages(async () => [{ locale: "ja-JP", name: "日本語（日本）", messages: { "web.settings": "地域設定" } }]);
	changeLanguage("ja-JP");
	assert.equal(w("settings"), "地域設定");
	await refreshWebLanguages(async () => []);
	assert.equal(languagePreference(), "ja");
	assert.equal(documentElement.lang, "ja");
	assert.equal(w("settings"), "設定");
});
