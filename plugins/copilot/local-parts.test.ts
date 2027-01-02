import { previews } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import test from "node:test";
import { conversation } from "./conversation.js";
import type { TTrace } from "./facts.js";
import { describePart } from "./local-parts.js";
import { Replay, type TRecordData } from "./replay.js";

/**
 * 在内存中回放含指定工作台响应的合成请求，核对活动和原始证据的展示边界
 * @param response 同一请求最终保存的响应片段
 */
function replay(response: TRecordData[]): TTrace {
	const requests = [{ requestId: "demo", response }];
	const log = new Replay({ root: "default", path: "chatSessions/demo.json", resourceVersion: "fixture" }, JSON.stringify({ version: 3, requests }));
	const trace: TTrace = { actors: [], references: [], entities: [], relations: [], revisions: [], artifacts: [], measurements: [], diagnostics: [] };
	conversation(trace, log);
	return trace;
}

test("工作台固定进度短语保留先后顺序，压缩提示和错误恢复不能补造请求结果", () => {
	const response = [
		{ kind: "progressMessage", content: { value: "Compacting the conversation…" } },
		{ kind: "progressTaskSerialized", content: { value: "Compacted the conversation." }, progress: [] },
		{ kind: "progressTaskSerialized", content: { value: "Optimised tool selection." }, progress: [] },
		{ kind: "progressTaskSerialized", content: { value: "Recovered from a request error." }, progress: [] },
	];
	const trace = replay(response);
	const parts = trace.entities.filter(item => item.attributes?.responseKind);
	assert.deepEqual(parts.map(item => item.attributes?.preview), [
		"正在压缩对话", "已压缩对话", "已优化工具选择", "已从请求错误中恢复",
	]);
	assert.deepEqual(parts.map(item => item.attributes?.progressCount), [undefined, 0, 0, 0]);
	assert.deepEqual(parts.map(item => previews(item)?.[0]?.key), [
		"compactingConversation", "conversationCompacted", "toolSelectionOptimized", "recoveredFromRequestError",
	]);
	assert.deepEqual(parts.map(item => item.attributes?.sourceType), response.map(part => part.kind));
	assert.deepEqual(parts.map(item => item.evidence[0]?.pointer), response.map((_, i) => "/requests/0/response/" + i));
	assert.ok(parts.every(item => item.attributes?.track === "event" && !item.status && !item.start && !item.end));
	assert.equal(trace.diagnostics.length, 0);
});

test("非标准进度保留正文与附加条数，凭据仅替换对应值", () => {
	const trace = replay([
		{ kind: "progressTaskSerialized", content: { value: "Optimized tool selection\nprivate-command" },
			progress: [{ toolInput: "private-input" }, { data: { raw: "private-other" } }] },
		{ kind: "progressTaskSerialized", content: { value: "Compacted conversation", role: "system" },
			progress: { content: "private-progress" } },
		{ kind: "progressMessage", content: { value: { text: "private-nested" } } },
		{ kind: "progressMessage", content: { value: "token=private-token" } },
	]);
	const attrs = trace.entities.filter(item => item.attributes?.responseKind).map(item => item.attributes!);
	assert.deepEqual(attrs.map(item => item.progressCount), [2, undefined, undefined, undefined]);
	const first = trace.entities.find(item => item.attributes?.progressCount === 2)!;
	assert.deepEqual(previews(first)?.[0]?.args, { count: 2 });
	assert.equal(previews(first)?.[0]?.key, "progressExtra");
	assert.deepEqual(attrs.map(item => item.preview), ["Optimized tool selection\nprivate-command · 2 条附加进度", "Compacted conversation", "private-nested", "token=〔内容已遮盖〕"]);
	assert.match(first.evidence[0]!.raw!, /private-input/);
	assert.doesNotMatch(JSON.stringify(trace), /private-token/);
});

test("工作区编辑按条目分别计数新旧资源，原始内容仅作为证据，不生成文件结果", () => {
	const resource = { scheme: "file", path: "/private-demo.ts" };
	const trace = replay([
		{ kind: "workspaceEdit", edits: [
			{ oldResource: resource }, { oldResource: resource, newResource: "file:///private-target.ts" },
			{ textEdit: { text: "private-body" } }, { oldResource: { raw: "private-other" } },
		] },
		{ kind: "workspaceEdit", edits: [] }, { kind: "workspaceEdit", edits: { unknown: "private-value" } },
	]);
	const parts = trace.entities.filter(item => item.kind === "copilot.workspaceEdit");
	assert.deepEqual(parts.map(item => item.attributes?.workspaceEditCount), [4, 0, undefined]);
	assert.deepEqual(parts.map(item => item.attributes?.oldResourceCount), [2, 0, undefined]);
	assert.deepEqual(parts.map(item => item.attributes?.newResourceCount), [1, 0, undefined]);
	assert.equal(parts[0]!.attributes!.preview, "4 项编辑 · 2 项含原资源 · 1 项含新资源");
	assert.ok(parts.every(item => item.attributes?.track === "file" && !item.status));
	assert.equal(trace.revisions.length, 0);
	assert.equal(trace.artifacts.length, 0);
	assert.match(parts[0]!.evidence[0]!.raw!, /private-demo\.ts/);
	assert.match(parts[0]!.evidence[0]!.raw!, /private-body/);
});

test("自动模式保留工作台提供的模型显示名，不改变实际模型", () => {
	const trace = replay([
		{ kind: "autoModeResolution", resolved: { name: "GPT-4.1 Mini", id: "gpt-4.1-mini", metadata: "private-extra" } },
		{ kind: "autoModeResolution", resolved: { name: "Claude Sonnet 4", id: "private-unrelated" } },
		{ kind: "autoModeResolution", resolved: { name: "token=private-value", id: "token=private-value" } },
		{ kind: "autoModeResolution", resolved: { name: { value: "private-name" }, id: "private-id" } },
	]);
	const parts = trace.entities.filter(item => item.kind === "copilot.autoModeResolution");
	assert.deepEqual(parts.map(item => item.attributes?.resolvedName), ["GPT-4.1 Mini", "Claude Sonnet 4", "token=〔内容已遮盖〕", undefined]);
	assert.equal(parts[0]!.attributes!.preview, "GPT-4.1 Mini");
	assert.ok(parts.every(item => item.attributes?.track === "event" && !item.attributes.model));
	assert.match(parts[0]!.evidence[0]!.raw!, /gpt-4\.1-mini/);
	assert.doesNotMatch(JSON.stringify(trace), /private-value/);
});

test("未识别片段原样交回调用方，不合并同名嵌套进度", () => {
	const attrs = { responseIndex: 7 };
	assert.equal(describePart({ kind: "custom", content: { kind: "progressMessage" } }, attrs), false);
	assert.deepEqual(attrs, { responseIndex: 7 });
});
