import assert from "node:assert/strict";
import type { IEntity, ITraceBatch } from "@agent-insights/sdk";

/**
 * 沿唯一的 respondsTo 关系取回该请求的原生返回块
 * @param trace 插件交付并经宿主核验的追踪
 * @param call 原生工具调用
 */
export function replyTo(trace: Required<ITraceBatch>, call: IEntity) {
	const request = call.facts?.find(fact => fact.role === "invocation");
	assert.ok(request);
	const links = trace.relations.filter(link => link.kind === "respondsTo" && link.to.id === request.id);
	assert.equal(links.length, 1);
	const row = trace.entities.find(item => item.facts?.some(fact => fact.id === links[0]!.from.id));
	assert.ok(row);
	return row;
}
