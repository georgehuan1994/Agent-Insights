import assert from "node:assert/strict";
import { test } from "node:test";
import type { IMessageDefinition, IMessageRef } from "@agent-insights/sdk";
import { direction, getLocaleRevision, languageIssues, matchLocale, message, number, pluginMessage, renderMessage,
	setLanguagePacks, setLocale, type ILanguagePack } from "./index.js";

/**
 * 生成同一来源在不同地区发行的合成词典
 * @param locale 规范化前的标签
 * @param messages 完整命名空间下的未插值模板
 */
function pack(locale: string, messages: Record<string, string>): ILanguagePack {
	return { id: "demo", locale, name: "Demo", version: "1.0.0", messages };
}

test("语言偏好与逐项回退共用地区、文字和基础语言链，资源更新独立使版本失效", () => {
	setLanguagePacks([pack("sr-Latn", { "web.open": "Otvori" }), pack("sr", { "web.save": "Сачувај" })]);
	setLocale(matchLocale(["de", "sr-Latn-RS", "en"]));
	assert.equal(message("web.open", "Open", { zh: "打开", en: "Open" }), "Otvori");
	assert.equal(message("web.save", "Save", { zh: "保存", en: "Save" }), "Сачувај");
	const revision = getLocaleRevision();
	setLanguagePacks([pack("sr-Latn-RS", { "web.open": "Otvori datoteku" })]);
	assert.ok(getLocaleRevision() > revision);
	assert.equal(message("web.open", "Open", { zh: "打开", en: "Open" }), "Otvori datoteku");
	assert.equal(message("web.save", "Save", { zh: "保存", en: "Save" }), "Save");

	// 普通内置键允许同地区补译，受保护提示及其复数后缀均拒绝
	setLocale("zh-CN");
	setLanguagePacks([pack("zh-CN", { "web.open": "开启" })]);
	assert.throws(() => setLanguagePacks([pack("zh-CN", { "web.manage.reviewTrust.other": "开启" })]));
	assert.equal(message("web.open", "Open", { zh: "打开", en: "Open" }), "开启");
});

test("英语回退重新选择语法，同时保留显示地区的分组数字、零值和多复数", () => {
	setLanguagePacks([pack("ar", { "web.lines.zero": "صفر {count}", "web.lines.two": "مثنى {count}",
		"web.lines.few": "قليل {count}", "web.lines.many": "كثير {count}" })]);
	setLocale("ar-EG");
	const lines = (count: number) => message("web.lines", "{count} rows", { en: { one: "{count} row", other: "{count} rows" } }, { count });
	assert.equal(lines(0), "صفر " + number(0));
	assert.equal(lines(2), "مثنى " + number(2));
	assert.equal(lines(3), "قليل " + number(3));
	assert.equal(lines(15), "كثير " + number(15));
	assert.equal(lines(1), number(1) + " row");
	assert.equal(lines(10000), new Intl.NumberFormat("ar-EG").format(10000) + " rows");
	setLocale("fr-FR");
	assert.equal(lines(0), "0 rows");
});

test("同层坏模板只回退单键，RTL 隔离原始路径并且不重复插值", () => {
	const long = "ترجمة".repeat(750);
	const high = { ...pack("ar", { "web.path": "{wrong}", "web.long": long }), priority: 5 };
	const low = { ...pack("ar", { "web.path": "ملف {path}" }), id: "a" };
	setLanguagePacks([low, high]);
	setLocale("ar-EG");
	assert.equal(direction(), "rtl");
	assert.equal(message("web.path", "File {path}", { zh: "文件 {path}", en: "File {path}" }, { path: "src/{wrong}.ts" }), "ملف \u2068src/{wrong}.ts\u2069");
	assert.equal(message("web.long", "Long", { zh: "长文", en: "Long" }), long);
	assert.deepEqual(languageIssues(), [{ code: "parameters", key: "web.path", source: "demo" }]);
	assert.equal(message("web.path", "File {path}", { zh: "文件 {path}", en: "File {path}" }), "Message unavailable");
	assert.equal(direction("az-Latn"), "ltr");
});

test("带点插件按类型格式化列表、字节、毫秒、指定时区和嵌套消息，错误不泄露参数", () => {
	const definitions: Record<string, IMessageDefinition> = {
		item: { context: "demo", defaultMessage: "{value} with {files}", args: { value: "raw", files: "list" } },
		report: { context: "demo", defaultMessage: "{action} {size} {elapsed} {at} {n} {ratio}",
			args: { action: "message", size: "bytes", elapsed: "durationMs", at: "instantMs", n: "integer", ratio: "number" }, pluralBy: "n" },
		nest: { context: "demo", defaultMessage: "{value}", args: { value: "message" } },
	};
	setLanguagePacks([pack("ja", { "plugin.demo.reader.report.other": "{n} 件 {at} {elapsed} {size} {ratio} {action}" })]);
	setLocale("ja-JP");
	const args = { action: { key: "item", args: { value: "{n}", files: ["a", "b"] } }, size: 1024, elapsed: 300, at: 0, n: 2, ratio: 1.5 };
	const instant = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Tokyo" }).format(0);
	const duration = new Intl.NumberFormat("ja-JP", { style: "unit", unit: "millisecond" }).format(300);
	const size = new Intl.NumberFormat("ja-JP", { style: "unit", unit: "byte" }).format(1024);
	const list = new Intl.ListFormat("ja-JP").format(["a", "b"]);
	assert.equal(renderMessage("plugin.demo.reader.", { key: "report", args }, definitions, "Asia/Tokyo"),
		["2 件", instant, duration, size, "1.5 {n} with", list].join(" "));
	const cyclic: IMessageRef = { key: "nest" };
	cyclic.args = { value: cyclic };
	for (const ref of [cyclic, { key: "none" }, { key: "report", args: { ...args, n: "private-value" } }]) {
		assert.equal(pluginMessage("demo.reader", ref, definitions), "このメッセージを表示できません");
	}
	assert.ok(languageIssues().some(issue => issue.code === "cycle"));
	assert.ok(!JSON.stringify(languageIssues()).includes("private-value"));
});
