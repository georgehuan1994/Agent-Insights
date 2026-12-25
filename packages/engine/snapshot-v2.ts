import { DatabaseSync } from "node:sqlite";
import { ContractError, type IAnalysisBatch, type IDiagnosticV2, type IEvidenceRefV2, type IMessageRef, type IPluginV2,
	type IReadonlySnapshot, type ISessionDescriptor, type ISessionDescriptorV2, type ISnapshotTables, type TDisplayText } from "@agent-insights/sdk";
import type { IManifest } from "./process.js";
import type { TStagedTrace } from "./staging.js";
import { emptyTrace } from "./contract.js";
import { protect, publish } from "./index-store.js";
import { safeActor, visibleRecord } from "./redact.js";

/** 已提交快照的只读表名，操作表由后续的操作投影阶段填充 */
const tables: (keyof ISnapshotTables)[] = [
	"actors", "entities", "facts", "relations", "references", "artifacts", "revisions", "measurements", "diagnostics", "operations",
];

/**
 * 在旧工作台上提供可读的缺省标题，完整的带类型消息始终保存在独立协议表
 * @param plugin 消息所属的插件
 * @param text 原文或已核验的消息引用
 */
function display(plugin: IPluginV2, text: TDisplayText): string {
	if ("raw" in text) return text.raw;
	const { key, args } = text.message;
	const template = plugin.messages?.[key]?.defaultMessage ?? key;
	return template.replace(/\{([^{}]+)\}/g, (_, name: string) => {
		const value = args?.[name];
		if (Array.isArray(value)) return value.join(", ");
		return typeof value === "object" ? display(plugin, { message: value }) : String(value ?? "");
	});
}

/**
 * 保留原生声明供开发工具检查，当前工作台只使用已经支持的声明式展示项
 * @param plugin 通过 API 2 运行校验的插件
 */
export function manifestV2(plugin: IPluginV2): IManifest {
	const { source, analyze, ...declaration } = plugin;
	const c = plugin.contributes;

	/**
	 * 将带消息的声明投影到当前标题字段
	 * @param items 同一类展示声明
	 */
	function titled<T extends {
		/** 已登记的声明标题 */
		label: IMessageRef;
	}>(items?: T[]) {
		return items?.map(({ label, ...fields }) => ({ ...fields, title: display(plugin, { message: label }) }));
	}

	return {
		id: plugin.id, name: plugin.name, version: plugin.version, apiVersion: 2, diagnostic: plugin.diagnostic,
		analyzer: !source && !!analyze, analyzeOwn: !!source && !!analyze, declaration: structuredClone(declaration),
		provides: plugin.provides, consumes: plugin.consumes,
		contributes: c && {
			fields: titled(c.fields), metrics: titled(c.metrics), columns: titled(c.columns),
			tracks: titled(c.tracks), inspectors: titled(c.inspectors),
		},
	};
}

/**
 * 将私有目录转换为宿主可索引的目录，入口仍保留原始标签与命名根
 * @param plugin 会话来源
 * @param session 已核对的 API 2 目录项
 */
export function sessionV2(plugin: IPluginV2, session: ISessionDescriptorV2): ISessionDescriptor {
	const { label, notice, entries, ...fields } = session;
	return {
		...fields, title: display(plugin, label), notice: notice && display(plugin, notice),
		entries: entries.map(entry => entry.label ? { ...entry, title: display(plugin, entry.label) } : entry),
	};
}

/**
 * 保留证据的根名称和版本，展示名称不参与原始证据定位
 * @param plugin 证据提供方，独立分析器没有原始来源的消息目录时只沿用原文标签
 * @param refs 属于同一对象的全部证据
 */
function evidence(plugin: IPluginV2 | undefined, refs: IEvidenceRefV2[]) {
	return refs.map(({ label, ...ref }) => ({ ...ref, label: label && ("raw" in label ? label.raw : plugin && display(plugin, label)) }));
}

/**
 * 把已隔离的分析结果转换为宿主的附加读数和诊断
 * @param plugin 分析结果的声明方
 * @param batch 已完成所有批次校验的结果
 * @param source 是否为来源本身交付的原始记录
 */
export function analysisV2(plugin: IPluginV2, batch: IAnalysisBatch, source = false) {
	const owner = source ? plugin : undefined;
	return {
		measurements: (batch.measurements ?? []).map(({ evidence: refs, ...row }) => ({
			...row, evidence: refs && evidence(owner, refs),
		})),
		diagnostics: (batch.diagnostics ?? []).map(({ message, evidence: refs, ...row }: IDiagnosticV2) => ({
			...row, message: display(plugin, { message }), evidence: refs && evidence(owner, refs),
		})),
	};
}

