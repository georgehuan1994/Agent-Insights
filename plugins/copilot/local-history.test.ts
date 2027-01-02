import { withFiles } from "../../tests/fixtures/files.js";
import { semantics } from "./semantics.js";
import plugin from "./index.js";
import { caption, checkBatch, previews, withSourceRoot } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { ITraceBatch } from "@agent-insights/sdk";
import { conversation } from "./conversation.js";
import { applyText, edits } from "./edits.js";
import { projected, Replay } from "./replay.js";

/**
 * 按合成日志的物理行还原请求和编辑时间线，不访问本机聊天或工作区文件
 * @param operations 合成的工作台操作，首项为初始快照
 * @param timeline 仅由请求基线和操作组成的编辑时间线
 */
async function replay(operations: unknown[], timeline?: unknown) {
	const log = new Replay({ root: "default", path: "demo.jsonl", resourceVersion: "fixture" }, operations.map(item => JSON.stringify(item)).join("\r\n"));
	assert.equal(log.issue, undefined);
	const trace: Required<ITraceBatch> = { actors: [], entities: [], references: [], relations: [], measurements: [], artifacts: [], revisions: [], diagnostics: [] };
	conversation(trace, log);
	if (timeline) await withFiles({ "state.json": JSON.stringify({ version: 2, timeline }) }, root =>
		withSourceRoot(plugin, root, ctx => edits(trace, ctx, "state.json", log)));

	// 按发布路径核验归属和计量，同时保留协议层对原生用量的断言
	const batch = structuredClone(trace);
	semantics(batch, { id: "demo" }, false);
	checkBatch(plugin, batch);
	return trace;
}

test("改名和待处理编辑按保存行穿插，重复保存及输入草稿不产生新活动", async () => {
	const trace = await replay([
		{ kind: 0, v: { customTitle: "初始标题", hasPendingEdits: false, pendingRequests: [], requests: [] } },
		{ kind: 2, k: ["requests"], v: [{ requestId: "r", message: { text: "核对" }, response: [], modelState: { value: 0 } }] },
		{ kind: 1, k: ["customTitle"], v: "检查配置" },
		{ kind: 1, k: ["customTitle"], v: "检查配置" },
		{ kind: 1, k: ["hasPendingEdits"], v: true },
		{ kind: 1, k: ["hasPendingEdits"], v: true },
		{ kind: 1, k: ["requests", 0, "modelState"], v: { value: 4 } },
		{ kind: 2, k: ["pendingRequests"], v: [{ text: "private-queued" }] },
		{ kind: 2, k: ["requests", 0, "response"], v: [{ value: "已检查" }] },
		{ kind: 1, k: ["hasPendingEdits"], v: false },
		{ kind: 1, k: ["customTitle"], v: "token=private-title" },
		{ kind: 3, k: ["customTitle"] },
		{ kind: 1, k: ["inputState"], v: { customTitle: "private-draft", hasPendingEdits: true } },
	]);
	assert.deepEqual(trace.entities.map(e => [e.attributes?.sourceType, e.evidence[0]?.line]), [
		["requests", 2], ["message", 2], ["customTitle", 3], ["hasPendingEdits", 5], ["modelState", 7],
		["pendingRequests", 8], ["markdown", 9], ["hasPendingEdits", 10], ["customTitle", 11], ["customTitle", 12],
	]);
	assert.ok(trace.entities.every((e, i) => e.sequence === i));
	const changes = trace.entities.filter(e => e.kind === "copilot.hasPendingEdits");
	assert.deepEqual(changes.map(e => [e.attributes?.previousValue, e.attributes?.currentValue, e.attributes?.track]),
		[[false, true, "file"], [true, false, "file"]]);
	assert.equal(trace.entities[8]?.evidence[0]?.masked, true);
	assert.equal(trace.entities[9]?.evidence[0]?.pointer, "/k/0");
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
});

