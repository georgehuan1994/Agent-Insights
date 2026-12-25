import assert from "node:assert/strict";
import { test } from "node:test";
import type { IRow, IRowEndpoint } from "../packages/engine/protocol.js";
import { compactLines } from "../apps/workbench/chat-lines.js";
import { messageLabel } from "../apps/workbench/conversation.js";
import { containsEvent, eventHit, expandableOperation, focusEvents, operationOutline, operationStep } from "../apps/workbench/event-search.js";
import { operationPoints, resultPoint } from "../apps/workbench/operation-members.js";

const none = new Set<string>();

/**
 * 构造第三方原始载体，测试只依赖投影确认的角色与归属
 * @param sequence 原始行号
 * @param facts 同行的多个独立事实
 */
function row(sequence: number, ...facts: IRowEndpoint[]): IRow {
	const id = "entity-" + sequence;
	return { id, kind: "unlisted.action", type: "event", title: id, anchor: "version", sequence,
		endpoints: facts.map(point => ({ ...point, entity: id })) };
}

/**
 * 组合紧凑端点，相同操作内的不同角色可以共用证据
 * @param role 事实承担的作用
 * @param fact 本组唯一标识
 * @param fields 引擎核实的其他语义
 */
function point(role: IRowEndpoint["role"], fact: string, fields: Partial<IRowEndpoint> = {}): IRowEndpoint {
	return { role, fact, entity: "", operation: "op", canonical: fact, evidence: [0], anchor: false, ...fields };
}

test("M6 G06 轮询、尝试与结果归到同一行，主结果不被最后一份控制回执覆盖", () => {
	const call = row(1, point("invocation", "start", { anchor: true }));
	const job = row(2, point("execution", "process", { outcome: "failed" }));
	const ack = row(3, point("receipt", "accepted", { respondsTo: "start", terminal: true }));
	const poll = row(4, point("invocation", "poll"));
	const end = row(5, point("receipt", "done", { respondsTo: "poll", terminal: true }));
	const rows = [call, job, ack, poll, end];
	const view = compactLines(rows, none, none);
	assert.deepEqual(view.items, [call]);
	assert.equal(view.results.get(call.id), ack);
	assert.equal(view.owners.get(end.id), call.id);
	assert.equal(view.owners.get(job.id), call.id);
	const outline = operationOutline(rows, none, none);
	const hits = new Set([end.id]);
	const focused = focusEvents(outline, hits, new Map(), none, true);
	assert.equal(focused.length, 1);
	assert.equal(focused[0]?.result, ack);
	assert.ok(containsEvent(focused[0]!, poll.id));
	assert.ok(eventHit(focused[0]!, hits));
	assert.deepEqual(operationPoints(focused[0]!).map(entry => entry.point?.fact), ["start", "accepted", "process", "poll", "done"]);

	// 过滤后缺失锚点的成员保持独立，不能在当前页把轮询重新解释成主调用
	assert.deepEqual(compactLines(rows.slice(1), none, none).items, rows.slice(1));
});

test("M6 G03 冲突保留全部回执，G16 内联端点可选择同一载体上的不同证据", () => {
	const call = row(1, point("invocation", "a", { anchor: true, outcome: "conflict", conflict: true }));
	const ok = row(2, point("receipt", "ok", { respondsTo: "a", outcome: "success" }));
	const fail = row(3, point("receipt", "fail", { respondsTo: "a", outcome: "failed" }));
	const [conflict] = operationOutline([call, ok, fail], none, none);
	assert.equal(conflict?.result, undefined);
	assert.ok(expandableOperation(conflict!));
	assert.deepEqual(conflict?.members, [ok, fail]);
	assert.equal(operationStep(conflict!, ok.id, "ok", true).id, fail.id);

	// 保留独立证据下标，回执与影响在同一行也能分开点选
	const inline = row(4, point("invocation", "write", { anchor: true }),
		point("effect", "file", { evidence: [1] }), point("receipt", "sent", { respondsTo: "write", terminal: true, evidence: [2] }));
	const [item] = operationOutline([inline], none, none);
	assert.equal(item?.result, inline);
	assert.equal(resultPoint(item!)?.fact, "sent");
	assert.deepEqual(operationStep(item!, inline.id, undefined, true), { id: inline.id, fact: "sent", record: 2 });
	assert.deepEqual(operationStep(item!, inline.id, "sent", true), { id: inline.id, fact: "file", record: 1 });
	assert.deepEqual(operationStep(item!, inline.id, "file", false), { id: inline.id, fact: "sent", record: 2 });
});

test("M6 G08 推断仅改变展示归组，不传播模型结果，不从过滤后的局部唯一推断关系", () => {
	const proposal = row(1, point("proposal", "plan", { anchor: true }));
	const receipt = row(2, point("receipt", "reply", { respondsTo: "plan", terminal: true }));
	const observation = row(3, point("observation", "card", { operation: "host", anchor: true, inferredProposal: "plan" }));
	const rows = [proposal, receipt, observation];
	const grouped = compactLines(rows, none, none);
	assert.deepEqual(grouped.items, [observation]);
	assert.deepEqual(grouped.members.get(observation.id), [proposal, receipt]);
	assert.equal(grouped.results.size, 0);
	const separate = compactLines(rows, none, none, undefined, undefined, false);
	assert.deepEqual(separate.items, [proposal, observation]);
	assert.equal(separate.results.get(proposal.id), receipt);
	assert.equal(separate.results.get(observation.id), undefined);
	const ambiguous = row(4, point("observation", "third", { operation: "host", anchor: true, candidates: ["plan"] }));
	assert.deepEqual(compactLines([proposal, ambiguous], none, none).items, [proposal, ambiguous]);
});

test("M6 同一载体上的多项提议不能吸收其他操作，发言阶段和辅助分组仅依据插件声明", () => {
	const first = row(0, point("proposal", "a", { anchor: true }), point("proposal", "b", { anchor: true, operation: "other" }));
	const second = row(1, point("receipt", "r", { terminal: true, respondsTo: "a" }));
	assert.deepEqual(compactLines([first, second], none, none).items, [first, second]);
	const message: IRow = { ...row(2), message: { speaker: "assistant", stage: "unknown" }, attributes: { phase: "final_answer" } };
	assert.equal(messageLabel(message), "助手");
	const unclassified = { ...row(3), kind: "claude.record", attributes: { sourceType: "last-prompt" } };
	assert.deepEqual(compactLines([unclassified], none, none).items, [unclassified]);
	const auxiliary: IRow = { ...row(4), auxiliaryKind: "metadata", scope: { stream: "main", segment: "a", history: "current", turn: "t" } };
	const resumed: IRow = { ...row(5), auxiliaryKind: "metadata", scope: { ...auxiliary.scope!, turn: "new" } };
	const rows = [auxiliary, resumed];
	assert.equal(compactLines(rows, none, none).items.length, 2);
	assert.deepEqual(compactLines(rows, none, new Set([resumed.id])).items.at(-1), resumed);
});