/**
 * 在同一个 SQLite 事务内保存带类型的来源事实和当前浏览器可读的实体列表
 * @param file 仅父进程有权移交给查询端的候选文件
 * @param id 本次快照身份
 * @param plugin 入口对应的来源声明
 * @param staged 收尾校验完成的原始批次
 * @param partial 未写完的来源尾行，保留局部提示
 */
export function publishV2(file: string, id: string, plugin: IPluginV2, staged: TStagedTrace, partial: IEvidenceRefV2[]) {
	const trace = emptyTrace();
	trace.actors = staged.actors;
	trace.artifacts = staged.artifacts;
	trace.entities = staged.entities.map(({ label, facts: _facts, evidence: refs, ...row }) => ({
		...row, title: label ? display(plugin, label) : row.kind, evidence: evidence(plugin, refs),
	}));
	trace.revisions = staged.revisions.map(({ evidence: refs, ...row }) => ({ ...row, evidence: refs && evidence(plugin, refs) }));
	Object.assign(trace, analysisV2(plugin, staged, true));
	for (const ref of partial) trace.diagnostics.push({ message: "source.partial", severity: "warning", evidence: evidence(plugin, [ref]) });

	// 旧关系端点只能表示活动和文件，禁止把事实或参与者 ID 强制转换成活动
	for (const edge of staged.relations) {
		if (edge.from.type !== "entity" || !["entity", "artifact"].includes(edge.to.type)) continue;
		trace.relations.push({ kind: edge.kind, from: edge.from.id, to: edge.to.id, confidence: edge.confidence });
	}

	// 不使用旧产品名驱动的配对，保留全部角色、类型化端点、原生引用及未归并读数
	publish(file, trace, undefined, db => {
		db.exec("CREATE TABLE snapshot_v2(id TEXT PRIMARY KEY, schema INTEGER);" +
			"CREATE TABLE records_v2(collection TEXT, n INTEGER, body TEXT, PRIMARY KEY(collection,n)) WITHOUT ROWID;");
		db.prepare("INSERT INTO snapshot_v2 VALUES(?, 1)").run(id);
		const add = db.prepare("INSERT INTO records_v2 VALUES(?, ?, ?)");
		for (const [index, actor] of staged.actors.entries()) add.run("actors", index, JSON.stringify(safeActor(actor)));

		// 本地协议表保留原生键及其作用域，独立分析器和后续关联可以逐字段核验
		const entities = staged.entities.toSorted((a, b) => a.sequence - b.sequence);
		for (const table of tables) {
			if (table === "operations" || table === "facts" || table === "actors") continue;
			const rows = table === "entities" ? entities : staged[table];
			for (const [index, item] of rows.entries()) {
				const refs = "evidence" in item && item.evidence;
				const body = refs ? { ...item, evidence: refs.map(protect) } : item;
				add.run(table, index, JSON.stringify(visibleRecord(body)));
			}
		}
		let index = 0;
		for (const row of entities) {
			for (const fact of row.facts ?? []) add.run("facts", index++, JSON.stringify(visibleRecord({ ...fact, entity: row.id })));
		}
	});
}

/**
 * 创建绑定单个版本的只读分析入口，分页每次反序列化独立副本
 * @param file 已原子发布的快照文件
 * @param expected 宿主派发时锁定的版本
 * @param signal 宿主取消任务时停止后续读取
 */
export function openSnapshotV2(file: string, expected: string | undefined, signal: AbortSignal) {
	signal.throwIfAborted();
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const id = db.prepare("SELECT id FROM snapshot_v2 WHERE schema=1").get()?.id;
		if (typeof id !== "string" || expected !== undefined && expected !== id) throw new ContractError("snapshot.version");
		const query = db.prepare("SELECT body FROM records_v2 WHERE collection=? AND n>=? ORDER BY n LIMIT ?");
		const view: IReadonlySnapshot = {
			id,
			/**
			 * 按集合读取有界页，禁止插件自行指定 SQL 或跨版本重新绑定
			 * @param table SDK 声明的集合名称
			 * @param offset 从 0 起的记录下标
			 * @param limit 每次最多读取 2000 条记录
			 */
			async page(table, offset, limit) {
				signal.throwIfAborted();
				if (table === "operations") throw new ContractError("snapshot.operationsUnavailable");
				if (!tables.includes(table) || !Number.isSafeInteger(offset) || offset < 0
					|| !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new ContractError("snapshot.page");
				return query.all(table, offset, limit).map(row => JSON.parse(String(row.body)));
			},
		};
		return { view: Object.freeze(view), close: () => db.close() };
	} catch (error) {
		db.close();
		throw error;
	}
}