test("重新保存提问后按首次出现排序，原位写入完成与取消不能误报恢复执行", async () => {
	const response = ["requests", 0, "response"];
	const state = ["requests", 0, "modelState"];
	const card = { kind: "toolInvocationSerialized", toolId: "vscode_askQuestions", toolCallId: "ask" };
	const question = { kind: "questionCarousel", resolveId: "ask", allowSkip: true, questions: [{ id: "q", title: "是否继续" }] };
	const body = { value: "请确认" };

	// 重写还包含较早的正文，不能把两次状态变化都提前到首次提问之前
	const trace = await replay([
		{ kind: 0, v: { requests: [{ requestId: "r", modelState: { value: 0 }, response: [] }] } },
		{ kind: 1, k: state, v: { value: 4 } },
		{ kind: 2, k: response, v: [body, card, question] },
		{ kind: 1, k: state, v: { value: 0 } },
		{ kind: 2, k: response, i: 0, v: [body, card, { ...question, isUsed: true, data: { q: { freeformValue: "private-answer" } } }] },
		{ kind: 1, k: state, v: { value: 4 } },
		{ kind: 1, k: state, v: { value: 2 } },
	]);
	const parts = trace.entities.slice(2);
	assert.deepEqual(parts.map(e => e.attributes?.displayName ?? caption(plugin, e.label)), ["等待输入", "Copilot", "向用户提问", "提问", "恢复执行", "等待输入", "等待结束"]);
	assert.equal(parts.at(-1)?.attributes?.preview, "等待输入 → 已取消");
	assert.deepEqual(parts[3]!.evidence.map(ref => ref.line), [5, 3]);
	assert.equal(parts[3]!.attributes?.responseCount, 1);
	assert.ok(trace.relations.some(r => r.from.id === parts[3]!.id && r.to.id === parts[2]!.id && r.kind === "plugin.copilot.record.references"));
	assert.deepEqual(parts[3]!.attributes?.answers, { q: { freeformValue: "private-answer" } });
	assert.match(parts[3]!.evidence[0]!.raw!, /private-answer/);
});

test("提问、确认选项和实际答复按原始字段保留，凭据只替换对应值", async () => {
	const questions = [{ id: "q1", title: "选择模式", options: ["生成", "检查"], defaultValue: "检查" }];
	const response = [
		{ kind: "questionCarousel", questions, data: { q1: { freeformValue: "运行 --password HIDDEN_KEY --check" } } },
		{ kind: "confirmation", title: "确认操作", buttons: ["执行", "取消"], data: { env: { LANG: "zh", API_KEY: "HIDDEN_ENV" } } },
	];
	const trace = await replay([{ kind: 0, v: { requests: [{ response }] } }]);
	const [question, confirmation] = trace.entities.slice(2);
	assert.deepEqual(question?.attributes?.questionDetails, questions);
	assert.deepEqual(question?.attributes?.answers, { q1: { freeformValue: "运行 --password 〔内容已遮盖〕 --check" } });
	assert.deepEqual(confirmation?.attributes?.buttons, ["执行", "取消"]);
	assert.deepEqual(confirmation?.attributes?.data, { env: { LANG: "zh", API_KEY: "〔内容已遮盖〕" } });
	assert.match(question!.evidence[0]!.raw!, /--check/);
	assert.doesNotMatch(JSON.stringify(trace), /HIDDEN_/);
});

test("旧请求重新等待不会带走后续轮次的队列变化，保留确认卡与投递方式", async () => {
	const pending = ["pendingRequests"];
	const trace = await replay([
		{ kind: 0, v: { pendingRequests: [], requests: [{ requestId: "first", modelState: { value: 1 }, response: [] }] } },
		{ kind: 2, k: ["requests"], v: [{ requestId: "second", modelState: { value: 0 }, response: [] }] },
		{ kind: 2, k: pending, v: [{ kind: "steering", request: { message: "private-input" } }] },
		{ kind: 2, k: pending, i: 0 },
		{ kind: 1, k: ["requests", 0, "modelState"], v: { value: 4 } },
		{ kind: 2, k: ["requests", 0, "response"], v: [{ kind: "confirmation", buttons: ["允许", "取消"],
			data: { copilotRequestedRoundLimit: 75, other: "private-value" } }] },
		{ kind: 1, k: ["requests", 0, "modelState"], v: { value: 1 } },
	]);
	const changes = trace.entities.filter(e => e.kind === "copilot.modelState");
	assert.deepEqual(changes.map(e => e.attributes?.preview), ["完成 → 等待输入", "等待输入 → 完成"]);
	assert.equal(trace.entities[3]!.attributes?.requestedRoundLimit, 75);
	assert.equal(trace.entities[3]!.attributes?.isUsed, undefined);
	assert.equal(trace.entities[5]!.attributes?.requestId, "second");
	assert.deepEqual(trace.entities.slice(-2).map(e => [e.attributes?.displayName, e.attributes?.delivery, e.evidence[0]?.line]),
		[["请求入队", "steering", 3], ["待处理请求减少", "steering", 4]]);
	assert.deepEqual(trace.entities[3]!.attributes?.buttons, ["允许", "取消"]);
	assert.match(trace.entities[3]!.evidence[0]!.raw!, /private-value/);
	assert.doesNotMatch(JSON.stringify(trace), /private-input/);
});

