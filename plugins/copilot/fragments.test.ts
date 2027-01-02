import { localSemantics } from "./semantics.js";
import plugin from "./index.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { ITraceBatch } from "@agent-insights/sdk";
import { checkBatch } from "../../tests/fixtures/source.js";
import { conversation } from "./conversation.js";
import { Replay } from "./replay.js";

const delegate = { kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "a" };
const stop = { kind: "undoStop", id: "edge-a" };
const marker = { kind: "codeblockUri", uri: "file:///d%3A/books/demo.ts", isEdit: true, subAgentInvocationId: "a" };
const group = { kind: "textEditGroup", uri: { scheme: "file", path: "/d:/books/demo.ts" }, edits: [[{ text: "修改" }], []], done: true };
const fence = { value: "\n```\n" };
const shared = { value: "\n```\n\n```\n" };

/**
 * 在单次请求内按真实回放顺序解析委派和响应，核对所有片段仍有原始位置
 * @param response 合成的工作台片段，委派卡片可早于或晚于编辑块出现
 */
function replay(response: unknown[]) {
	const log = new Replay({ root: "default", path: "demo.json", resourceVersion: "fixture" }, JSON.stringify({ requests: [{ requestId: "r", response }] }));
	const trace: Required<ITraceBatch> = { actors: [], entities: [], references: [], relations: [], measurements: [], artifacts: [], revisions: [], diagnostics: [] };
	conversation(trace, log);
	localSemantics(trace, { id: "demo" });
	checkBatch(plugin, trace);
	const parts = trace.entities.filter(item => item.attributes?.responseIndex !== undefined);
	assert.deepEqual(parts.map(item => item.evidence[0]?.pointer), response.map((_, i) => "/requests/0/response/" + i));
	return { parts, trace };
}

test("仅编辑地址带委派标识，连续同代理编辑的撤销边界和单、双围栏均归到正确卡片", () => {
	// URI 一边采用转义字符串，另一边采用工作台对象，委派卡片晚于两个完整编辑块
	const { parts, trace } = replay([
		{ value: "开始检查" }, fence, stop, marker, group, shared, { ...stop, id: "edge-b" }, marker,
		{ ...group, kind: "notebookEditGroup" }, fence, delegate, { value: "检查完成" },
	]);
	const agent = parts.find(item => item.kind === "agent")!;
	const children = parts.slice(1, 10);
	assert.ok(children.every(item => item.actor === agent.id && item.attributes?.subAgentInvocationId === "a"));
	assert.deepEqual(trace.relations.filter(r => r.kind === "delegates").map(r => r.to.id), children.map(item => item.id));
	assert.deepEqual(parts.filter(item => item.kind === "message.assistant").map(item => item.text), ["开始检查", "检查完成"]);
	assert.equal(parts.filter(item => item.kind === "copilot.editBoundary").length, 3);

	// 补齐归属后首条证据仍属于片段本身，委派来源另外指向对应文件地址
	for (const position of [1, 2, 4, 5, 6, 8, 9]) {
		const item = parts[position]!;
		assert.doesNotMatch(item.evidence[0]!.raw!, /subAgentInvocationId/);
		assert.equal(item.evidence[1]?.pointer, "/requests/0/response/" + (position < 6 ? 3 : 7));
		assert.match(item.evidence[1]!.raw!, /"subAgentInvocationId":"a"/);
	}
});

test("委派不唯一、资源不一致或中间隔有活动时不按位置补配", () => {
	for (const response of [
		[stop, marker, group], [delegate, delegate, stop, marker, group],
		[delegate, stop, { ...marker, isEdit: false }, group], [delegate, { ...stop, id: "" }, marker, group],
		[delegate, stop, marker, { ...group, uri: "file:///d:/books/other.ts" }],
		[delegate, stop, marker, { kind: "mcpServersStarting" }, group],
		[delegate, stop, { ...marker, uri: "file:///a?token=private-value" }, { ...group, uri: "file:///a?token=private-value" }],
	]) {
		const { parts } = replay(response);
		for (const item of parts.filter(e => ["copilot.undoStop", "copilot.textEditGroup"].includes(e.kind))) {
			assert.equal(item.attributes?.subAgentInvocationId, undefined);
			assert.equal(item.evidence.length, 1);
		}
		assert.doesNotMatch(JSON.stringify(parts), /private-value/);
	}
});

test("不同子代理的相邻编辑共用一段纯围栏时，边界独立保留且不冒充助手发言", () => {
	const { parts } = replay([
		delegate, { ...delegate, toolCallId: "b" }, stop, marker, group, shared,
		{ ...stop, id: "edge-b" }, { ...marker, subAgentInvocationId: "b" }, group,
	]);
	assert.equal(parts[4]?.actor, parts[0]?.id);
	assert.equal(parts[8]?.actor, parts[1]?.id);
	assert.equal(parts[5]?.kind, "copilot.editBoundary");
	assert.equal(parts[5]?.attributes?.subAgentInvocationId, undefined);
	assert.equal(parts[5]?.evidence.length, 1);
});

test("显式委派冲突时不覆盖原执行者，缺少归属依据的普通围栏保持原样", () => {
	const { parts } = replay([
		delegate, { ...delegate, toolCallId: "b" }, fence, stop, marker, { ...group, subAgentInvocationId: "b" }, fence,
	]);
	assert.equal(parts[3]?.attributes?.subAgentInvocationId, undefined);
	assert.equal(parts[4]?.actor, parts[0]?.id);
	assert.equal(parts[5]?.actor, parts[1]?.id);
	assert.deepEqual(parts.filter(e => e.kind === "message.assistant").map(e => e.text), [fence.value, fence.value]);
});

test("原始批次里的非法属性不能通过夹具预处理消失", () => {
	const batch: ITraceBatch = { entities: [{ id: "invalid", type: "event", sequence: 0, kind: "message.user",
		scope: { stream: "demo", segment: "request", history: "current" }, evidence: [], attributes: { sourceType: undefined } }] };
	assert.throws(() => checkBatch(plugin, batch), { code: "serialization.value" });
});
