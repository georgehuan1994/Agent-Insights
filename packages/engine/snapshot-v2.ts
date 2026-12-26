import { DatabaseSync } from "node:sqlite";
import type { TImageIndex } from "./images.js";
import { ContractError, type IAnalysisBatch, type IDiagnosticV2, type IEntity, type IEntityV2, type IEvidenceRefV2, type IMessageRef, type IPluginV2,
	type IReadonlySnapshot, type ISessionDescriptor, type ISessionDescriptorV2, type ISnapshotTables, type TDisplayText } from "@agent-insights/sdk";
import type { IManifest } from "./process.js";
import type { TStagedTrace } from "./staging.js";
import { emptyTrace } from "./contract.js";
import { protect, publish } from "./index-store.js";
import { safeActor, visibleRecord } from "./redact.js";
import { project } from "./projection.js";
import { measurements } from "./measurements.js";
import { endpoints } from "./operation-query.js";
import { indexedFields, searchDocument } from "./fact-search.js";
import { snapshotSchema, type IRowEndpoint } from "./protocol.js";

/** 已提交快照的只读表名，原始关系与规范关系可独立回查 */
const tables: (keyof ISnapshotTables)[] = [
	"actors", "entities", "facts", "relations", "references", "artifacts", "revisions", "measurements", "diagnostics", "operations",
	"links", "identities", "issues", "unresolved",
];

/**
 * 生成固定的英文索引文本，展示层另用结构化消息，切换地区不会改动查询成员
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
 * 保留完整声明供开发工具和词典加载器使用，展示项另附局部消息引用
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
		return items?.map(({ label, ...fields }) => ({ ...fields, title: display(plugin, { message: label }), titleMessage: label }));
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
		...fields, title: display(plugin, label), titleMessage: "message" in label ? label.message : undefined,
		notice: notice && display(plugin, notice), noticeMessage: notice && "message" in notice ? notice.message : undefined,
		entries: entries.map(entry => entry.label ? { ...entry, title: display(plugin, entry.label),
			titleMessage: "message" in entry.label ? entry.label.message : undefined } : entry),
	};
}

/**
 * 保留证据的根名称和版本，展示名称不参与原始证据定位
 * @param plugin 证据提供方，独立分析器没有原始来源的消息目录时只沿用原文标签
 * @param refs 属于同一对象的全部证据
 */
function evidence(plugin: IPluginV2 | undefined, refs: IEvidenceRefV2[]) {
	return refs.map(({ label, ...ref }) => ({ ...ref, label: label && ("raw" in label ? label.raw : plugin && display(plugin, label)),
		labelMessage: label && "message" in label ? label.message : undefined }));
}

/**
 * 把已隔离的分析结果转换为宿主的附加读数和诊断
 * @param plugin 分析结果的声明方
 * @param batch 已完成所有批次校验的结果
 * @param source 是否为来源本身交付的原始记录
 */