test("提问工具的唯一标识可补充子代理归属，重复标识或跨代理冲突均不转交", async () => {
	const agent = { kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "a" };
	const card = { kind: "toolInvocationSerialized", toolId: "vscode_askQuestions", toolCallId: "ask", subAgentInvocationId: "a" };
	const question = { kind: "questionCarousel", resolveId: "ask", questions: [{ id: "one", title: "确认" }] };
	const requests = [[agent, card, question], [agent, card, card, question], [agent, card, { ...question, subAgentInvocationId: "b" }]]
		.map((response, i) => ({ requestId: "r" + i, response }));
	const trace = await replay([{ kind: 0, v: { requests } }]);
	const items = trace.entities.filter(e => e.kind === "copilot.questionCarousel");
	assert.equal(items[0]!.actor, trace.entities.find(e => e.kind === "agent")!.id);
	assert.deepEqual(items.slice(1).map(item => item.actor), ["Copilot", "Copilot"]);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.copilot.record.references").length, 1);
	assert.equal(caption(plugin, items[0]!.evidence[1]?.label), "子代理归属 · 提问工具");
});

test("摘要耗时与本轮完成时刻分开，窗口读数和完整请求用量各自标明覆盖范围", async () => {
	const requests = [
		{ timestamp: 10, modelState: { value: 1, completedAt: 42 }, contextUsage: { currentTokens: 143, tokenLimit: 2048 },
			modelTotals: [{ inputTokens: 100, outputTokens: 25 }, { inputTokens: 20, outputTokens: 3 }],
			result: { metadata: { summaries: [{ text: "核实 token=private-key", durationMs: 23, outcome: "success",
				contextLengthBefore: 1600, usage: { total_tokens: 777 } }] } } },
		{ modelState: { value: 1, completedAt: 90 }, modelTotals: [{ inputTokens: 40 }], completionTokens: 11,
			result: { isPrivate: true, metadata: { summary: "private-summary" } } }
	];
	const trace = await replay([{ kind: 0, v: { requests } }]);
	const turns = trace.entities.filter(row => row.kind === "turn");
	assert.deepEqual(turns.map(row => row.attributes?.includesSubagents), [true, undefined]);
	assert.deepEqual([turns[0]?.attributes?.contextLimit, turns[0]?.attributes?.contextQuality], [2048, "measured"]);
	assert.deepEqual(trace.measurements.filter(m => m.subject === turns[0]?.id).map(m => [m.metric, m.value, m.at?.ms]),
		[["context.tokens", 143, 42], ["tokens.input", 120, 42], ["tokens.output", 28, 42]]);
	assert.ok(trace.measurements.filter(m => m.subject === turns[1]?.id).every(m => m.at === undefined));
	const [summary, hidden] = trace.entities.filter(row => row.kind === "compaction");
	assert.deepEqual([summary?.attributes?.compactionStage, summary?.duration, summary?.start, summary?.end, summary?.status],
		["duration", 23, undefined, undefined, "success"]);
	assert.deepEqual([summary?.attributes?.contextBefore, summary?.attributes?.contextAfter, summary?.attributes?.retainedCount],
		[1600, undefined, undefined]);
	assert.deepEqual([summary?.attributes?.summaryState, summary?.text, hidden?.attributes?.summaryState, hidden?.text],
		["masked", "核实 token=〔内容已遮盖〕", "masked", undefined]);
	assert.doesNotMatch(JSON.stringify(trace), /private-key|private-summary/);
});

