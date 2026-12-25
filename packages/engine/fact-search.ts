import type { IEntityV2, IOperation, TFact } from "@agent-insights/sdk";
import { groups, matchGroups, type IEndpoint } from "./operation-query.js";
import type { IProjection } from "./projection.js";
import type { IQueryDatabase } from "./snapshot-reader.js";
import type { ISearchTerm } from "./search.js";

/** 一个操作内的检索材料，只包含检索字段与证据坐标 */
interface IDocument {
	/** 全图已确认的联合条件范围 */
	groups: string[][];

	/** 默认历史中的局部事实与坐标 */
	rows: {
		/** 对应活动的零基有序行号 */
		n: number;

		/** 操作中的原始端点 */
		endpoint: IEndpoint;

		/** 检索所需的事实字段 */
		fact: TFact;

		/** 检索所需的载体信息 */
		entity: IEntityV2;
	}[];
}

/**
 * 对默认历史建立一份可分段扫描的查询投影，保留原生匹配值，去掉原文证据和实体正文
 * @param projection 当前版本的完整图
 * @param operation 规范阅读单元
 * @param points 该操作的全部可选端点
 * @param positions 有序实体在索引中的零基行号
 * @param local 已按局部 ID 登记的原始事实
 */
export function searchDocument(projection: IProjection, operation: IOperation, points: IEndpoint[],
	positions: Map<string, number>, local: Map<string, TFact>): IDocument {
	const rows: IDocument["rows"] = [];
	for (const endpoint of points) {
		const { id, kind, type, sequence, actor, evidence, scope } = projection.entities.get(endpoint.fact)!;
		if (scope.history !== "current") continue;
		const fact = local.get(endpoint.fact)!;
		rows.push({ n: positions.get(id)!, endpoint, fact, entity: { id, kind, type, sequence, actor, scope,
			evidence: evidence.map(({ root, path, resourceVersion, line, block }) => ({ root, path, resourceVersion, line, block })) } });
	}
	return { groups: groups(operation), rows };
}

/**
 * 每次只还原一组操作，允许在查询切换时立即丢弃部分命中
 * @param db 当前快照连接
 * @param terms 已解析的联合查询条件
 * @param pause 让出事件循环以接收新请求或取消
 * @param signal 原始查询的生命周期
 */
export async function searchDocuments(db: IQueryDatabase, terms: ISearchTerm[], pause: () => Promise<void>, signal?: AbortSignal) {
	const files = new Map<string, string>();
	for (const row of db.prepare("SELECT body FROM records_v2 WHERE collection='artifacts'").iterate()) {
		const item = JSON.parse(String(row.body));
		files.set(item.id, item.path);
	}
	const hits = new Map<number, IEndpoint[]>();
	const last = Number(db.prepare("SELECT max(n) AS n FROM search_v2").get()?.n ?? -1);
	const segment = db.prepare("SELECT body FROM search_v2 WHERE n>=? AND n<? ORDER BY n");
	for (let start = 0; start <= last; start += 128) {
		if (start) await pause();
		signal?.throwIfAborted();
		for (const row of segment.iterate(start, start + 128)) {
			const doc: IDocument = JSON.parse(String(row.body));
			const local = new Map(doc.rows.map(item => [item.fact.id, item.fact]));
			const entities = new Map(doc.rows.map(item => [item.fact.id, item.entity]));
			const { matched } = matchGroups(doc.groups, doc.rows.map(item => item.endpoint), local, entities, terms, files);
			for (const { endpoint, n } of doc.rows) {
				if (!matched.has(endpoint.canonical) || !endpoint.matches.length) continue;
				const endpoints = hits.get(n) ?? [];
				endpoints.push(endpoint);
				hits.set(n, endpoints);
			}
		}
	}
	return hits;
}
