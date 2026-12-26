import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ContractError, type IAction, type ICorrelationKey, type IDecodedEntity, type IDecodedEvidenceRef, type IDecodedMeasurement, type IMeasurement } from "@agent-insights/sdk";
import type { TTrace } from "./contract.js";
import type { IImageLocation, TImageIndex } from "./images.js";
import { snapshotSchema, type IActivitySummary, type IOverview, type IRow } from "./protocol.js";
import { bodyPreview, commandSummary } from "./command-summary.js";
import { scriptCommandSteps } from "./script-summary.js";
import { searchable, toolPeers, toolValues } from "./search.js";
import { SnapshotReader } from "./snapshot-reader.js";
import { compactionInfo } from "./compaction.js";
import { timeMarks } from "./timeline.js";
import { tokenIndex } from "./token-index.js";
import { safe, safeActor, visibleRecord } from "./redact.js";

export { safe } from "./redact.js";

/** 发布活动列表时可见的本端语义及独立的推断说明 */
interface IActivityInput {
	/** 该行唯一的本端动作 */
	action: IAction;

	/** 来自唯一候选提议的用途，仅作展示提示 */
	inferredPurpose?: string;
}

/**
 * 将完整字段经宿主遮盖后的可见部分压缩为单行，避免截断凭据后漏过检查
 * @param value 已脱敏的提示内容
 * @returns 最多 160 个 UTF-16 码元的文本，空白或非字符串省略
 */
function shortPreview(value: unknown): string | undefined {
	if (typeof value !== "string") return;
	const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	return text.length > 160 ? text.slice(0, 159).replace(/[\ud800-\udbff]$/, "") + "…" : text || undefined;
}

/**
 * 只使用来源声明的语义生成列表摘要，原始工具参数留在详情
 * @param semantic 同一活动的标准动作与可选用途
 */
function activitySummary(semantic: IActivityInput): IActivitySummary | undefined {
	const { action, inferredPurpose } = semantic;
	const command = commandSummary(action, inferredPurpose);
	if (command) return { command };

	// 仅从插件明确提供的完整脚本提取用途，脚本仍保留自己的预览和详情
	const script = action.script?.raw;
	if (script?.trim()) {
		const steps = scriptCommandSteps(action);
		const preview = bodyPreview(script);
		return { script: { steps, preview, expandable: preview !== script || undefined } };
	}
	const path = action.targets?.find(item => ["file", "directory", "other"].includes(item.kind))?.value;
	if (path || action.pattern || action.glob) return { path, pattern: shortPreview(action.pattern), glob: shortPreview(action.glob) };
}

/**
 * 对原文优先进行字段级遮盖，未改动的记录保留原始字节对应的文本
 * @param ref 已经由解析插件限定可见范围的证据
 */
export function protect<T extends Omit<IDecodedEvidenceRef, "label">>(ref: T): T {
	const raw = ref.raw;
	if (!raw) return visibleRecord(ref);
	const visible = safe(raw);
	return { ...visibleRecord({ ...ref, raw: undefined }), raw: visible, masked: ref.masked || visible !== raw };
}

/**
 * 关联键的边界使用结构化编码，避免分隔符碰撞
 * @param key 插件声明的四元组
 */
export function identity(key: ICorrelationKey): string {
	const digest = createHash("sha256").update(JSON.stringify([key.scope, key.value])).digest("hex");
	return JSON.stringify([key.namespace, key.version ?? 1, digest]);
}

/**
 * 依据计量覆盖范围去重，按声明保留同一读数的末次状态
 * @param rows 保持报告顺序的读数
 */
export function readings(rows: IDecodedMeasurement[]): IDecodedMeasurement[] {
	const latest = new Map<string, IDecodedMeasurement>();
	for (const [index, m] of rows.entries()) {
		const key = JSON.stringify([m.metric, m.unit, m.mode, m.scope, m.deduplicationKey ?? index]);
		latest.delete(key);
		latest.set(key, { ...m, evidence: undefined });
	}
	return [...latest.values()];
}