test("同轮摘要仅在正文、用量和耗时均相同的情况下标记疑似副本，保留全部位置", async () => {
	const first = { toolCallRoundId: "round", text: "private-body", usage: { total_tokens: 100 }, durationMs: 500 };
	const summaries = [{ ...first, outcome: "success", source: "background" }, first, { ...first, text: "private-new" }];
	const requests = [{ result: { metadata: { toolCallRounds: [{ id: "round" }] } } }, { result: { metadata: { summaries } } }];
	const trace = await replay([{ kind: 0, v: { requests } }]);
	const items = trace.entities.filter(e => e.kind === "compaction");
	assert.deepEqual(items.map(e => e.attributes?.preview), ["后台 · 成功", "疑似重复记录", "private-new"]);
	assert.deepEqual(items.map(e => previews(e)?.map(ref => ref.key)), [
		["background", "success"], ["possibleDuplicate"], undefined,
	]);
	assert.equal(JSON.parse(items[0]!.evidence[0]!.raw!).durationMs, 500);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.copilot.record.summarizes").length, 3);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.copilot.record.references" && r.confidence === "inferred").length, 1);
	assert.deepEqual(items.map(item => item.text), ["private-body", "private-body", "private-new"]);
});

test("轮次上限确认后的下一请求可承接末轮卡片，计时证据跟随实际卡片", async () => {
	const prompt = { kind: "confirmation", data: { copilotRequestedRoundLimit: 75 }, buttons: ["继续", "停止"] };
	const tool = { name: "read_file", id: "read__vscode-0", arguments: JSON.stringify({ filePath: "price.ts" }) };
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", startedAt: 100, completedAt: 150 };
	const metadata = { sessionId: "session", toolCallRounds: [{ toolCalls: [tool] }] };
	const first = { requestId: "r1", result: { metadata }, response: [prompt] };
	const next = { requestId: "r2", confirmation: "继续", result: { metadata: { sessionId: "session" } }, response: [card] };
	const trace = await replay([
		{ kind: 0, v: { requests: [first] } },
		{ kind: 2, k: ["requests"], v: [next] },
	]);
	const proposal = trace.entities.find(e => e.kind === "copilot.toolCall")!;
	const target = trace.entities.find(e => e.kind === "tool")!;
	const confirmation = trace.entities.find(e => e.kind === "copilot.confirmation")!;
	assert.equal(confirmation.attributes?.matchedButton, 1);
	assert.equal(confirmation.evidence[1]?.pointer, "/v/0/confirmation");
	assert.equal(proposal.attributes?.timingEntity, undefined);
	assert.equal(proposal.attributes?.path, "price.ts");
	assert.equal(target.evidence.at(-1)?.pointer, "/v/0/response/0");
	assert.deepEqual([target.start, target.end, target.attributes?.path], [100, 150, undefined]);
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.copilot.record.observes"),
		[{ from: { type: "entity", id: target.id }, to: { type: "entity", id: proposal.id },
			kind: "plugin.copilot.record.observes", confidence: "inferred", basis: "source.record", evidence: [] }]);
	assert.equal(trace.diagnostics.length, 0);

	// 缺少确认、会话不符、调用被复用或属于子流时，禁止沿用上一请求的参数
	for (const replacement of [
		{ ...next, confirmation: undefined }, { ...next, confirmation: "其他" },
		{ ...next, result: { metadata: { sessionId: "another" } } },
		{ ...next, result: { metadata } }, { ...next, response: [{ ...card, subAgentInvocationId: "child" }] },
	]) {
		const other = await replay([{ kind: 0, v: { requests: [first, replacement] } }]);
		const original = other.entities.find(e => e.kind === "copilot.toolCall")!;
		assert.equal(original.attributes?.timingEntity, undefined);
		assert.equal(other.relations.some(r => r.kind === "plugin.copilot.record.observes" && r.to.id === original.id), false);
	}
});

