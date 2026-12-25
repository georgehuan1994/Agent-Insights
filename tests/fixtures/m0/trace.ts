import type { IEntity, IRelation } from "@agent-insights/sdk";
import { emptyTrace } from "@agent-insights/testing";

/** 省略公共定位字段的合成 SDK 实体，测试可显式覆盖时点或证据 */
type TSample = Pick<IEntity, "id" | "kind"> & Partial<IEntity>;

/**
 * 在现有 SDK 层表达没有可靠原生样本的边界，原始行序与批次到达次序可以不同
 * @param rows 每项为一个独立来源记录，默认按输入顺序生成序号与物理行号
 * @param relations 现有 SDK 能保留的关系，未声明的关联一律不推测
 */
export function sampleTrace(rows: TSample[], relations: IRelation[] = []) {
	const trace = emptyTrace();
	trace.entities = rows.map((row, sequence) => ({
		type: "event", sequence, title: row.kind,
		evidence: [{ path: "sample.jsonl", line: sequence + 1, raw: JSON.stringify(row) }],
		...row,
	}));
	trace.relations = relations;
	return trace;
}

/**
 * 给出已知来源关系，便于区分声明、投影和筛选三个阶段
 * @param from 起点实体 ID
 * @param to 终点实体 ID
 * @param kind 关系类型，默认采用包含关系
 * @param confidence 依据等级，候选关联必须显式标为推断
 */
export function link(from: string, to: string, kind = "contains", confidence: IRelation["confidence"] = "confirmed"): IRelation {
	return { from, to, kind, confidence };
}

/**
 * 同一请求同时拥有多个返回记录，正文、回执身份与终态各自独立
 * @param conflict 是否提供两个互相矛盾的终态，默认构造分片和重复交付
 */
export function receiptTrace(conflict: boolean) {
	const parts: TSample[] = conflict ? [
		{ id: "yes", kind: "tool.result", outcome: "success", attributes: { final: true, output: "accepted" } },
		{ id: "no", kind: "tool.result", outcome: "failed", attributes: { final: true, output: "rejected" } },
	] : [
		{ id: "first", kind: "tool.result", attributes: { part: 0, output: "part-a" } },
		{ id: "second", kind: "tool.result", attributes: { part: 1, output: "part-b" } },
		{ id: "end", kind: "tool.result", attributes: { part: 2, final: true, output: "done" } },
		{ id: "copy", kind: "tool.result", attributes: { part: 2, final: true, output: "done" } },
	];

	// 重复送达使用相同的业务键和不同的记录 ID，不能因文本相同就去重
	const rows = parts.map((item, index) => ({
		...item, start: 10 + index, keys: [{ namespace: "demo.receipt", scope: "request", value: item.id === "copy" ? "end" : item.id }],
	}));
	return sampleTrace([{ id: "request", kind: "tool", start: 0, attributes: { input: "demo" } }, ...rows],
		rows.map(item => link(item.id, "request", "respondsTo")));
}

/**
 * 将一次脚本提交与两次具备独立身份的命令执行关联
 * @param nested 是否还提供两个明确的子请求
 */
export function scriptTrace(nested: boolean) {
	const rows: TSample[] = [{ id: "script", kind: "tool", title: "exec" }];
	const edges: IRelation[] = [];
	for (const id of ["left", "right"]) {
		const request = nested ? id + "-request" : "script";
		if (nested) {
			rows.push({ id: request, kind: "tool", attributes: { input: id } });
			edges.push(link("script", request));
		}
		rows.push({ id, kind: "command", attributes: { command: "demo " + id } });
		edges.push(link(id, request, "executes"));
	}
	return sampleTrace(rows, edges);
}

/** G11 的两条有效前缀、失效尾段、跨流副本、当前提交和子代理各自保留原始定位 */
export function historyTrace() {
	const history = [
		["a", "current", "a"], ["b", "current", "b"], ["old", "superseded", "old"],
		["copy-a", "inherited", "a"], ["copy-b", "inherited", "b"],
		["new", "current", "new"], ["child", "current", "child"],
	] as const;
	const trace = sampleTrace(history.map(([id, range, origin]) => ({
		id, actor: id === "child" ? "child-agent" : "main", kind: "tool", attributes: { history: range, origin },
	})), [link("new", "child", "delegates")]);
	trace.actors = [{ id: "main", name: "Main" }, { id: "child-agent", name: "Child", role: "subagent" }];
	trace.artifacts = [{ id: "file", path: "src/demo.ts" }];

	// 每次请求对应一个修订与一个增量，任何范围混用都能从数量差看出
	for (const [id] of history) {
		trace.revisions.push({ id: "rev-" + id, artifact: "file", entity: id, after: id });
		trace.measurements.push({ metric: "work", subject: id, value: 1, unit: "item", scope: "session", mode: "delta" });
	}
	return trace;
}