/**
 * 仅将安全的摘要、正文及关联键写入私有临时索引
 * @param file 由宿主创建的快照数据库
 * @param trace 已校验的完整事实
 * @param extra 在同一事务内写入扩展协议表，失败时整个候选快照不可用
 * @param sample 当前进程的资源采样和取消检查
 * @param action 仅在生成当前行的展示摘要时提取本端动作和可选提示
 * @param materialize 按当前坐标生成完整行，未指定时使用已有实体
 * @param images 各活动的图片定位，普通查询只发布数量
 * @param raw 全历史原始读数，单独构建活动索引时按报告顺序取值
 */
export function publish(file: string, trace: TTrace, extra?: (db: DatabaseSync) => void, sample?: () => void,
	action?: (id: string) => IActivityInput | undefined, materialize?: (row: IDecodedEntity) => IDecodedEntity, images?: TImageIndex,
	raw?: IMeasurement[]): void {
	const db = new DatabaseSync(file);
	try {
		db.exec(`PRAGMA journal_mode=DELETE;
			PRAGMA cache_size=-16384;
			PRAGMA temp_store=FILE;
			BEGIN;
			PRAGMA user_version=${snapshotSchema};
			CREATE TABLE activity(n INTEGER PRIMARY KEY,id TEXT UNIQUE,brief TEXT,full TEXT,search TEXT,actor TEXT,clock TEXT,kind TEXT,start REAL,end REAL);
			CREATE TABLE reading(n INTEGER PRIMARY KEY,body TEXT);
			CREATE TABLE lookup(key TEXT,id TEXT,PRIMARY KEY(key,id));
			CREATE TABLE revision(id TEXT PRIMARY KEY,body TEXT);
			CREATE TABLE file_state(artifact TEXT,n INTEGER,summary TEXT,PRIMARY KEY(artifact,n));
			CREATE TABLE usage(n INTEGER,summary TEXT);
			CREATE TABLE points(n INTEGER PRIMARY KEY,seq INTEGER,clock TEXT,start REAL,end REAL,issue TEXT,failed TEXT,history TEXT,actor TEXT);
			CREATE TABLE timeline_points(n INTEGER,clock TEXT,start REAL,end REAL);
			CREATE TABLE edges(n INTEGER PRIMARY KEY,src TEXT,dst TEXT,body TEXT);
			CREATE TABLE compact(body TEXT);
			CREATE TABLE overview(body TEXT);`);
		const put = db.prepare("INSERT INTO activity VALUES(?,?,?,?,?,?,?,?,?,?)");
		const coordinate = db.prepare("INSERT INTO reading VALUES(?,?)");
		const point = db.prepare("INSERT INTO points VALUES(?,?,?,?,?,?,?,?,?)");
		const mark = db.prepare("INSERT INTO timeline_points VALUES(?,?,?,?)");
		const link = db.prepare("INSERT OR IGNORE INTO lookup VALUES(?,?)");
		const names = new Map(trace.actors.map(a => [a.id, a.name]));
		const tokens = tokenIndex(db, trace, raw ?? trace.measurements.map((row, sourceOrder) =>
			({ ...row, evidence: undefined, id: String(sourceOrder), sourceOrder })), sample);
		trace.entities.sort((a, b) => a.sequence - b.sequence);
		const peers = toolPeers(trace.entities, trace.relations);
		const delegated = new Set<string>();
		for (const [n, item] of trace.entities.entries()) {
			if (n % 256 === 0) sample?.();
			const { keys, evidence, ...values } = materialize?.(item) ?? item;
			const row = visibleRecord(values);
			const refs = evidence.map(protect);

			// 若宿主进一步遮盖了正文，不能沿用插件提前截取的片段，尤其是被截断的凭据
			if (row.text !== values.text) {
				if (row.attributes) {
					delete row.attributes.preview;
					delete row.attributes.previewOriginal;
				}
				delete row.previewMessages;
			}
			const input = action?.(item.id);
			const semantic = input && visibleRecord(input);
			const activity = semantic && activitySummary(semantic);

			// 插件可传入长路径、查询表达式等完整字段，列表只保留遮盖后的短预览
			if (row.attributes && typeof row.attributes.preview === "string" && row.attributes.preview.length > 256) {
				row.attributes.preview = shortPreview(row.attributes.preview);
			}
			const attributes = Object.fromEntries(Object.entries(row.attributes ?? {}).filter(([, v]) => typeof v === "boolean" || typeof v === "number" || (typeof v === "string" && v.length <= 256)));

			// 压缩摘要与保留的原消息只在选中对应活动时读取，列表和时间轴共用轻量状态
			if (row.kind === "compaction") {
				attributes.summaryState = compactionInfo(row).summaryState;
				delete attributes.preview;
				delete attributes.previewOriginal;
			}

			// 提示只进入列表摘要，避免重复存储大段正文或改变活动的定位校验值
			if (row.kind === "context" && row.text && row.attributes) delete row.attributes.preview;
			if (!row.previewMessages?.length && !attributes.preview && (row.kind === "tool" || row.kind === "tool.result")) attributes.preview = shortPreview(semantic?.action.input ?? row.attributes?.output);
			const detail = { ...row, evidence: refs, commandRaw: semantic?.action.command?.raw };
			const full = JSON.stringify(detail);

			// 纯展示译文不参与活动定位，插件补充翻译后旧链接仍指向同一条证据
			const stable = row.titleMessage || row.previewMessages ?
				JSON.stringify({ ...row, titleMessage: undefined, previewMessages: undefined, evidence: refs }) : full;
			const anchor = createHash("sha256").update(stable).digest("base64url").slice(0, 22);

			// 配对及搜索只改变列表投影，保持完整详情、证据顺序和旧定位链接稳定
			const peer = peers.get(n);
			const toolName = peer !== undefined && row.kind === "tool.result" ? safe(trace.entities[peer]!.title) : undefined;
			const brief: IRow = { ...row, text: row.kind === "compaction" ? undefined : row.text?.slice(0, 240), attributes, anchor, toolName, activity, match: undefined };

			// 图片计数与脱敏脚本原文在计算定位值后补入，保留已有快照的定位链接
			const count = images?.get(row.id)?.length;
			if (count) brief.images = count;
			const scriptRaw = semantic?.action.script?.raw;
			const published = count || scriptRaw !== undefined ? JSON.stringify({ ...detail, images: count || undefined, scriptRaw }) : full;

			// 全局分页只读身份、范围和时点，扫描过程中无需解码展示字符串或证据
			if (brief.endpoints) {
				const { id, sequence, kind, actor, clock, start, scope, outcome, endpoints } = brief;
				coordinate.run(n, JSON.stringify({ id, sequence, kind, actor, clock, start, scope, outcome, endpoints }));
			}
			const actor = safe(names.get(row.actor ?? "") ?? "");
			const fields = peer === undefined ? [row.title, row.text, row.kind, actor, JSON.stringify(row.attributes), ...refs.map(searchable)]
				: [row.kind, actor, ...Array.from(toolValues(row, toolName), ([, value]) => value)];
			const search = fields.join("\n").toLowerCase();
			// 压缩检查点是记录时刻，另报的耗时不能用于延伸状态边界或框选范围
			const end = row.end ?? (row.kind !== "compaction" && row.start !== undefined && row.duration !== undefined ? row.start + row.duration : row.start);
			put.run(n, row.id, JSON.stringify(brief), published,
				search, row.actor ?? null, row.clock ?? "unix", row.kind, row.start ?? null,
				row.end ?? (row.duration !== undefined ? end ?? null : null));
			// 失败调用与回执共享跳转目标，原始两行仍可分别筛选和回查
			const owner = attributes.callEntity;
			const issue = row.outcome === "failed" || row.outcome === "denied";
			point.run(n, row.sequence, row.clock ?? "unix", row.start ?? null, end ?? null,
				issue ? typeof owner === "string" && owner ? owner : row.id : null, issue ? row.id : null,
				brief.scope?.history ?? "current", row.actor ?? null);

			// 原始记录只占一个顺序坐标，同一记录的端点可在不同真实时钟独立定位
			const marks = timeMarks(brief);
			if (brief.kind === "agent" || brief.delegatedBy) delegated.add(brief.id);
			tokens.observe(brief, marks);
			for (const item of marks) mark.run(n, item.clock, item.start, item.end);
			for (const key of keys ?? []) if (key.value) link.run(identity(key), row.id);
		}
		// 时间窗、异常计数和按页获取关系只读独立的轻量索引
		const edge = db.prepare("INSERT INTO edges VALUES(?,?,?,?)");
		for (const [i, relation] of trace.relations.entries()) {
			if (i % 512 === 0) sample?.();
			edge.run(i, relation.from, relation.to, JSON.stringify(visibleRecord({ ...relation, evidence: undefined })));
		}
		db.exec(`CREATE INDEX outgoing ON edges(src);
			CREATE INDEX incoming ON edges(dst);
			CREATE INDEX by_time ON points(clock,start,end);
			CREATE INDEX by_mark ON timeline_points(clock,start,end,n);
			CREATE INDEX by_seq ON points(seq);
			CREATE INDEX issues ON points(n,issue,failed) WHERE issue IS NOT NULL;`);

		// 最近状态及并发区间单独建索引，检查器不必在每次点击时反序列化所有活动
		db.exec(`CREATE INDEX by_object ON lookup(id);
			CREATE INDEX intervals ON activity(clock,end,start) WHERE end IS NOT NULL;
			CREATE INDEX states ON activity(clock,n) WHERE kind IN ('permission','model','context','compaction','file');`);
		const add = db.prepare("INSERT INTO revision VALUES(?,?)");
		const remember = db.prepare("INSERT OR REPLACE INTO file_state VALUES(?,(SELECT n FROM activity WHERE id=?),?)");
		const paths = new Map(trace.artifacts.map(a => [a.id, a.path]));
		for (const item of trace.revisions) {
			add.run(item.id, JSON.stringify(visibleRecord(item)));
			remember.run(item.artifact, item.entity, JSON.stringify(safe({
				path: paths.get(item.artifact), version: item.id, checkpoint: item.checkpoint, active: item.active,
				material: item.after !== undefined ? "updatedContents" : item.patch !== undefined ? "partialDiff" : "recordOnly",
			})));
		}
		// 委派可能只指向轮次，消息目录与用量曲线共用完整快照上的归属，不依赖当前页是否包含父项
		if (delegated.size) {
			const descendants = new Map<string, string[]>();
			for (const edge of trace.relations) if (edge.kind === "contains" && edge.confidence === "confirmed") {
				const ids = descendants.get(edge.from) ?? [];
				ids.push(edge.to);
				descendants.set(edge.from, ids);
			}
			for (const id of delegated) {
				for (const child of descendants.get(id) ?? []) delegated.add(child);
			}

			// 只标记跨页消息查询读取的摘要，原始详情与定位校验值保持不变
			const markMessage = db.prepare("UPDATE activity SET brief=json_set(brief,'$.delegatedMessage',json('true')) WHERE id=?");
			for (const row of trace.entities) {
				if ((row.kind === "message.user" || row.kind === "message.assistant") && delegated.has(row.id)) markMessage.run(row.id);
			}
		}
		tokens.finish(delegated);
		const measurements = readings(trace.measurements);
		const record = db.prepare("INSERT INTO usage VALUES((SELECT n FROM activity WHERE id=?),?)");
		for (const item of measurements) record.run(item.subject, JSON.stringify(visibleRecord(item)));
		db.exec("CREATE INDEX usage_by_event ON usage(n)");
		const overview: IOverview = {
			actors: trace.actors, artifacts: trace.artifacts, measurements: [], relations: [],
			revisions: trace.revisions.map(r => ({ ...r, before: undefined, after: undefined, patch: undefined, evidence: undefined })),
			diagnostics: trace.diagnostics.map(d => ({ ...d, evidence: d.evidence?.map(r => ({ ...r, raw: undefined })) })),
		};
		const visible = visibleRecord(overview);
		visible.actors = trace.actors.map(safeActor);

		// 展开单个实体时仅查其版本和文件索引，状态中的历史版本也可按标识回查
		db.exec(`CREATE TABLE version_index(id TEXT PRIMARY KEY,entity TEXT,summary TEXT);
			CREATE INDEX version_owner ON version_index(entity);
			CREATE TABLE artifact_index(id TEXT PRIMARY KEY,summary TEXT);`);
		const version = db.prepare("INSERT INTO version_index VALUES(?,?,?)");
		for (const row of visible.revisions) version.run(row.id, row.entity, JSON.stringify(row));
		const artifact = db.prepare("INSERT INTO artifact_index VALUES(?,?)");
		for (const row of visible.artifacts) artifact.run(row.id, JSON.stringify(row));

		const compact: IOverview = { actors: visible.actors, artifacts: [], revisions: [], measurements: [], relations: [],
			issues: Number(db.prepare("SELECT count(DISTINCT issue) AS count FROM points WHERE issue IS NOT NULL").get()!.count),
			diagnosticCount: visible.diagnostics.length, noteCount: visible.diagnostics.filter(row => row.severity === "info").length,
			diagnostics: visible.diagnostics.slice(0, 20).map(({ message, severity, entity, messageRef, code, args }) =>
				({ message: message.slice(0, 240), severity, entity, messageRef, code, args })) };
		db.prepare("INSERT INTO compact VALUES(?)").run(JSON.stringify(compact));
		// 两组大集合已逐行遮盖并按原序落库，避免在 V8 中再次展开完整图和复制巨型字符串
		db.prepare("INSERT INTO overview SELECT json_set(?, '$.relations'," +
			" (SELECT json_group_array(json(body)) FROM (SELECT body FROM edges ORDER BY n)), '$.measurements'," +
			" (SELECT json_group_array(json(summary)) FROM (SELECT summary FROM usage ORDER BY rowid)))").run(JSON.stringify(visible));
		extra?.(db);
		db.exec("COMMIT");
	} finally {
		db.close();
	}
}

