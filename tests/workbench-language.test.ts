import assert from "node:assert/strict";
import { test } from "node:test";
import { changeLanguage, languages, refreshWebLanguages } from "../apps/workbench/i18n.ts";
import { quantity, sourceError, w } from "../apps/workbench/messages.ts";
import { getLocaleRevision, type ILanguagePack } from "../packages/i18n/index.ts";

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
});
