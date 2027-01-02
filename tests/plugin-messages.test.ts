import { previews } from "./fixtures/source.js";
import type { IDiagnosticView } from "../packages/engine/view.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IPlugin } from "@agent-insights/sdk";
import { activityTitle, messageRole } from "../apps/workbench/conversation.ts";
import { localizedContributions, pluginText, selectPlugin, sessionNotice, sessionTitle } from "../apps/workbench/messages.ts";
import { receiptText } from "../apps/workbench/receipt-text.ts";
import { IndexStore } from "../packages/engine/index-store.ts";
import { pluginManifest, publishSnapshot, renderSession } from "../packages/engine/snapshot.ts";
import { TraceStage } from "../packages/engine/staging.ts";
import { getLocale, setLanguagePacks, setLocale } from "../packages/i18n/index.ts";
import claude from "../plugins/claude-code/index.ts";
import { localized, translations } from "../plugins/claude-code/translations.ts";
import codex from "../plugins/codex/index.ts";
import { WorldState } from "../plugins/codex/world.ts";
import { describe } from "../plugins/copilot/sdk-display.ts";
import copilot from "../plugins/copilot/index.ts";
import ued from "../plugins/ued/index.ts";
import { inline } from "./fixtures/plugins.ts";

test("目录、声明、证据、诊断和结果共享带点插件的消息目录，切换语言复用同一快照", async t => {
	const root = mkdtempSync(join(tmpdir(), "plugin-"));
	const db = join(root, "test.sqlite");
	const locale = getLocale();
	let store: IndexStore | undefined;
	t.after(() => {
		store?.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		selectPlugin();
		setLanguagePacks([]);
		setLocale(locale);
	});
	const label = { message: { key: "label" } };
	const receipt = { key: "read", args: { count: 2, target: "{count}.md" } };
	const plugin: IPlugin = {
		...inline, id: "sample.with.dots", messages: {
			label: { context: "Record type", defaultMessage: "File", args: {}, translations: { zh: "文件" } },
			read: { context: "Result", defaultMessage: "Read {count} lines from {target}", pluralBy: "count", args: { count: "integer", target: "raw" } },
		},
		contributes: { fields: [{ id: "path", type: "string", label: label.message }] },
	};
	const manifest = pluginManifest(plugin);
	const info = { ...manifest, messages: manifest.declaration!.messages, status: "ready" as const };
	const session = { ...renderSession(plugin, { id: "demo", label, notice: label, entries: [{ id: "entry", resource: "test.jsonl", label }] }),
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
	publishSnapshot(db, "s1", plugin, stage.finish(), []);
	store = new IndexStore(db);
	const row = (await store.page("", 0, 1)).items[0]!;
	const original = JSON.stringify(row);
	selectPlugin(info);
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
		const diagnostic: IDiagnosticView = store.summary(compact).diagnostics[0]!;
		assert.equal(store.summary(compact).diagnostics[0]?.code, "sample.note");
		assert.equal(pluginText(diagnostic.message, diagnostic.messageRef), "ファイル");
	}
	assert.equal(JSON.stringify((await store.page("", 0, 1)).items[0]), original);
});

test("插件名称和用户文本即使与翻译或角色标签相同也按原文处理", t => {
	const locale = getLocale();
	t.after(() => {
		selectPlugin();
		setLocale(locale);
	});
	selectPlugin(claude);
	setLocale("en");
	const row = { id: "sample", kind: "message.user", type: "event" as const, title: "派发输入", sequence: 0, anchor: "demo" };
	assert.equal(messageRole(row), "user");
	assert.equal(activityTitle(row), "派发输入");
	assert.equal(pluginText("读取文件"), "读取文件");
	assert.equal(activityTitle({ ...row, attributes: localized("displayName", "readFile") }), translations.readFile.en);
	assert.equal(activityTitle({ ...row, attributes: { displayName: "读取文件" } }), "读取文件");
});

test("四款官方插件离线切换四语时保留命令编号、模型原文、嵌套消息和会话标识", t => {
	const previous = getLocale();
	t.after(() => {
		selectPlugin();
		setLocale(previous);
	});

	// 只解码一次，避免按目标语言重复生成数据掩盖切换后仍显示旧译文的问题
	const world = new WorldState();
	world.read({ full: true, state: { command_sessions: { sessions: { 101: { status: "Running", in_use: false } } } } });
	const change = world.read({ full: false, state: { command_sessions: { sessions: { 101: { in_use: true } } } } });
	const usage = { id: "row", label: { raw: "demo" }, scope: { stream: "demo", segment: "demo", history: "current" as const }, kind: "model", type: "event" as const, sequence: 0, evidence: [],
		attributes: { sourceType: "assistant.usage", model: "读取文件", inputTokens: 12, outputTokens: 0 } };
	describe(usage);
	const followUp = { key: "queueMatched", args: { kind: { key: "userFollowUp" } } };

	// 目录中的 UED 会话与当前打开的 Claude 会话共存，标题必须按目录来源选词典
	const manifest = pluginManifest(ued);
	const info = { ...manifest, messages: manifest.declaration!.messages, status: "ready" as const };
	const tracking = { message: { key: "trackedSession", args: { session: "demo-42" } } };
	const session = { ...renderSession(ued, { id: "demo-42", label: tracking, entries: [{ id: "trace", resource: "trace.jsonl" }] }),
		agent: info.name, plugin: info.id };
	const original = structuredClone({ change, usage, followUp, session });

	// 使用独立的预期文本，防止测试与实现同时读到英语回退值
	for (const [locale, status, tokens, match, title] of [
		["zh-CN", "命令会话 #101 未占用 → 占用中", "读取文件 · 输入 12 · 输出 0",
			"通过命令标识和交付批次确认此操作对应一条人工补充", "文件追踪 · demo-42"],
		["en", "Command session #101 Idle → Busy", "读取文件 · Input: 12 · Output: 0",
			"Matched by command ID and delivery batch to User follow-up.", "File tracking · demo-42"],
		["ja-JP", "コマンドセッション #101 未使用 → 使用中", "读取文件 · 入力 12 · 出力 0",
			"コマンド ID と配信バッチを照合し、対応する入力を特定しました（ユーザーの追加入力）。", "ファイル追跡 · demo-42"],
		["ko-KR", "명령 세션 #101 사용 중 아님 → 사용 중", "读取文件 · 입력 12 · 출력 0",
			"명령 ID와 전달 배치를 대조하여 일치하는 입력을 확인했습니다(사용자 추가 입력).", "파일 추적 · demo-42"],
	] as const) {
		setLocale(locale);
		selectPlugin(codex);
		assert.equal(receiptText(change), status);
		selectPlugin(copilot);
		assert.equal(receiptText({ ...usage, previewMessages: previews(usage) }), tokens);
		selectPlugin(claude);
		assert.equal(pluginText("", followUp), match);
		assert.equal(sessionTitle(session, [info]), title);
		assert.deepEqual({ change, usage, followUp, session }, original);
	}
});
