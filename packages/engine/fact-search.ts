import type { IEntityV2, IOperation, TFact } from "@agent-insights/sdk";
import { groups, matchGroups, type IEndpoint } from "./operation-query.js";
import type { IProjection } from "./projection.js";
import type { IQueryDatabase } from "./snapshot-reader.js";
import type { ISearchTerm } from "./search.js";

/**
 * 只允许已声明可检索的短标量随操作投影复制，大字段与嵌套属性留在原始记录
 * @param attributes 当前载体的扩展属性
 * @param fields 插件声明可检索的字段 ID
 */
export function indexedFields(attributes: IEntityV2["attributes"], fields: readonly string[]) {
	if (!attributes || !fields.length) return;
	const values = fields.flatMap(id => {
		const value = attributes[id];
		return typeof value === "boolean" || typeof value === "number" || typeof value === "string" && value.length <= 256 ?
			[[id.toLowerCase(), value] as const] : [];
	});
	if (values.length) return Object.fromEntries(values);
}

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
 * @param fields 插件声明可检索的短标量字段
 */
export function searchDocument(projection: IProjection, operation: IOperation, points: IEndpoint[],
	positions: Map<string, number>, local: Map<string, TFact>, fields: readonly string[]): IDocument {
	const rows: IDocument["rows"] = [];
	for (const endpoint of points) {
		const { id, kind, type, sequence, actor, evidence, scope, attributes } = projection.entities.get(endpoint.fact)!;
		const fact = local.get(endpoint.fact)!;
		rows.push({ n: positions.get(id)!, endpoint, fact, entity: { id, kind, type, sequence, actor, scope,
			attributes: indexedFields(attributes, fields),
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
 * @param history 历史范围，缺省仅当前
 * @param actor 指定的参与者
 * @param executions 收集每个独立满足全部条件的尝试
 */
export async function searchDocuments(db: IQueryDatabase, terms: ISearchTerm[], pause: () => Promise<void>, signal?: AbortSignal,
	history = "current", actor?: string, executions?: Set<string>) {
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
			// 对已确认的联合条件先核验归属，不能混合不同历史段或不同参与者满足条件
			// 离线演示只发布当前分支并省略历史键，真实来源则必须在暂存时明确归属
			doc.rows = doc.rows.filter(({ entity }) => (history === "all" || (entity.scope?.history ?? "current") === history) && (!actor || actor === entity.actor));
			const local = new Map(doc.rows.map(item => [item.fact.id, item.fact]));
			const entities = new Map(doc.rows.map(item => [item.fact.id, item.entity]));
			const attempts = executions && new Set(doc.rows.filter(item => item.fact.role === "execution").map(item => item.endpoint.canonical));
			const result = matchGroups(doc.groups, doc.rows.map(item => item.endpoint), local, entities, terms, files, attempts);
			const { matched } = result;
			for (const key of result.attempts.keys()) executions?.add(key);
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
