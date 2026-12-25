import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { ICorrelationKey, IEntity, IEvidenceRef, IMeasurement } from "@agent-insights/sdk";
import type { TTrace } from "./contract.js";
import type { IActivitySummary, IOverview, IRow } from "./protocol.js";
import { commandSummary } from "./command-summary.js";
import { searchable, toolPeers, toolValues } from "./search.js";
import { SnapshotReader } from "./snapshot-reader.js";

const hidden = "〔内容已遮盖〕";
const protectedTag = /<(?:system(?:-reminder)?|developer(?:_instructions)?|env(?:ironment)?_variables|env|thinking|reasoning|attachment|input_image)\b/i;
const credentialLine = /^[ \t]*(?:api[_-]?key|password|authorization|cookie|access_token|refresh_token|token|secret)[ \t]*[:=][ \t]*[\w.+/=-]+[ \t]*$/gim;
const sensitive = /^(?:token|client[-_]?secret|private[-_]?key|env(?:ironment)?|credentials?|session[-_]?token|auth[-_]?token|id[-_]?token)$/i;
const serialized = /"(?:type|role)"\s*:\s*"(?:thinking|redacted_thinking|system|developer|base64|input_image|image|document)"|(?:client[-_]?secret|private[-_]?key|auth[-_]?token|session[-_]?token|id[-_]?token|["'](?:token|env|credentials))["']?\s*[:=]/i;
const privateKey = /^(?:password|secret|cookie|set-cookie|thinking|redacted_thinking|raw_content|encrypted_content|reasoning_content|signature|authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|developer_instructions|base_instructions|creator_(?:account|user)_id)$/i;
const privateText = /(?:<\|(?:im_start|channel)\|>|<system-reminder>|-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{12,}|(?:api[_-]?key|password|authorization|cookie|access_token|refresh_token|\btoken|secret)["']?\s*[:=]\s*["']?[^\s,}\]"]+|data:image\/[\w+.-]+;base64,|"(?:thinking|raw_content|encrypted_content|signature|developer_instructions|base_instructions)"\s*:|"role"\s*:\s*"(?:system|developer)")/i;

// 工具参数既可能直接嵌套，也可能以 JSON 字符串保存，草稿、附件和模型内部内容不进入公开索引
const internal = /^(?:draft|input[_-]?state|attachments?|reasoning[_-]?(?:text|content)|transformed[_-]?content)$/i;
const internalText = /"(?:draft|input[_-]?state|attachments?|reasoning[_-]?(?:text|content)|transformed[_-]?content)"\s*:/i;

/**
 * 将任何将进入缓存或浏览器的内容转换为可公开投影，禁止私密字段参与搜索
 * @param value 插件提供的可序列化数据
 */
export function safe<T>(value: T): T {
	return JSON.parse(JSON.stringify(value, (key, v) => {
		if (v != null && (privateKey.test(key) || internal.test(key) || sensitive.test(key) && typeof v !== "number")) return hidden;
		if (typeof v === "string") {
			const plain = v.replaceAll('\\"', '"');
			if (protectedTag.test(plain) || serialized.test(plain) || internalText.test(plain)) return hidden;
			if (privateText.test(plain)) {
				// 只从正文剔除独占一行的简单凭据，剩余文本再次整体检查，跨行或嵌套内容不能拆开绕过检查
				if (key === "text" && v.includes("\n")) {
					const cleaned = v.replace(credentialLine, hidden);
					if (!privateText.test(cleaned.replaceAll('\\"', '"'))) return cleaned;
				}
				return hidden;
			}
		}
		if (v && typeof v === "object" && ["system", "developer"].includes(v.role)) return { role: v.role, masked: true };
		if (v && typeof v === "object" && ["thinking", "redacted_thinking", "base64", "input_image", "image", "document"].includes(v.type)) {
			return { type: v.type, masked: true };
		}
		return v;
	}));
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
 * 从已遮盖的工具输入或输出中生成单行提示，不截取未经保护的原始参数
 * @param row 已通过宿主字段检查的活动
 * @returns 首段可见操作或结果，未识别的结构省略提示
 */
function operationPreview(row: Omit<IEntity, "keys" | "evidence">): string | undefined {
	const input = row.attributes?.input;
	const fields = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
	const value = row.kind === "tool.result" ? row.attributes?.output :
		fields ? fields.cmd ?? fields.command ?? fields.file_path ?? fields.path : input;
	return shortPreview(value);
}

/**
 * 从已保护的原始字段提取列表信息，在通用预览截断之前保留完整路径
 * @param row 已完成宿主脱敏的单条活动
 */
function activitySummary(row: Omit<IEntity, "keys" | "evidence">): IActivitySummary | undefined {
	const a = row.attributes;
	if (!a || !["command", "tool", "file", "copilot.toolCall"].includes(row.kind)) return;
	const command = commandSummary(row);
	if (command) return { command };

	// 文件工具的输入可能仅存在于嵌套参数中，返回文本和工作目录不能替代目标路径
	const input = a.input && typeof a.input === "object" ? a.input as Record<string, unknown> : undefined;
	const path = a.path ?? input?.file_path ?? input?.filePath ?? input?.path ?? a.readPath;
	const search = /^(?:grep|glob|findfiles|findtextinfiles|filesearch|grepsearch)$/i.test(
		String(a.toolName ?? a.toolId ?? row.title).replace(/^copilot_/, "").replaceAll("_", ""));
	const pattern = search ? shortPreview(a.pattern ?? a.query ?? input?.pattern ?? input?.query) : undefined;
	const glob = search ? shortPreview(a.glob ?? a.includePattern ?? input?.glob ?? input?.includePattern) : undefined;
	const target = typeof path === "string" && path.trim() ? path : undefined;
	if (target || pattern || glob) return { path: target, pattern, glob };
}

/**
 * 只将 Codex 在同轮内核实的单一工具返回关联到调用，不合并独立的命令执行项
 * @param trace 已按记录顺序排列的快照
 */
function codexPeers(trace: TTrace) {
	const positions = new Map<string, number>();
	for (const [index, row] of trace.entities.entries()) {
		if (row.kind === "tool" || row.kind === "tool.result") positions.set(row.id, index);
	}

	// 协议允许同一次调用分多次返回，这种情况下保留每个返回点
	const unique = new Map<number, number | undefined>();
	const outputs = new Map<number, number | undefined>();
	for (const relation of trace.relations) {
		if (relation.kind !== "contains" || relation.confidence !== "confirmed") continue;
		const from = positions.get(relation.from);
		const to = positions.get(relation.to);
		if (from === undefined || to === undefined) continue;
		const call = trace.entities[from]!;
		const result = trace.entities[to]!;
		if (call.kind !== "tool" || result.kind !== "tool.result" || call.actor !== result.actor || call.sequence >= result.sequence) continue;
		unique.set(from, unique.has(from) ? undefined : to);
		outputs.set(to, outputs.has(to) ? undefined : from);
	}
	const pairs = new Map<number, number>();
	for (const [call, result] of unique) {
		if (result === undefined || outputs.get(result) !== call) continue;
		pairs.set(call, result);
		pairs.set(result, call);
	}
	return pairs;
}

/**
 * 对原文优先进行字段级遮盖，未改动的记录保留原始字节对应的文本
 * @param ref 已经由解析插件限定可见范围的证据
 */
function protect(ref: IEvidenceRef): IEvidenceRef {
	const raw = ref.raw;
	if (!raw) return safe(ref);
	let visible = safe(raw);
	try {
		const data = JSON.parse(raw);
		const cleaned = safe(data);
		if (JSON.stringify(cleaned) !== JSON.stringify(data)) visible = JSON.stringify(cleaned);
	} catch {
		// 纯文本不尝试补齐为 JSON
	}
	return { ...safe({ ...ref, raw: undefined }), raw: visible, masked: ref.masked || visible !== raw };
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
export function readings(rows: IMeasurement[]): IMeasurement[] {
	const latest = new Map<string, IMeasurement>();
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
 * @param plugin 已核验的来源插件 ID，缺省时不推断工具配对
 */
export function publish(file: string, trace: TTrace, plugin?: string): void {
	const db = new DatabaseSync(file);
	try {
		db.exec(`PRAGMA journal_mode=MEMORY;
			BEGIN;
			CREATE TABLE activity(n INTEGER PRIMARY KEY,id TEXT UNIQUE,brief TEXT,full TEXT,search TEXT,actor TEXT,clock TEXT,kind TEXT,start REAL,end REAL,peer INTEGER);
			CREATE TABLE lookup(key TEXT,id TEXT,PRIMARY KEY(key,id));
			CREATE TABLE revision(id TEXT PRIMARY KEY,body TEXT);
			CREATE TABLE file_state(artifact TEXT,n INTEGER,summary TEXT,PRIMARY KEY(artifact,n));
			CREATE TABLE usage(n INTEGER,summary TEXT);
			CREATE TABLE overview(body TEXT);`);
		const put = db.prepare("INSERT INTO activity VALUES(?,?,?,?,?,?,?,?,?,?,?)");
		const link = db.prepare("INSERT OR IGNORE INTO lookup VALUES(?,?)");
		const names = new Map(trace.actors.map(a => [a.id, a.name]));
		trace.entities.sort((a, b) => a.sequence - b.sequence);
		const peers = plugin === "claude" ? toolPeers(trace.entities) : plugin === "codex" ? codexPeers(trace) : undefined;
		for (const [n, item] of trace.entities.entries()) {
			const { keys, evidence, ...values } = item;
			const row = safe(values);
			const refs = evidence.map(protect);

			// 若宿主进一步遮盖了正文，不能沿用插件提前截取的片段，尤其是被截断的凭据
			if (row.text !== item.text) {
				if (row.attributes) delete row.attributes.preview;
				delete row.previewMessages;
			}
			const activity = activitySummary(row);

			// 插件可传入长路径、查询表达式等完整字段，列表只保留遮盖后的短预览
			if (row.attributes && typeof row.attributes.preview === "string" && row.attributes.preview.length > 256) {
				row.attributes.preview = shortPreview(row.attributes.preview);
			}
			const attributes = Object.fromEntries(Object.entries(row.attributes ?? {}).filter(([, v]) => typeof v === "boolean" || typeof v === "number" || (typeof v === "string" && v.length <= 256)));

			// 提示只进入列表摘要，避免重复存储大段正文或改变活动的定位校验值
			if (row.kind === "context" && row.text && row.attributes) delete row.attributes.preview;
			if (!row.previewMessages?.length && !attributes.preview && (row.kind === "tool" || row.kind === "tool.result")) attributes.preview = operationPreview(row);
			const full = JSON.stringify({ ...row, evidence: refs });
			// 纯展示译文不参与活动定位，插件补充翻译后旧链接仍指向同一条证据
			const stable = row.titleMessage || row.previewMessages ?
				JSON.stringify({ ...row, titleMessage: undefined, previewMessages: undefined, evidence: refs }) : full;
			const anchor = createHash("sha256").update(stable).digest("base64url").slice(0, 22);

			// 配对及搜索只改变列表投影，保持完整详情、证据顺序和旧定位链接稳定
			const peer = peers?.get(n);
			const toolName = peer !== undefined && row.kind === "tool.result" ? safe(trace.entities[peer]!.title) : undefined;
			const peerId = peer === undefined ? undefined : trace.entities[peer]!.id;
			const brief: IRow = { ...row, text: row.text?.slice(0, 240), attributes, anchor, toolName, peerId, activity, match: undefined };
			const actor = safe(names.get(row.actor ?? "") ?? "");
			const fields = peer === undefined ? [row.title, row.text, row.kind, actor, JSON.stringify(row.attributes), ...refs.map(searchable)]
				: [row.kind, actor, ...Array.from(toolValues(row, toolName), ([, value]) => value)];
			const search = fields.join("\n").toLowerCase();
			put.run(n, row.id, JSON.stringify(brief), full, search,
				row.actor ?? null, row.clock ?? "unix", row.kind, row.start ?? null,
				row.end ?? (row.start !== undefined && row.duration !== undefined ? row.start + row.duration : null), peer ?? null);
			for (const key of keys ?? []) if (key.value) link.run(identity(key), row.id);
		}
		// 最近状态及并发区间单独建索引，检查器不必在每次点击时反序列化所有活动
		db.exec(`CREATE INDEX by_object ON lookup(id);
			CREATE INDEX intervals ON activity(clock,end,start) WHERE end IS NOT NULL;
			CREATE INDEX states ON activity(clock,n) WHERE kind IN ('permission','model','context','compaction','file');`);
		const add = db.prepare("INSERT INTO revision VALUES(?,?)");
		const remember = db.prepare("INSERT OR REPLACE INTO file_state VALUES(?,(SELECT n FROM activity WHERE id=?),?)");
		const paths = new Map(trace.artifacts.map(a => [a.id, a.path]));
		for (const item of trace.revisions) {
			add.run(item.id, JSON.stringify(safe(item)));
			remember.run(item.artifact, item.entity, JSON.stringify(safe({
				路径: paths.get(item.artifact), 版本: item.id, 检查点: item.checkpoint, 生效: item.active,
				材料: item.after !== undefined ? "修改后内容" : item.patch !== undefined ? "局部差异" : "仅有记录",
			})));
		}
		const measurements = readings(trace.measurements);
		const record = db.prepare("INSERT INTO usage VALUES((SELECT n FROM activity WHERE id=?),?)");
		for (const item of measurements) record.run(item.subject, JSON.stringify(safe(item)));
		db.exec("CREATE INDEX usage_by_event ON usage(n)");
		const overview: IOverview = {
			actors: trace.actors, artifacts: trace.artifacts, measurements,
			relations: trace.relations.map(r => ({ ...r, evidence: undefined })),
			revisions: trace.revisions.map(r => ({ ...r, before: undefined, after: undefined, patch: undefined, evidence: undefined })),
			diagnostics: trace.diagnostics.map(d => ({ ...d, evidence: d.evidence?.map(r => ({ ...r, raw: undefined })) })),
		};
		db.prepare("INSERT INTO overview VALUES(?)").run(JSON.stringify(safe(overview)));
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
		super(new DatabaseSync(file, { readOnly: true }), () => setImmediate());
	}

	/** 从已发布的只读投影重建独立分析器需要的事实，省略来源私有参数和关联键 */
	trace(): TTrace {
		const { actors, artifacts, relations, measurements, diagnostics } = this.summary();
		const entities: IEntity[] = [];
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
