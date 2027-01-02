import { readSource } from "./fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activityLabel, activityParts, activityTitle } from "../apps/workbench/conversation.ts";
import { previewValue } from "../apps/workbench/inspector-code.tsx";
import { selectPlugin } from "../apps/workbench/messages.ts";
import { TraceStage } from "../packages/engine/staging.js";
import { publishSnapshot } from "../packages/engine/snapshot.js";
import { IndexStore } from "../packages/engine/index-store.ts";
import type { IRow } from "../packages/engine/protocol.ts";
import { Workspace } from "../packages/engine/workspace.ts";
import { getLocale, setLocale } from "../packages/i18n/index.ts";
import claude from "../plugins/claude-code/index.ts";
import { localized } from "../plugins/claude-code/translations.ts";

test("单列和分栏标题各显示一次工具名，翻译操作用途时保留专属回执标题", t => {
	const previous = getLocale();
	t.after(() => {
		selectPlugin();
		setLocale(previous);
	});
	selectPlugin(claude);
	setLocale("zh-CN");
	const row: IRow = { id: "result", anchor: "test", sequence: 2, kind: "tool.result", type: "event", title: "工具返回", toolName: "Bash",
		attributes: { sourceType: "tool_result", ...localized("displayName", "runCommand"), callEntity: "call", preview: "done" } };
	assert.equal(activityTitle(row), "Bash · 执行命令结果");
	assert.equal(activityLabel(row), "Bash · 执行命令结果 · done");
	assert.equal(activityParts(row).source, "Bash");

	// 先翻译操作用途再填入结果标题，明确的后台启动回执沿用整句翻译
	setLocale("en");
	assert.equal(activityLabel(row), "Bash · Run command result · done");
	const receipt = { ...row, attributes: { ...row.attributes, ...localized("displayName", "backgroundCommandLaunchReceipt"), backgroundTask: true } };
	assert.equal(activityTitle(receipt), "Bash · Background command launch receipt");
	assert.equal(row.attributes?.sourceType, "tool_result");
});

test("UED 并行请求只在对应结果详情补齐已脱敏的完整输入，保留返回行和原始类型", async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-tool-result-"));
	const workspace = new Workspace([]);
	let store: IndexStore | undefined;
	t.after(() => {
		workspace.close();
		store?.close();
		rmSync(root, { recursive: true, force: true });
	});
	const project = join(root, "projects", "D--demo");
	const sessionId = "123e4567-e89b-42d3-a456-426614174000";
	const input = { command: "echo " + "x".repeat(400), timeout: 3500 };

	// 最后一次调用也是 Bash，结果应按标识找到第一条长命令，未知标识不得借用相邻调用
	const rows = [
		{ type: "user", uuid: "u", cwd: "D:\\demo", entrypoint: "universe-editor", message: { content: "核对参数" } },
		{ type: "assistant", uuid: "a", message: { id: "m", content: [
			{ type: "tool_use", id: "first", name: "Bash", input: { ...input, password: "private-value" } },
			{ type: "tool_use", id: "second", name: "Bash", input: { command: "echo other" } }
		] } },
		{ type: "user", uuid: "r", sourceToolAssistantUUID: "a", message: { content: [
			{ type: "tool_result", tool_use_id: "first", content: "done" },
			{ type: "tool_result", tool_use_id: "unknown", content: "orphan" }
		] } }
	];
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, sessionId + ".jsonl"), rows.map(row => JSON.stringify({ sessionId, ...row })).join("\n") + "\n");
	const { trace, sessions } = await readSource(claude, root);
	assert.equal(sessions[0]?.client, "UED");
	const file = join(root, "trace.sqlite");
	const stage = new TraceStage(claude, new AbortController().signal);
	stage.append(trace);
	publishSnapshot(file, "test", claude, stage.finish(), []);
	store = new IndexStore(file);

	// 使用同一只读索引模拟检查器，无需构建插件或读取本机目录
	const snap = { id: "test", entry: "main", count: trace.entities.length, elapsed: 0, created: 0, resources: 1 };
	const stamps = new Map<string, string>();
	const cached = { snap, store, stamps, file, bytes: 0, used: 0, version: "test", generation: 1, readers: 0, analyses: new Map(),
		checked: { entry: sessions[0]!.entries[0]!, stamps, result: { changed: false as const } } };
	const results = (await store.page("", 0, snap.count)).items.filter(row => row.kind === "tool.result");
	const detail = workspace.inspect(cached, results[0]!.id, false)!;
	assert.equal(activityParts(results[0]!).source, "Bash");
	assert.equal(detail.request?.toolName, "Bash");
	assert.deepEqual(detail.request.input, { ...input, password: "〔内容已遮盖〕" });
	assert.equal(detail.request.command, undefined);
	assert.deepEqual(previewValue("input", detail.request.input), { kind: "command", value: input.command, extra: { timeout: 3500, password: "〔内容已遮盖〕" } });
	assert.equal(detail.entity.attributes?.sourceType, "tool_result");
	assert.equal(detail.entity.attributes?.output, "done");
	assert.equal(detail.entity.attributes?.input, undefined);
	assert.equal(detail.entity.evidence[0]?.line, 3);
	assert.doesNotMatch(JSON.stringify(detail), /private-value|echo other/);
	assert.equal(activityParts(results[1]!).source, "tool_result");
	assert.equal(workspace.inspect(cached, results[1]!.id, false)?.request, undefined);
});