test("仅按最终请求报告文件事件，重试次数只属于所在模型轮次", async () => {
	const uri = "file:///d%3A/books/demo.ts";
	const toolCallRounds = [0, 3, -1, 1.5, "2"].map((toolInputRetry, i) => ({ id: "round-" + i, toolInputRetry, timestamp: 100 + i }));
	const trace = await replay([
		{ kind: 0, v: { requests: [{ requestId: "old", editedFileEvents: [{ uri: "private-old", eventKind: 1 }] }] } },
		{ kind: 2, k: ["requests"], i: 0, v: [{ requestId: "new", message: { text: "继续" },
			editedFileEvents: [{ uri, eventKind: 1, payload: "private-body" }, { uri: uri + "?token=private-key", eventKind: 9 }] }] },
		{ kind: 1, k: ["requests", 0, "result"], v: { metadata: { toolCallRounds } } },
	]);
	const events = trace.entities.filter(e => e.kind === "copilot.editedFileEvents");
	assert.deepEqual(events.map(e => [e.attributes?.requestId, e.attributes?.eventKind, e.attributes?.path]),
		[["new", 1, "file:///d:/books/demo.ts"], ["new", 9, undefined]]);
	assert.ok(events.every(e => e.attributes?.reviewStatus === undefined && e.status === undefined));
	assert.equal(events[1]?.evidence[0]?.pointer, "/v/0/editedFileEvents/1");

	// 一条轮次内的三次重试没有各自的时间或调用标识，不能重复生成三个工具执行
	const retries = trace.entities.filter(e => e.kind === "copilot.toolInputRetry");
	assert.equal(retries.length, 1);
	const retry = retries[0]!;
	assert.equal(retry.attributes?.toolInputRetry, 3);
	assert.equal(retry.start, undefined);
	assert.equal(retry.evidence[0]?.pointer, "/v/metadata/toolCallRounds/1/toolInputRetry");
	assert.ok(trace.relations.some(r => r.from.id === trace.entities.find(e => e.kind === "model" && e.attributes?.roundId === "round-1")?.id
		&& r.to.id === retry.id && r.kind === "contains"));
	assert.equal(trace.measurements.length, 0);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
});

/** 拆分式整文件缩短，先覆盖新内容再从紧邻行首删至原末行之后 */
const replacements = [
	{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 1 }, text: "新\n" },
	{ range: { startLineNumber: 3, startColumn: 1, endLineNumber: 5, endColumn: 1 }, text: "" },
];
const original = "甲\r\n乙\r\n丙\r\n";

test("整文件缩短兼容末行之后的删除终点，拒绝空隙、重叠和额外越界", () => {
	assert.equal(applyText(original, replacements), "新\n");
	const first = replacements[0]!;
	const last = replacements[1]!;
	for (const range of [{ startLineNumber: 2 }, { startLineNumber: 4 }, { endLineNumber: 6 }, { endColumn: 2 }]) {
		assert.equal(applyText(original, [first, { ...last, range: { ...last.range, ...range } }]), undefined);
	}
	assert.equal(applyText(original, [first, { ...last, text: "额外内容" }]), undefined);
	assert.equal(applyText(original, [last]), undefined);
});

const requestId = "r";
const uri = "file:///d%3A/books/demo.ts";
const group = { kind: "textEditGroup", uri, edits: [replacements, []], done: true };
const response = [{ kind: "undoStop", id: "before" }, { kind: "codeblockUri", isEdit: true, uri }, group, { kind: "undoStop", id: "after" }];
const operation = { requestId, uri: { scheme: "file", path: "/d:/books/demo.ts" }, type: "textEdit", edits: replacements, epoch: 3 };
const timeline = {
	fileBaselines: [["base", { requestId, uri, content: original, epoch: 2 }]], operations: [operation], currentEpoch: 5,
	checkpoints: [
		{ requestId, epoch: 1, undoStopId: "before", checkpointId: "cp-1" },
		{ requestId, epoch: 4, undoStopId: "after", checkpointId: "cp-2" },
	],
};