/** 按需打开发布后的只读快照 */
export class IndexStore extends SnapshotReader {
	/**
	 * 打开宿主完成发布的数据库
	 * @param file 快照索引位置
	 */
	constructor(file: string) {
		// 先核验派生索引的格式，任何旧表都不能进入摘要和详情查询
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			if (db.prepare("PRAGMA user_version").get()?.user_version !== snapshotSchema) throw new ContractError("snapshot.version");
			super(db, () => setImmediate());
		} catch (error) {
			db.close();
			throw error;
		}
	}

	/** 复用已打开的索引前核验文件和操作表版本，缺失或已过期时由宿主重新构建 */
	currentSchema() {
		return this.db.prepare("PRAGMA user_version").get()?.user_version === snapshotSchema &&
			this.db.prepare("SELECT schema FROM snapshot").get()?.schema === snapshotSchema;
	}

	/**
	 * 定位本次快照中已登记的原始图片字段
	 * @param entity 对话或工具结果的活动标识
	 * @param index 此活动内从 0 开始的图片序号
	 */
	image(entity: string, index: number): IImageLocation | undefined {
		const row = this.db.prepare("SELECT location FROM image_fields WHERE entity=? AND ordinal=?").get(entity, index);
		return row && JSON.parse(String(row.location));
	}

	/** 从已发布的只读投影收集演示或测试需要的记录，省略来源私有参数和关联键 */
	trace(): TTrace {
		const { actors, artifacts, relations, measurements, diagnostics } = this.summary();
		const entities: IDecodedEntity[] = [];
		for (const row of this.db.prepare("SELECT full FROM activity ORDER BY n").iterate()) entities.push(JSON.parse(String(row.full)));
		const revisions = this.db.prepare("SELECT body FROM revision").all().map(row => JSON.parse(String(row.body)));
		return { actors, artifacts, relations, measurements, diagnostics, entities, revisions };
	}

	/**
	 * 列出实体参与的所有关联
	 * @param id 当前对象
	 */
	keys(id: string): string[] {
		return this.db.prepare("SELECT key FROM lookup WHERE id=?").all(id).map(r => String(r.key));
	}

	/**
	 * 对同一批键一次性核对候选
	 * @param keys 已编码的限定键
	 */
	matches(keys: string[]): string[] {
		return this.db.prepare("SELECT DISTINCT id FROM lookup WHERE key IN (SELECT value FROM json_each(?))").all(JSON.stringify(keys)).map(r => String(r.id));
	}
}
