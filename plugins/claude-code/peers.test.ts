import assert from "node:assert/strict";
import { test } from "node:test";
import type { IEntity, ITraceBatch } from "@agent-insights/sdk";
import { linkPeers, rememberPeer } from "./peers.js";

/**
 * 构造主会话、两名同级代理和一名下级代理，所有派发关系已在上游确认
 * @param events 待核验的协作活动
 */
function links(events: IEntity[]) {
	const parents = new Map([["a", "main"], ["b", "main"], ["c", "b"]]);
	const actors = ["main", ...parents.keys()].map((id, sequence): IEntity => ({
		id, actor: id, type: "event", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "相同的显示名" }, kind: id === "main" ? "session" : "agent", sequence, evidence: []
	}));
	const trace: Required<ITraceBatch> = { actors: [], references: [], entities: [...actors, ...events], relations: [],
		artifacts: [], revisions: [], diagnostics: [], measurements: [] };
	linkPeers(trace, parents);
	assert.ok(trace.relations.every(r => r.kind === "plugin.claude.record.references" && r.confidence === "confirmed"));
	return trace.relations.map(r => [r.from.id, r.to.id]);
}

/**
 * 构造指定执行流发出的消息请求，正文故意提及另一名代理
 * @param id 活动标识
 * @param actor 发起请求的执行流
 * @param fields 接收方、请求类别等原生参数
 */
function send(id: string, actor: string, fields: Record<string, unknown>): IEntity {
	return { id, actor, type: "span", kind: "tool", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "SendMessage" }, sequence: 5, evidence: [],
		attributes: { input: { type: "message", message: "询问 b", ...fields } } };
}

test("队列消息、直接交付与发送工具仅引用已核实的对端，主线和子流可双向协作", () => {
	const queued: IEntity = { id: "queue", actor: "main", type: "event", kind: "claude.attachment", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "排队同伴消息" },
		sequence: 4, evidence: [], attributes: { sourceType: "queued_command", origin: "peer", senderTaskId: "a" } };
	const direct: IEntity = { ...queued, id: "direct", kind: "context", actor: "a",
		attributes: { sourceType: "user", origin: "peer", senderTaskId: "b" } };
	const request = send("child", "main", { recipient: "a", to: "a" });
	assert.deepEqual(links([queued, direct, request, send("sibling", "a", { to: "b" }), send("parent", "c", { recipient: "b" })]),
		[["queue", "a"], ["direct", "b"], ["child", "a"], ["sibling", "b"], ["parent", "b"]]);
	assert.equal(request.status, undefined);
});

test("接收方矛盾、角色别名、未确认的派发、跨级和同名代理不产生猜测关系", () => {
	const queued: IEntity = { id: "queue", actor: "main", type: "event", kind: "claude.attachment", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "队列" },
		sequence: 4, evidence: [], attributes: { sourceType: "queued_command", origin: "peer", senderTaskId: "a" } };
	assert.deepEqual(links([
		send("conflict", "main", { recipient: "a", to: "b" }), send("role", "a", { to: "parent" }),
		send("unknown", "main", { to: "missing" }), send("self", "a", { to: "a" }),
		send("cross", "a", { to: "c" }), send("indirect", "main", { to: "c" }),
		send("name", "main", { recipient: "相同的显示名" }), send("body", "main", {}),
		send("other", "main", { type: "broadcast", to: "a" }),
		{ ...queued, attributes: { ...queued.attributes, humanTurn: true } },
		{ ...queued, id: "notice", attributes: { ...queued.attributes, origin: "task-notification" } },
		{ ...queued, id: "human", kind: "message.user" }
	]), []);
});

test("双向消息按派发、收发双方与完整内容唯一核对，交付记录可回到原调用", () => {
	const call = send("go", "main", { recipient: "a" });
	const reply = send("return", "a", { recipient: "main" });
	const receipts: IEntity[] = [call, reply].map(row => ({ ...row, id: row.id + "/response",
		kind: "tool.result", status: "success", attributes: { callEntity: row.id } }));
	const direct: IEntity = { id: "direct", actor: "a", type: "event", kind: "context", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "协调者消息" },
		sequence: 4, evidence: [], attributes: { sourceType: "user", origin: "coordinator" } };
	const queued: IEntity = { ...direct, id: "queue", actor: "main", kind: "claude.attachment",
		attributes: { sourceType: "queued_command", origin: "peer", senderTaskId: "a" } };

	// 直接交付带客户端固定包装，排队返回则有独立的原始正文字段
	rememberPeer(call, { input: { message: "仅本次核对" } });
	rememberPeer(direct, { isMeta: true, origin: { kind: "coordinator" }, message: {
		content: "The coordinator sent a message while you were working:\n仅本次核对\n\nAddress this before completing your current task."
	} });
	rememberPeer(reply, { input: { message: "已经核对" } });
	rememberPeer(queued, { origin: { kind: "peer", body: "已经核对" } });
	const relations = links([queued, call, direct, reply, ...receipts]);
	assert.deepEqual(relations, [["queue", "a"], ["go", "a"], ["queue", "return"], ["direct", "go"]]);
	assert.equal(call.attributes?.deliveryEntity, direct.id);
	assert.equal(direct.attributes?.callEntity, call.id);
	assert.equal(queued.attributes?.callEntity, reply.id);
	assert.doesNotMatch(JSON.stringify([queued, direct, call, reply]), /仅本次核对|已经核对/);
});

test("同文多发、重复交付、时序冲突、交回工作或失败发送都不能按正文猜测交付", () => {
	const call = send("go", "a", { recipient: "main" });
	call.status = "success";
	call.start = 10;
	rememberPeer(call, { input: { message: "库存" } });
	const queued: IEntity = { id: "queue", actor: "main", kind: "claude.attachment", type: "event", scope: { stream: "main", segment: "main", history: "current" }, label: { raw: "同伴消息" },
		sequence: 4, evidence: [], attributes: { sourceType: "queued_command", origin: "peer", senderTaskId: "a" } };
	const other = { ...queued, id: "other" };
	const repeat = { ...call, id: "repeat" };
	for (const event of [queued, other]) rememberPeer(event, { origin: { kind: "peer", body: "库存" } });
	rememberPeer(repeat, { input: { message: "库存" } });
	assert.equal(links([call, repeat, queued]).length, 1);
	assert.equal(links([call, queued, other]).length, 2);
	queued.start = 9;
	assert.equal(links([call, queued]).length, 1);
	queued.start = 11;
	call.status = "failed";
	assert.equal(links([call, queued]).length, 1);
	const handback = { ...queued, id: "handback" };
	rememberPeer(handback, { origin: { kind: "peer", handback: true, body: "库存" } });
	assert.equal(links([repeat, handback]).length, 1);
	assert.equal(queued.attributes?.callEntity, undefined);
});