test("工作台编辑先按未替换的原始列号回放，发布前再逐版本替换敏感值", async () => {
	// 故意让凭据长于占位符，替换时机不正确会使后面的列号越界
	const content = "password=HIDDEN_LONG_SECRET mode=dev";
	const range = { startLineNumber: 1, startColumn: content.indexOf("dev") + 1, endLineNumber: 1, endColumn: content.length + 1 };
	const trace = await replay([{ kind: 0, v: { requests: [{ requestId }] } }], {
		fileBaselines: [["base", { requestId, uri, content, epoch: 1 }]],
		operations: [{ requestId, uri, type: "textEdit", epoch: 2, edits: [{ range, text: "prod" }] }],
	});
	assert.equal(trace.revisions[1]!.before, "password=〔内容已遮盖〕 mode=dev");
	assert.equal(trace.revisions[1]!.after, "password=〔内容已遮盖〕 mode=prod");
	assert.doesNotMatch(JSON.stringify(trace), /HIDDEN_LONG_SECRET/);
});

test("按同请求、同文件、同修改核对撤销点，后续点保留时序含义", async () => {
	const trace = await replay([{ kind: 0, v: { requests: [{ requestId, response }] } }], timeline);
	const edit = trace.entities.find(e => e.attributes?.sourceType === "textEdit")!;
	const source = trace.entities.find(e => e.kind === "copilot.textEditGroup")!;
	const next = trace.entities.find(e => e.attributes?.checkpointId === "cp-2")!;
	assert.equal(trace.revisions[0]?.after, original);
	assert.equal(trace.revisions[1]?.after, "新\n");
	assert.equal(trace.revisions[1]?.checkpoint, "cp-1");
	assert.equal(edit.attributes?.undoCheckpointId, "cp-1");
	assert.equal(edit.attributes?.nextCheckpointId, "cp-2");
	assert.equal(source.attributes?.undoStopId, "before");
	assert.ok(trace.relations.some(r => r.from.id === source.id && r.to.id === edit.id && r.kind === "plugin.copilot.record.observes"));
	assert.ok(trace.relations.some(r => r.from.id === edit.id && r.to.id === next.id && r.kind === "plugin.copilot.record.precedes"));

	// 推断出的检查点和编辑数量不能冒充原始响应或操作字段
	assert.doesNotMatch(source.evidence[0]!.raw!, /editCount|editGroups|undoStopId/);
	assert.doesNotMatch(edit.evidence[0]!.raw!, /undoCheckpointId|nextCheckpointId/);
	assert.deepEqual(projected({ done: true, callEntity: "c", timingEntity: "t" }), { done: true });
});

test("多个编辑组争用操作、多个操作吻合同组或请求不同均不补配", async () => {
	for (const [groups, operations] of [
		[[...response, group], [operation]], [response, [operation, { ...operation, epoch: 6 }]],
		[response, [{ ...operation, requestId: "other" }]], [response, [{ ...operation, edits: replacements.slice(0, 1) }]],
	] as const) {
		const trace = await replay([{ kind: 0, v: { requests: [{ requestId, response: groups }] } }], { ...timeline, operations });
		assert.ok(trace.entities.every(e => !e.attributes?.undoCheckpointId));
		assert.ok(trace.relations.every(r => r.kind !== "plugin.copilot.record.observes"));
		assert.ok(trace.revisions.every(r => r.checkpoint === undefined));
	}
});

test("重复的撤销检查点不按顺序补配，仍保留编辑组与后续点的独立证据", async () => {
	const checkpoints = [...timeline.checkpoints, { requestId, epoch: 2, undoStopId: "before", checkpointId: "cp-copy" }];
	const trace = await replay([{ kind: 0, v: { requests: [{ requestId, response }] } }], { ...timeline, checkpoints });
	const edit = trace.entities.find(e => e.attributes?.sourceType === "textEdit")!;
	assert.equal(trace.revisions.find(row => row.entity === edit.id)?.checkpoint, undefined);
	assert.equal(edit.attributes?.undoCheckpointId, undefined);
	assert.equal(edit.attributes?.nextCheckpointId, "cp-2");
	assert.ok(trace.relations.some(r => r.to.id === edit.id && r.kind === "plugin.copilot.record.observes"));
	assert.equal(trace.diagnostics.filter(d => caption(plugin, d.message).includes("不唯一")).length, 2);
});