export function analysisV2(plugin: IPluginV2, batch: IAnalysisBatch, source = false) {
	const owner = source ? plugin : undefined;
	// 旧概览只取有更正依据的有效读数，完整上报及争议仍在协议表中
	const rows = batch.measurements ?? [];
	const selected = new Set(measurements(rows, new Map()).flatMap(group => group.readings.map(row => row.id)));
	return {
		measurements: rows.filter(row => selected.has(row.id)).map(({ evidence: refs, ...row }) => ({
			...row, evidence: !source && refs ? evidence(owner, refs) : undefined,
		})),
		diagnostics: (batch.diagnostics ?? []).map(({ message, evidence: refs, ...row }: IDiagnosticV2) => ({
			...row, message: display(plugin, { message }), messageRef: message, evidence: refs && evidence(owner, refs),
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
 * @param projection 已在独立关联阶段完成的投影
 * @param sample 发布期间的资源采样与取消检查
 * @param images 仅在当前快照有效的图片位置，按活动和原始顺序索引
 */
export function publishV2(file: string, id: string, plugin: IPluginV2, staged: TStagedTrace, partial: IEvidenceRefV2[],
	projection = project(staged), sample?: () => void, images?: TImageIndex) {
	// 在生成展示文本和遮盖原文前完成关联，存入同一事务的两种投影共享同一个版本
	const { graph, owners, operations, requests, entities: carriers } = projection;
	const trace = emptyTrace();
	const stagedById = new Map(staged.entities.map(row => [row.id, row]));
	const proposals = new Map<string, string[]>();
	const observations = new Map<string, Set<string>>();
	const parents = new Map<string, Set<string>>();
	const dispatches = new Map<string, Set<string>>();
	const replies = new Map<string, Set<string>>();
	for (const link of graph.relations) {
		// 原生关系可能指向记录或事实，展示用的实体坐标不改变原始端点类型
		if (link.kind === "delegates" && link.confidence === "confirmed") {
			const parent = link.from.type === "fact" ? carriers.get(link.from.id)?.id : link.from.type === "entity" ? link.from.id : undefined;
			const child = link.to.type === "fact" ? carriers.get(link.to.id)?.id : link.to.type === "entity" ? link.to.id : undefined;
			if (parent && link.to.type === "actor") {
				const ids = dispatches.get(link.to.id) ?? new Set<string>();
				dispatches.set(link.to.id, ids.add(parent));
			}
			if (parent && child && parent !== child) {
				const ids = parents.get(child) ?? new Set<string>();
				parents.set(child, ids.add(parent));
			}
		}
		if (link.from.type !== "fact" || link.to.type !== "fact") continue;
		if (link.kind === "respondsTo" && link.confidence === "confirmed") {
			const ids = replies.get(link.from.id) ?? new Set<string>();
			replies.set(link.from.id, ids.add(link.to.id));
		}
		if (link.kind !== "observes" || link.confidence !== "inferred" || graph.facts.get(link.to.id)?.[0]?.role !== "proposal") continue;
		const observed = observations.get(link.to.id) ?? new Set<string>();
		observations.set(link.to.id, observed.add(link.from.id));
		const candidates = proposals.get(link.from.id) ?? [];
		if (!candidates.includes(link.to.id)) candidates.push(link.to.id);
		proposals.set(link.from.id, candidates);
	}
	const attempts = new Map(operations.flatMap(op => op.attempts.map(attempt => [attempt.fact, attempt] as const)));
	const anchors = new Set(operations.map(op => op.anchor));
	const conflicts = new Set(graph.diagnostics.flatMap(item => item.ids));
	trace.actors = staged.actors;
	trace.artifacts = staged.artifacts;
	// 排序和关联只保留轻量坐标，避免让所有端点、摘要与暂存访问器同时驻留
	trace.entities = staged.entities.map(({ id, sequence, kind, type, actor, label }) => ({
		id, sequence, kind, type, actor, title: label ? display(plugin, label) : kind, evidence: [],
	}));

	/**
	 * 写入当前活动时才展开完整投影和原文，交给 SQLite 后立即释放本行
	 * @param position 已按全局顺序排列的载体坐标
	 */
	function materialize(position: IEntity) {
		const entity = stagedById.get(position.id)!;
		const { label, facts, id, kind, sequence, type, scope, actor, start, end, clock, duration, phase, message, auxiliary, attributes, keys } = entity;
		const invoked = facts?.filter(f => f.role === "invocation") ?? [];
		const response = invoked.length === 1 ? requests.get(graph.canonical.get(invoked[0]!.id)!) : undefined;
		const results = facts?.flatMap(fact => "result" in fact && fact.result ? [fact.result] : []) ?? [];
		const outcome = response?.outcome ?? (results.length === 1 ? results[0]!.outcome : entity.status);

		// 紧凑行随所有视图传递同一套端点，不依赖单个邻接载体或当前页上的候选数量
		const points = facts?.map((fact, ordinal): IRowEndpoint => {
			const canonical = graph.canonical.get(fact.id)!;
			const request = requests.get(canonical);
			const execution = attempts.get(canonical);
			const targets = replies.get(canonical);
			const respondsTo = targets?.size === 1 ? targets.values().next().value : undefined;
			const candidates = proposals.get(canonical);
			const inferredProposal = candidates?.length === 1 && observations.get(candidates[0]!)?.size === 1 ? candidates[0] : undefined;
			return {
				entity: id, ordinal, operation: owners.get(fact.id)!, fact: fact.id, canonical, anchor: anchors.has(canonical), role: fact.role,
				evidence: fact.evidence, at: fact.at, action: fact.action?.kind, start: execution?.start, end: execution?.end,
				lifecycle: fact.role === "execution" ? fact.lifecycle : undefined,
				outcome: request?.outcome ?? execution?.outcome ?? ("result" in fact ? fact.result?.outcome : undefined),
				durationMs: fact.role === "invocation" ? request?.durationMs : undefined, executionMs: execution?.executionMs,
				respondsTo, terminal: respondsTo ? requests.get(respondsTo)?.terminalReceipt === canonical : undefined,
				conflict: request?.conflict || conflicts.has(fact.id) || conflicts.has(canonical) || undefined, candidates, inferredProposal,
			};
		}) ?? [];
		const candidates = parents.get(id) ?? (actor ? dispatches.get(actor) : undefined);
		const delegatedBy = candidates?.size === 1 && !candidates.has(id) ? candidates.values().next().value : undefined;

		// 仅将同一时钟上已确认的请求跨度提供给时间轴，原始载体和执行事实仍保留各自时间
		const interval = start !== undefined && invoked[0]?.at?.ms === start && invoked[0]?.at?.clock === (clock ?? "unix")
			&& response?.durationMs !== undefined && response.durationMs > 0 && !response.conflict
			? { type: "span" as const, end: start + response.durationMs } : undefined;

		// 同一载体可同时上报多个独立结果，各自的主结果不能被误读为整个载体的唯一主结果
		const summaries = entity.annotations ?? results.flatMap(result => result.summaries ?? []);
		const unique = summaries?.filter(item => item.primary).length === 1;
		const previewMessages = summaries?.length ? summaries.map(({ message, primary }) =>
			({ ...message, ...(primary && unique && { primary: true }) })) : undefined;

		// 观察与提议按各自的规范身份计数，历史副本仅用于回查
		const units = scope.history === "current" ? facts?.flatMap(fact => {
			if (fact.role === "receipt" || fact.role === "effect") return [];
			const id = graph.canonical.get(fact.id)!;
			return [{ role: fact.role, id, candidates: proposals.get(id) }];
		}) ?? [] : [];

		// 保持来源的暂存引用，发布当前行时才取出正文和证据，不把全量原文重新装回堆中
		return { id, kind, sequence, type, scope, actor, start, end, clock, duration, phase, message, auxiliaryKind: auxiliary, attributes, keys, units, ...interval,
			endpoints: points, delegatedBy,
			title: position.title, titleMessage: label && "message" in label ? label.message : undefined, previewMessages,
			text: entity.text, evidence: evidence(plugin, entity.evidence),
			...(response?.durationMs !== undefined && { duration: response.durationMs }), outcome: outcome === "conflict" ? "unknown" as const : outcome };
	}
	const current = new Set(staged.entities.filter(row => row.scope.history === "current").map(row => row.id));
	trace.revisions = staged.revisions.filter(row => current.has(row.entity)).map(({ evidence: refs, ...row }) => ({
		...row, evidence: refs && evidence(plugin, refs),
	}));
	Object.assign(trace, analysisV2(plugin, { diagnostics: staged.diagnostics,
		measurements: staged.measurements.filter(row => current.has(row.subject)) }, true));
	for (const ref of partial) trace.diagnostics.push({ code: "source.partial", message: "source.partial", severity: "warning", evidence: evidence(plugin, [ref]) });

	// 单端点界面只能跳转唯一终回执，内联与多请求载体由检查器按事实定位
	for (const request of requests.values()) {
		if (!request.terminalReceipt || request.conflict) continue;
		const call = carriers.get(request.fact)!, receipt = carriers.get(request.terminalReceipt)!;
		if (call === receipt || call.facts?.filter(f => f.role === "invocation").length !== 1
			|| receipt.facts?.filter(f => f.role === "receipt").length !== 1) continue;
		if (!call.facts.some(f => f.id === request.fact && f.role === "invocation")) continue;
		trace.relations.push({ kind: "respondsTo", from: receipt.id, to: call.id, confidence: "confirmed" });
	}

	// 旧关系端点只能表示活动和文件，禁止把事实或参与者 ID 强制转换成活动
	for (const edge of graph.relations) {
		if (edge.from.type === "entity" && ["entity", "artifact"].includes(edge.to.type)) {
			const prefix = "plugin." + plugin.id + ".record.";
			const kind = edge.kind.startsWith(prefix) ? edge.kind.slice(prefix.length) : edge.kind;
			if (kind === "respondsTo") continue;
			trace.relations.push({ kind, from: edge.from.id, to: edge.to.id, confidence: edge.confidence });
		}
	}

	// 来源声明不允许求和的增量不纳入时间轴累计，原始读数和旧指标轨仍可单独查看
	const nonAdditive = new Set(plugin.contributes?.metrics?.filter(metric => metric.mode === "delta" &&
		metric.aggregation !== "sum").map(metric => metric.id));
	const usage = nonAdditive.size ? staged.measurements.filter(row => !nonAdditive.has(row.metric)) : staged.measurements;

	// 保存原始证据与推导的身份、状态、时间，查询时不得按筛选后的候选重新配对
	publish(file, trace, db => {
		// 图片只记录源字段的字节范围和摘要，不复制原图或附件的绝对路径
		db.exec("CREATE TABLE image_fields(entity TEXT, ordinal INTEGER, location TEXT, PRIMARY KEY(entity,ordinal)) WITHOUT ROWID");
		const insertImage = db.prepare("INSERT INTO image_fields VALUES(?,?,?)");
		if (images) for (const [entity, list] of images) {
			for (const [index, location] of list.entries()) if (location) insertImage.run(entity, index, JSON.stringify(location));
		}

		db.exec("CREATE TABLE snapshot_v2(id TEXT PRIMARY KEY, schema INTEGER, source TEXT);" +
			"CREATE TABLE records_v2(collection TEXT, n INTEGER, body TEXT, PRIMARY KEY(collection,n)) WITHOUT ROWID;");
		db.prepare("INSERT INTO snapshot_v2 VALUES(?, ?, ?)").run(id, snapshotSchema, plugin.id);
		const add = db.prepare("INSERT INTO records_v2 VALUES(?, ?, ?)");
		for (const [index, actor] of staged.actors.entries()) add.run("actors", index, JSON.stringify(safeActor(actor)));

		// 本地协议表保留原生键及其作用域，独立分析器和后续关联可以逐字段核验
		const entities = staged.entities.toSorted((a, b) => a.sequence - b.sequence);
		const fields = plugin.contributes?.fields?.filter(field => field.searchable).map(field => field.id) ?? [];
		const normalized = { ...staged, entities, links: graph.relations, unresolved: graph.unresolved };
		for (const table of tables) {
			if (table === "operations" || table === "facts" || table === "actors" || table === "identities" || table === "issues") continue;
			const rows = normalized[table];
			for (const [index, item] of rows.entries()) {
				if (index % 256 === 0) sample?.();
				const refs = "evidence" in item && item.evidence;
				const body = refs ? { ...item, evidence: refs.map(protect) } : item;
				const record = visibleRecord(body);
				add.run(table, index, JSON.stringify(record));

				// 全图统计保留身份、时序、事实和坐标，工具输入输出仅按事实从原表读取
				if (table === "entities") {
					const { label, text, attributes, evidence, facts, ...carrier } = record as IEntityV2;
					add.run("carriers", index, JSON.stringify({ ...carrier, attributes: indexedFields(attributes, fields),
						evidence: evidence.map(({ raw, ...ref }) => ref),
						facts: facts?.map(fact => ({
							...fact,
							action: fact.action && { ...fact.action, input: undefined },
							result: "result" in fact && fact.result ? { ...fact.result, output: undefined } : undefined,
						})),
					}));
				} else if (table === "revisions" || table === "measurements" || table === "diagnostics") {
					add.run("graph." + table, index, JSON.stringify({ ...record, before: undefined, after: undefined,
						patch: undefined, evidence: refs ? refs.map(({ raw, ...ref }) => visibleRecord(ref)) : undefined }));
				}
			}
		}
		let index = 0;
		for (const row of entities) {
			for (const fact of row.facts ?? []) add.run("facts", index++, JSON.stringify(visibleRecord({ ...fact, entity: row.id })));
		}

		// 先保存每组的代表再保存副本，重建只读索引时不依赖输入批次的到达顺序
		index = 0;
		for (const [canonical, facts] of graph.facts) {
			for (const fact of facts) add.run("identities", index++, JSON.stringify({
				type: "fact", id: fact.id, canonical, operation: owners.get(fact.id),
			}));
		}
		for (const [entity, canonical] of graph.messages) add.run("identities", index++, JSON.stringify({ type: "entity", id: entity, canonical }));
		for (const [n, issue] of graph.diagnostics.entries()) add.run("issues", n, JSON.stringify(issue));
		db.exec("CREATE TABLE endpoints_v2(n INTEGER PRIMARY KEY,entity TEXT,op INTEGER,body TEXT);" +
			"CREATE TABLE search_v2(n INTEGER PRIMARY KEY,body TEXT)");
		const addEndpoint = db.prepare("INSERT INTO endpoints_v2(entity,op,body) VALUES(?,?,?)");
		const addDocument = db.prepare("INSERT INTO search_v2 VALUES(?,?)");
		const positions = new Map(entities.map((entity, i) => [entity.id, i]));
		const local = new Map(entities.flatMap(row => row.facts?.map(fact => [fact.id, fact] as const) ?? []));
		for (const [n, operation] of operations.entries()) {
			if (n % 256 === 0) sample?.();
			const points = endpoints(projection, operation);
			for (const point of points) addEndpoint.run(point.entity, n, JSON.stringify(point));
			const document = searchDocument(projection, operation, points, positions, local, fields);
			addDocument.run(n, JSON.stringify({ groups: document.groups, rows: document.rows.map(item =>
				({ ...item, entity: visibleRecord(item.entity), fact: visibleRecord(item.fact) })) }));
			const related = operation.related.map(edge => ({ ...edge, evidence: edge.evidence?.map(protect) }));
			add.run("operations", n, JSON.stringify({ ...operation, related }));
		}
		db.exec("CREATE INDEX by_entity ON endpoints_v2(entity,op); CREATE INDEX by_op ON endpoints_v2(op)");
	}, sample, id => {
		const facts = stagedById.get(id)?.facts ?? [];
		const active = facts.filter(f => f.role !== "receipt" && f.role !== "effect" && f.action);
		if (active.length !== 1) return;
		const fact = active[0]!;
		const action = fact.action!;

		// 仅为命令原文一致的观察并列显示唯一提议的用途，禁止回填事实、参数或检索字段
		const ids = fact.role === "observation" && current.has(id) ? proposals.get(graph.canonical.get(fact.id)!) : undefined;
		const proposal = ids?.length === 1 ? graph.facts.get(ids[0]!) : undefined;
		const candidate = proposal?.length === 1 ? proposal[0] : undefined;
		if (!action.command || candidate?.role !== "proposal" || observations.get(candidate.id)?.size !== 1 || candidate.action?.command?.raw !== action.command.raw ||
			carriers.get(candidate.id)?.scope.history !== "current") return { action };
		const purpose = candidate.action.purposes?.find(item => item.source === "agent" && (item.role === "goal" || item.role === "description"));
		return { action, inferredPurpose: purpose?.text };
	}, materialize, images, usage);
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
		if (db.prepare("PRAGMA user_version").get()?.user_version !== snapshotSchema) throw new ContractError("snapshot.version");
		const id = db.prepare("SELECT id FROM snapshot_v2 WHERE schema=?").get(snapshotSchema)?.id;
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
