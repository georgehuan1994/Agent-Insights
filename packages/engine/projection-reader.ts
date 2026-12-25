import { snapshotSchema } from "./protocol.js";
import { ContractError, type IEntityV2, type ISnapshotTables, type TFact } from "@agent-insights/sdk";
import type { IIdentityGraph } from "./identity-v3.js";
import type { IProjection } from "./projection.js";
import type { IQueryDatabase } from "./snapshot-reader.js";

/**
 * 只装载发布时已经核验的规范图，不在读取、筛选或翻页后重新推断身份
 * @param db 当前快照的只读 SQLite 连接
 * @returns 单独测试的行索引没有操作图，正式快照的协议必须匹配
 */
export function readProjection(db: IQueryDatabase): IProjection | undefined {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_v2'").get()) return;
	const header = db.prepare("SELECT source FROM snapshot_v2 WHERE schema=?").get(snapshotSchema);
	if (!header) throw new ContractError("snapshot.version");
	const query = db.prepare("SELECT body FROM records_v2 WHERE collection=? ORDER BY n");
	const detail = db.prepare("SELECT body FROM records_v2 WHERE collection='facts' AND n=?");

	/**
	 * 按发布顺序恢复一个集合，保留事实规范组内的代表次序
	 * @param name 由宿主指定的协议表
	 */
	function rows<K extends keyof ISnapshotTables>(name: K): ISnapshotTables[K][] {
		const items: ISnapshotTables[K][] = [];
		const table = name === "entities" ? "carriers" :
			["revisions", "measurements", "diagnostics"].includes(name) ? "graph." + name : name;
		for (const row of query.iterate(table)) items.push(JSON.parse(String(row.body)));
		return items;
	}
	const trace = { entities: rows("entities"), actors: rows("actors"), artifacts: rows("artifacts"), revisions: rows("revisions"),
		measurements: rows("measurements"), diagnostics: rows("diagnostics"), references: rows("references"), relations: rows("relations") };
	const graph: IIdentityGraph = { facts: new Map(), canonical: new Map(), messages: new Map(), relations: rows("links"),
		unresolved: rows("unresolved"), diagnostics: rows("issues") };
	const entities = new Map<string, IEntityV2>();
	const local = new Map<string, TFact>();
	const owners = new Map<string, string>();

	// 发布端按相同的载体和事实顺序写入 facts，统计无需触碰长输出和原文证据
	let ordinal = 0;
	for (const row of trace.entities) for (const fact of row.facts ?? []) {
		const n = ordinal++;
		if (fact.action) Object.defineProperty(fact.action, "input", {
			enumerable: true,

			/** 仅在带输入条件的操作查询中读取已遮盖的参数 */
			get() { return JSON.parse(String(detail.get(n)!.body)).action.input; },
		});
		if ("result" in fact && fact.result) Object.defineProperty(fact.result, "output", {
			enumerable: true,

			/** 仅在带输出条件的操作查询中读取已遮盖的结果 */
			get() { return JSON.parse(String(detail.get(n)!.body)).result.output; },
		});

		entities.set(fact.id, row);
		local.set(fact.id, fact);
	}
	for (const item of rows("identities")) {
		if (item.type === "entity") graph.messages.set(item.id, item.canonical);
		else {
			graph.canonical.set(item.id, item.canonical);
			owners.set(item.id, item.operation!);
			const facts = graph.facts.get(item.canonical) ?? [];
			facts.push(local.get(item.id)!);
			graph.facts.set(item.canonical, facts);
		}
	}
	const operations = rows("operations");
	const requests = new Map(operations.flatMap(operation => operation.responses.map(row => [row.fact, row] as const)));
	const sources = new Map(trace.entities.map(row => [row.id, String(header.source)]));
	return { trace, graph, entities, owners, operations, requests, sources };
}
