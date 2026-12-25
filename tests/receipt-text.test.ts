import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyTrace } from "@agent-insights/testing";
import { selectPlugin } from "../apps/workbench/messages.ts";
import { receiptText } from "../apps/workbench/receipt-text.ts";
import { IndexStore, publish } from "../packages/engine/index-store.ts";
import { getLocale, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";
import claude from "../plugins/claude-code/index.ts";
import { phrase } from "../plugins/claude-code/translations.ts";

test("同一条工具回执切换语言时只需补充语言包，路径与返回原文不参与模板翻译", t => {
	const locale = getLocale();
	t.after(() => {
		selectPlugin();
		setLanguagePacks([]);
		setLocale(locale);
	});
	selectPlugin(claude);
	const read = { attributes: { output: "读取文件" }, previewMessages: [
		{ ...phrase("readRange", { start: 1, end: 49 }), primary: true }, phrase("fileTotalLines", { count: 49 })
	] };
	setLocale("en");
	assert.equal(receiptText(read), "Lines 1–49 · Total lines: 49");
	assert.equal(receiptText(read, "primary"), "Lines 1–49");

	// 第三方包只声明插件消息键，缺失或丢失参数的译文按现有语言规则回退
	setLanguagePacks([{ locale: "ja", name: "日本語", messages: {
		"plugin.claude.readRange": "{start}〜{end} 行目",
		"plugin.claude.fileTotalLines": "全 {count} 行",
		"plugin.claude.readStart": "{start} 行目から",
		"plugin.claude.readLimit": "上限",
		"plugin.claude.readFile": "ファイルを読む"
	} }]);
	setLocale("ja");
	assert.equal(receiptText(read), "1〜49 行目 · 全 49 行");
	assert.equal(receiptText(read, "primary"), "1〜49 行目");
	assert.equal(receiptText({ attributes: read.attributes }), undefined);
	assert.equal(read.attributes.output, "读取文件");
	const request = { attributes: { preview: "読み方/{start}.md" }, previewMessages: [
		{ key: "readStart", args: { start: 9 } }, phrase("readLimit", { count: 40 })
	] };
	assert.equal(receiptText(request), "読み方/{start}.md · 9 行目から · Line limit: 40");
	assert.equal(receiptText(request, "primary"), undefined);

	// 切走来源后不再借用此前的词典，也不从回执行内读取模板
	selectPlugin();
	setLocale("zh-CN");
	assert.equal(receiptText(read), undefined);
	assert.ok(read.previewMessages.every(item => !("defaultMessage" in item)));
});

test("展示短语随工具摘要进入快照，改变模板不改变证据定位", async t => {
	const root = mkdtempSync(join(tmpdir(), "ai-receipt-text-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const locale = getLocale();
	t.after(() => {
		selectPlugin();
		setLocale(locale);
	});
	selectPlugin(claude);
	setLocale("en");
	const trace = emptyTrace();
	const refs = [phrase("matchedFiles", { count: 4 }), { ...phrase("matchedItems", { count: 12 }), primary: true }];
	const anchors = [];

	// 索引不能用长输出替代结构化回执，去掉消息后的同一份原始证据也应得到相同锚点
	for (const [index, previewMessages] of [refs, undefined].entries()) {
		const file = join(root, index + ".sqlite");
		trace.entities = [{ id: "result", kind: "tool.result", type: "event", title: "工具返回", sequence: 0, evidence: [],
			previewMessages, attributes: { output: "demo".repeat(200) } }];
		publish(file, trace);
		const store = new IndexStore(file);
		try {
			const row = (await store.page("", 0, 1)).items[0]!;
			assert.deepEqual(row.previewMessages, previewMessages);
			if (previewMessages) {
				assert.equal(row.attributes?.preview, undefined);
				assert.ok(receiptText(row, "primary")?.includes("12"));
				assert.equal(receiptText(row, "primary"), receiptText({ previewMessages: [refs[1]!] }));
			}
			anchors.push(row.anchor);
		} finally {
			store.close();
		}
	}
	assert.equal(anchors[0], anchors[1]);
});
