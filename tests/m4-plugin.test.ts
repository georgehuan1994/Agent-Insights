import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IDiagnostic, IPluginV2 } from "@agent-insights/sdk";
import { activityTitle, messageRole } from "../apps/workbench/conversation.ts";
import { localizedContributions, pluginText, selectPlugin, sessionNotice, sessionTitle } from "../apps/workbench/messages.ts";
import { receiptText } from "../apps/workbench/receipt-text.ts";
import { IndexStore } from "../packages/engine/index-store.ts";
import { manifestV2, publishV2, sessionV2 } from "../packages/engine/snapshot-v2.ts";
import { TraceStage } from "../packages/engine/staging.ts";
import { getLocale, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";
import { localized, translations } from "../plugins/claude-code/translations.ts";
import { translations as codex } from "../plugins/codex/translations.ts";
import { WorldState } from "../plugins/codex/world.ts";
import { describe } from "../plugins/copilot/sdk-display.ts";
import { translations as copilot } from "../plugins/copilot/translations.ts";
import { inline } from "./fixtures/m1/plugins.ts";

test("API 2 目录、声明、证据、诊断和结果共享带点插件的消息目录，切换语言复用同一快照", async t => {
	const root = mkdtempSync(join(tmpdir(), "m4-plugin-"));
	const db = join(root, "test.sqlite");
	const locale = getLocale();
	let store: IndexStore | undefined;
	t.after(() => {
		store?.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		selectPlugin("");
		setLanguagePacks([]);
		setLocale(locale);
	});
	const label = { message: { key: "label" } };
	const receipt = { key: "read", args: { count: 2, target: "{count}.md" } };
	const plugin: IPluginV2 = {
		...inline, id: "sample.with.dots", messages: {
			label: { context: "Record type", defaultMessage: "File", args: {}, translations: { zh: "文件" } },
			read: { context: "Result", defaultMessage: "Read {count} lines from {target}", pluralBy: "count", args: { count: "integer", target: "raw" } },
		},
		contributes: { fields: [{ id: "path", type: "string", label: label.message }] },
	};
	const manifest = manifestV2(plugin);
	const info = { ...manifest, messages: manifest.declaration!.messages, status: "ready" as const };
	const session = { ...sessionV2(plugin, { id: "demo", label, notice: label, entries: [{ id: "entry", resource: "test.jsonl", label }] }),
		agent: info.name, plugin: info.id };

	// 以同一份合成素材穿过校验、暂存、SQLite 发布和界面读取边界
	const stage = new TraceStage(plugin, new AbortController().signal);
	stage.append({
		entities: [{ id: "row", label, kind: "sample", type: "event", sequence: 0,
			scope: { history: "current", stream: "main", segment: "first" },
			evidence: [{ root: "default", resourceVersion: "v1", path: "test.jsonl", line: 1, label }],
			facts: [{ id: "execution", role: "execution", unit: "command", lifecycle: "ended", evidence: [0],
				result: { outcome: "success", summaries: [{ message: receipt, primary: true }] } }] }],
		diagnostics: [{ code: "sample.note", message: label.message, entity: "row" }],
	});
	publishV2(db, "s1", plugin, stage.finish(), []);
	store = new IndexStore(db);
	const row = (await store.page("", 0, 1)).items[0]!;
	const original = JSON.stringify(row);
	selectPlugin(info.id, undefined, info.messages);
	setLocale("zh-CN");
	assert.equal(activityTitle(row), "文件");
	assert.equal(sessionTitle(session, [info]), "文件");
	assert.equal(receiptText(row, "primary"), "Read 2 lines from {count}.md");

	// 独立补译保留动态原文中的占位符字符，不重新解析标题、参数或路径
	setLanguagePacks([{ locale: "ja", name: "日本語", messages: {
		"plugin.sample.with.dots.label": "ファイル",
		"plugin.sample.with.dots.read": "{target} を {count} 行読み込みました",
	} }]);
	setLocale("ja");
	assert.equal(sessionTitle(session, [info]), "ファイル");
	assert.equal(sessionNotice(session, [info]), "ファイル");
	assert.equal(pluginText("", session.entries[0]!.titleMessage), "ファイル");
	assert.equal(localizedContributions(info)?.fields?.[0]?.title, "ファイル");
	assert.equal(activityTitle(row), "ファイル");
	assert.equal(receiptText(row, "primary"), "{count}.md を 2 行読み込みました");
	const ref = store.detail(row.id, false)!.entity.evidence[0]!;
	assert.equal(pluginText(ref.label!, ref.labelMessage), "ファイル");
	for (const compact of [false, true]) {
		const diagnostic: IDiagnostic = store.summary(compact).diagnostics[0]!;
		assert.equal(store.summary(compact).diagnostics[0]?.code, "sample.note");
		assert.equal(pluginText(diagnostic.message, diagnostic.messageRef), "ファイル");
	}
	assert.equal(JSON.stringify((await store.page("", 0, 1)).items[0]), original);
});

test("插件名称和用户文本即使与翻译或角色标签相同也按原文处理", t => {
	const locale = getLocale();
	t.after(() => {
		selectPlugin("");
		setLocale(locale);
	});
	selectPlugin("claude", translations);
	setLocale("en");
	const row = { id: "sample", kind: "message.user", type: "event" as const, title: "派发输入", sequence: 0, anchor: "demo" };
	assert.equal(messageRole(row), "user");
	assert.equal(activityTitle(row), "派发输入");
	assert.equal(pluginText("读取文件"), "读取文件");
	assert.equal(activityTitle({ ...row, attributes: localized("displayName", "readFile") }), translations.readFile.en);
	assert.equal(activityTitle({ ...row, attributes: { displayName: "读取文件" } }), "读取文件");
});

test("官方插件的状态变化、用量及动态用途均按消息键切换，原始工具名保留", t => {
	const previous = getLocale();
	t.after(() => {
		selectPlugin("");
		setLocale(previous);
	});
	setLocale("en");
	selectPlugin("codex", codex);
	const world = new WorldState();
	world.read({ full: true, state: { command_sessions: { sessions: { 101: { status: "Running", in_use: false } } } } });
	const change = world.read({ full: false, state: { command_sessions: { sessions: { 101: { in_use: true } } } } });
	assert.equal(receiptText(change), "Command session #101 Idle → Busy");
	selectPlugin("copilot", copilot);
	const usage = { id: "row", title: "demo", kind: "model", type: "event" as const, sequence: 0, evidence: [],
		attributes: { sourceType: "assistant.usage", model: "读取文件", inputTokens: 12, outputTokens: 0 } };
	describe(usage);
	assert.equal(receiptText(usage), "读取文件 · Input: 12 · Output: 0");
	selectPlugin("claude", translations);
	assert.equal(pluginText("", { key: "queueMatched", args: { kind: { key: "userFollowUp" } } }), "Matched by command ID and delivery batch to User follow-up.");
});
