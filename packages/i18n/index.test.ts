import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getLocale, matchLocale, number, setLanguagePacks, setLocale, message, validateLanguagePack, type ILanguagePack } from "./index.js";
import { localizedContributions, pluginText, quantity, selectPlugin, sessionTitle, w } from "../../apps/workbench/messages.js";
import { emptyTrace } from "../engine/contract.js";
import { IndexStore, publish } from "../engine/index-store.js";

const french: ILanguagePack = {
	locale: "fr", name: "Français", version: "1.0.0",
	messages: {
		"web.settings": "Paramètres",
		"web.count.activities.one": "{count} activité",
		"web.count.activities.other": "{count} activités",
		"plugin.example.load": "Ouverture de {name}",
		"cli.greeting": "Bonjour {name}",
	},
};

test("按用户偏好、地区、通用语言、英语逐条回退，同时沿用所选地区的数字和复数规则", () => {
	setLanguagePacks([french, { locale: "fr-CA", name: "Français (Canada)", messages: { "web.plugins": "Modules" } }]);
	setLocale(matchLocale(["de", "fr-CA", "en"]));
	assert.equal(getLocale(), "fr-CA");
	assert.equal(w("plugins"), "Modules");
	assert.equal(w("settings"), "Paramètres");
	assert.equal(w("sessions"), "Sessions");
	assert.equal(quantity("activities", 1), "1 activité");
	assert.equal(quantity("activities", 2), "2 activités");
	assert.equal(number(1234.5), new Intl.NumberFormat("fr-CA").format(1234.5));

	// 参数中的占位符只替换一次，避免把用户输入当作第二个模板
	assert.equal(message("cli.greeting", "Hello {name}", { zh: "你好 {name}", en: "Hello {name}" }, { name: "{name}" }), "Bonjour {name}");
	setLocale("zh_CN.UTF-8");
	assert.equal(w("settings"), "设置");
	assert.equal(quantity("activities", 1), "1 项活动");
	setLocale("en_GB.UTF-8");
	assert.equal(quantity("activities", 1), "1 activity");
	assert.equal(quantity("activities", 0), "0 activities");
});

test("语言包更新拒绝脚本和控制字符，失败后保留旧版，敏感提示始终来自应用", () => {
	setLanguagePacks([french]);
	setLocale("fr");
	for (const invalid of [
		{ ...french, entry: "index.js" },
		{ ...french, dependencies: { demo: "1" } },
		{ ...french, locale: "zh--CN" },
		{ ...french, messages: { "web.settings": { nested: "text" } } },
		{ ...french, messages: { "web.settings": "<img src=x>" } },
		{ ...french, messages: { "web.settings": "\u001b[2J" } },
		{ ...french, messages: { "web.settings": "\u202etext" } },
		{ ...french, messages: { "web.settings": "$t(admin)" } },
		{ ...french, messages: { "web.settings": "{invalid" } },
	]) assert.throws(() => validateLanguagePack(invalid));
	assert.throws(() => setLanguagePacks([{ ...french, messages: { "web.settings": "" } }]));
	assert.equal(w("settings"), "Paramètres");

	// 即使模板语法正确，也不允许删除或添加源文案里的参数
	assert.throws(() => setLanguagePacks([{ ...french, messages: { "web.openOriginalFileInVsCode": "Afficher les détails" } }]));
	setLanguagePacks([{ ...french, messages: { "cli.greeting": "Bonjour {unknown}" } }]);
	assert.equal(w("openOriginalFileInVsCode"), "Open original file in VS Code");
	assert.equal(message("cli.greeting", "Hello {name}", { zh: "你好 {name}", en: "Hello {name}" }, { name: "Ada" }), "Hello Ada");
});

test("语言包可分别限制应用和插件版本，拒绝未知组件、空词典和畸形范围", () => {
	const targets = { app: "^0.1.0", "plugin.my-agent": ">=2.0.0 <3", "plugin.example.reader": "*", "plugin.example": "*" };
	assert.throws(() => validateLanguagePack({ ...french, targets: { app: "*" } }));
	assert.deepEqual(validateLanguagePack({ ...french, targets }).targets, targets);
	assert.throws(() => validateLanguagePack({ ...french, messages: {} }));
	for (const invalid of [null, [], {}, "app", { web: "*" }, { "plugin.": "*" }, { app: "" }, { app: "later" }, { app: 2 }]) {
		assert.throws(() => validateLanguagePack({ ...french, targets: invalid }));
	}
});

test("市场译文按插件隔离，切换来源清空词典，卸载语言包后恢复组件默认文案", t => {
	t.after(() => selectPlugin());
	const example = { id: "example", version: "1.0.0", name: "Example", status: "ready" as const, messages: {
		load: { defaultMessage: "Open {name}", context: "File", args: { name: "raw" as const }, translations: { zh: "打开 {name}" } },
		metric: { defaultMessage: "Duration", context: "Metric", args: {}, translations: { zh: "耗时" } },
	} };
	const ref = { key: "load", args: { name: "demo.log" } };
	setLanguagePacks([french]);
	setLocale("fr");
	selectPlugin(example);
	assert.equal(pluginText("Load demo.log", ref), "Ouverture de demo.log");
	const columns = [{ id: "duration", title: "耗时", field: "duration", titleMessage: { key: "metric" } }];
	const result = localizedContributions({ ...example, contributes: { columns } });
	assert.equal(result?.columns?.[0]?.title, "Duration");
	assert.equal(columns[0]!.title, "耗时");

	// 仅宿主显式标注插件归属的诊断能使用另一已注册组件的目录
	selectPlugin({ id: "other", messages: { load: { ...example.messages.load, defaultMessage: "Load {name}" } } }, [example]);
	assert.equal(pluginText("demo.log", ref), "Load demo.log");
	assert.equal(pluginText("demo.log", { ...ref, plugin: "example" }), "Ouverture de demo.log");
	selectPlugin();
	assert.equal(pluginText("demo.log", { ...ref, plugin: "example" }), "demo.log");
	assert.equal(pluginText("耗时"), "耗时");
	setLanguagePacks([]);
	selectPlugin(example);
	assert.equal(pluginText("Load demo.log", ref), "Open demo.log");

	// 会话标题可能是用户提问，只有目录行显式声明消息时才能替换
	const row = { id: "demo", title: "耗时", plugin: "example", agent: "Example", entries: [] };
	assert.equal(sessionTitle(row, [example]), "耗时");
	assert.equal(sessionTitle({ ...row, titleMessage: { key: "metric" } }, [example]), "Duration");
});

test("补充动态标题译文保留旧链接定位，原始标题变动仍使定位失效", async t => {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-i18n-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const trace = emptyTrace();
	const titleMessage = { key: "turn", args: { index: 1 } };
	const anchors = [];

	// 在三个独立索引中重放同一条活动，分别模拟原文标题、补充译文和原始活动被替换
	for (const i of [0, 1, 2]) {
		const file = join(root, i + ".sqlite");
		trace.entities = [{ id: "demo", type: "event", kind: "turn", sequence: 0, evidence: [],
			title: i === 2 ? "轮次 2" : "轮次 1", titleMessage: i ? titleMessage : undefined }];
		publish(file, trace);
		const db = new IndexStore(file);
		try {
			const row = (await db.page("", 0, 1)).items[0]!;
			assert.deepEqual(row.titleMessage, trace.entities[0]!.titleMessage);
			anchors.push(row.anchor);
		} finally {
			db.close();
		}
	}
	assert.equal(anchors[0], anchors[1]);
	assert.notEqual(anchors[1], anchors[2]);
});
