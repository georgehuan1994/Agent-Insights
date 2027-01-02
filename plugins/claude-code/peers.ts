import { localized } from "./translations.js";
import { createHash } from "node:crypto";
import type { IEntity, ITraceBatch } from "@agent-insights/sdk";
import { toolName, taskKey } from "./activity.js";

// 只在本次回放中对照协作正文，临时摘要不写入追踪和检索索引
const fingerprints = new WeakMap<IEntity, string>();
const header = "The coordinator sent a message while you were working:\n";
const footer = "\n\nAddress this before completing your current task.";

/**
 * 从发送参数或明确标注来源的交付记录提取临时比对依据
 * @param entity 发送工具、队列附件或直接交付的上下文
 * @param record 工具声明块、附件对象或内部消息原行
 */
export function rememberPeer(entity: IEntity, record: any) {
	let body: unknown;
	if (entity.kind === "tool") body = record.input?.message;
	else if (record.origin?.kind === "peer" && !record.origin.handback) body = record.origin.body;
	else if (record.origin?.kind === "coordinator") {
		// 协调者直达消息带固定包装，仅整段匹配时移除，普通正文中的同文片段不足以建立关联
		if (entity.kind === "context") {
			const content = record.message?.content;
			if (!record.isMeta || typeof content !== "string" || !content.startsWith(header) || !content.endsWith(footer)) return;
			body = content.slice(header.length, -footer.length);
		} else body = record.prompt;
	}
	if (typeof body === "string" && body.trim()) fingerprints.set(entity, createHash("sha256").update(body).digest("hex"));
}

/**
 * 以发送方、接收方和完整内容组成交付键，同键重复出现时保留歧义
 * @param index 发送请求或接收记录的候选索引
 * @param item 当前协作活动
 * @param sender 已核验的发送执行流
 * @param target 已核验的接收执行流
 */
function remember(index: Map<string, IEntity | null>, item: IEntity, sender: string, target: string) {
	const digest = fingerprints.get(item);
	if (!digest) return;
	const key = JSON.stringify([sender, target, digest]);
	index.set(key, index.has(key) ? null : item);
}

/**
 * 提取协作消息中明确记录的对端标识，不使用正文、昵称或上级角色别名
 * @param item 代理发送请求、队列交付或直接交付的同伴消息
 */
function peerId(item: IEntity) {
	const attrs = item.attributes;
	if (!attrs) return;
	if (item.kind === "tool" && toolName(item) === "SendMessage") {
		// 同时存在的接收方字段必须一致，不能用其中一个覆盖冲突或无效的另一个
		const input = attrs.input as Record<string, unknown> | undefined;
		if (input?.type !== "message" || (input.recipient !== undefined && input.to !== undefined && input.recipient !== input.to)) return;
		return taskKey(input.recipient ?? input.to);
	}

	// 仅允许客户端标记为同伴交付的两种记录，不将人工输入中的任务编号解释为发送方
	const queued = item.kind === "claude.attachment" && attrs.sourceType === "queued_command" && !attrs.humanTurn;
	const direct = item.kind === "context" && attrs.sourceType === "user";
	if ((queued || direct) && attrs.origin === "peer") return taskKey(attrs.senderTaskId);
}

/**
 * 为已核实派发关系的协作消息关联对端代理，引用只表示消息目标或来源，不推断对方已读
 * @param trace 同一主会话及子代理的活动和关系
 * @param parents 已核实的子代理标识到上级执行流标识的映射
 */
export function linkPeers(trace: Required<ITraceBatch>, parents: Map<string, string>) {
	if (!parents.size) return;
	const main = trace.entities.find(item => item.kind === "session")?.id;
	const successes = new Set(trace.entities.filter(item => item.kind === "tool.result" && item.status === "success")
		.map(item => item.attributes?.callEntity));
	const sent = new Map<string, IEntity | null>();
	const received = new Map<string, IEntity | null>();
	for (const item of trace.entities) {
		const actor = item.actor;
		const peer = peerId(item);
		if (!actor) continue;
		const owner = parents.get(actor);

		// main 只是角色别名，仅允许主会话的直接子代理使用，必须另有唯一交付记录才能反查调用
		if (main && owner === main && item.kind === "tool" && peer === "main") {
			if (successes.has(item.id)) remember(sent, item, actor, main);
			continue;
		}
		if (main && owner === main && item.attributes?.origin === "coordinator" && !item.attributes.humanTurn) {
			remember(received, item, main, actor);
			continue;
		}
		if (!peer || actor === peer) continue;

		// 对端必须是已核实的代理，限于直接上下级或同一上级派发的同伴
		const parent = parents.get(peer);
		if (!parent) continue;
		if (parent !== actor && owner !== peer && owner !== parent) continue;
		trace.relations.push({ from: { type: "entity", id: item.id }, to: { type: "entity", id: peer },
			kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		if (item.kind !== "tool") remember(received, item, peer, actor);
		else if (successes.has(item.id)) remember(sent, item, actor, peer);
	}

	// 异步日志按流读取，不能按读取顺序推断收发先后，遇到时间倒置或重复候选时不补配
	for (const [key, delivery] of received) {
		const call = sent.get(key);
		if (!call || !delivery || call.start !== undefined && delivery.start !== undefined && call.start > delivery.start) continue;
		trace.relations.push({ from: { type: "entity", id: delivery.id }, to: { type: "entity", id: call.id },
			kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		delivery.attributes!.callEntity = call.id;
		call.attributes!.deliveryEntity = delivery.id;
		Object.assign(call.attributes!, localized("explanation", "senderRecipientAndDeliveredMessageMatch"));
	}
}
