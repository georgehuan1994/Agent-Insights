import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { ICorrelationKey, IEntity, IEvidenceRef, IMeasurement, IRevision } from "@agent-insights/sdk";
import type { TTrace } from "./contract.js";
import type { IDetail, IOverview, IPage, IRow } from "./protocol.js";
import { searchable, searchMatch, searchTerms, toolPeers, toolValues, type ISearchTerm } from "./search.js";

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
		const peers = plugin === "claude" ? toolPeers(trace.entities) : undefined;
		for (const [n, item] of trace.entities.entries()) {
			const { keys, evidence, ...values } = item;
			const row = safe(values);
			const refs = evidence.map(protect);

			// 若宿主进一步遮盖了正文，不能沿用插件提前截取的片段，尤其是被截断的凭据
			if (row.text !== item.text && row.attributes) delete row.attributes.preview;

			// 插件可传入长路径、查询表达式等完整字段，列表只保留遮盖后的短预览
			if (row.attributes && typeof row.attributes.preview === "string" && row.attributes.preview.length > 256) {
				row.attributes.preview = shortPreview(row.attributes.preview);
			}
			const attributes = Object.fromEntries(Object.entries(row.attributes ?? {}).filter(([, v]) => typeof v === "boolean" || typeof v === "number" || (typeof v === "string" && v.length <= 256)));

			// 提示只进入列表摘要，避免重复存储大段正文或改变活动的定位校验值
			if (row.kind === "context" && row.text && row.attributes) delete row.attributes.preview;
			if (!attributes.preview && (row.kind === "tool" || row.kind === "tool.result")) attributes.preview = operationPreview(row);
			const full = JSON.stringify({ ...row, evidence: refs });
			// 纯展示译文不参与活动定位，插件补充翻译后旧链接仍指向同一条证据
			const stable = row.titleMessage ? JSON.stringify({ ...row, titleMessage: undefined, evidence: refs }) : full;
			const anchor = createHash("sha256").update(stable).digest("base64url").slice(0, 22);

			// 配对及搜索只改变列表投影，保持完整详情、证据顺序和旧定位链接稳定
			const peer = peers?.get(n);
			const toolName = peer !== undefined && row.kind === "tool.result" ? safe(trace.entities[peer]!.title) : undefined;
			const brief: IRow = { ...row, text: row.text?.slice(0, 240), attributes, anchor, toolName, match: undefined };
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

/**
 * 构造单项条件，字段名、定位位置和筛选值均作为参数绑定
 * @param term 已区分内容和结构的条件
 * @param params 按占位符顺序追加的查询参数
 */
function condition(term: ISearchTerm, params: (string | number)[]) {
	const { field, value, line, block } = term;
	if (line !== undefined) {
		params.push(line, value);
		if (block !== undefined) params.push(block);
		return "EXISTS (SELECT 1 FROM json_each(full,'$.evidence') e WHERE json_extract(e.value,'$.line')=? AND instr(lower(json_extract(e.value,'$.path')),?)>0" +
			(block !== undefined ? " AND json_extract(e.value,'$.block')=?" : "") + ")";
	}
	if (!field) {
		params.push(value);
		return "instr(search,?)>0";
	}
	if (field === "duration") {
		const duration = /^(>=|<=|>|<|=)?([\d.]+)(ms|s|m)?$/.exec(value);
		if (duration && Number.isFinite(Number(duration[2]))) {
			params.push(Number(duration[2]) * (duration[3] === "m" ? 60000 : duration[3] === "s" ? 1000 : 1));
			return "coalesce(json_extract(brief,'$.duration'),json_extract(brief,'$.end')-json_extract(brief,'$.start')) " + (duration[1] ?? "=") + " ?";
		}
	}
	if (field === "type") {
		params.push(value, value);
		return "(lower(json_extract(brief,'$.kind'))=? OR lower(json_extract(brief,'$.type'))=?)";
	}
	if (field === "status") {
		params.push(value);
		return "json_extract(brief,'$.outcome')=?";
	}
	if (field === "agent") {
		params.push(value);
		return "instr(lower(json_extract(brief,'$.actor')),?)>0";
	}

	// 普通插件沿用原属性查询，已确认的调用只按输入查找，标准流取自对应的行级回执
	params.push(field, field === "file" ? "path" : field === "model" ? "model.name" : field, value);
	const attribute = "EXISTS (SELECT 1 FROM json_each(full,'$.attributes') f WHERE lower(f.key) IN (?,?) AND instr(lower(CAST(f.value AS TEXT)),?)>0)";
	if (!term.content) return attribute;
	if (field === "input") {
		// 按实际参数值匹配，避免 JSON 序列化将路径分隔符和引号重复转义
		params.push(value);
		return "(CASE WHEN peer IS NULL THEN " + attribute + " ELSE kind='tool' AND EXISTS " +
			"(SELECT 1 FROM json_tree(full,'$.attributes.input') i WHERE instr(lower(CAST(i.atom AS TEXT)),?)>0) END)";
	}
	const kind = field === "command" ? "tool" : "tool.result";
	const prefix = field === "stdout" || field === "stderr" ? "$.attributes.receipt." : "$.attributes.";
	params.push(kind, prefix + field, value);
	return "(CASE WHEN peer IS NULL THEN " + attribute + " ELSE kind=? AND instr(lower(CAST(json_extract(full,?) AS TEXT)),?)>0 END)";
}

/**
 * 对每行独立应用结构化条件，多项正文条件用各自的位记录两端的覆盖情况
 * @param q 查询表达式，调用前已限制为至多 32 个词
 */
function conditions(q: string) {
	const terms = searchTerms(q);
	const content = terms.filter(term => term.content);
	if (content.length > 32) throw new Error("搜索条件过长");
	const params: (string | number)[] = [];
	const clauses = content.map(term => condition(term, params));
	const filters = terms.filter(term => !term.content).map(term => condition(term, params));
	const range = [...filters, "n>=?", "n<?"].join(" AND ");

	// 单个关键词或纯字段筛选无需核对另一端
	const all = 2 ** content.length - 1;
	if (content.length < 2) {
		return { sql: "SELECT n FROM activity WHERE " + [...clauses, range].join(" AND ") + " ORDER BY n", params, content, all };
	}

	// 仅传回完整命中和可参与跨端匹配的非空部分，避免将大段输出送入 JS
	const mask = clauses.map((clause, i) => "(CASE WHEN " + clause + " THEN " + 2 ** i + " ELSE 0 END)").join("+");
	const sql = "SELECT * FROM (SELECT n,id,peer," + mask + " AS hits FROM activity WHERE " + range + ")" +
		" WHERE hits=" + all + " OR (peer IS NOT NULL AND hits>0) ORDER BY n";
	return { sql, params, content, all };
}

/** 按需打开发布后的只读快照 */
export class IndexStore {
	/** 只读查询连接 */
	private db: DatabaseSync;

	/** 限制同一搜索连续翻页时的重复扫描 */
	private last?: {
		/** 上次查询的完整条件 */
		q: string;

		/** 与条件匹配的物理行号 */
		rows: number[];

		/** 共同满足条件的两行各自指向同一结果 ID，分页时保持一致 */
		targets: Map<number, string>;

		/** 当前页可用于生成关键词片段的正文条件 */
		content: ISearchTerm[];
	};

	/**
	 * 打开宿主完成发布的数据库
	 * @param file 快照索引位置
	 */
	constructor(file: string) {
		this.db = new DatabaseSync(file, { readOnly: true });
	}

	/** 释放查询连接 */
	close() { this.db.close(); }

	/** 提供渲染所需的轻量级关联和统计资料 */
	summary(): IOverview {
		return JSON.parse(String(this.db.prepare("SELECT body FROM overview").get()?.body));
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
	 * 读取当前窗口以及查询匹配数
	 * @param q 搜索条件
	 * @param offset 结果起点
	 * @param limit 页长度
	 * @param signal 翻页、筛选切换或离开任务时的取消信号
	 */
	async page(q: string, offset: number, limit: number, signal?: AbortSignal): Promise<IPage> {
		signal?.throwIfAborted();
		if (!q) return {
			total: Number(this.db.prepare("SELECT count(*) AS n FROM activity").get()?.n),
			items: this.db.prepare("SELECT brief FROM activity WHERE n>=? ORDER BY n LIMIT ?").all(offset, limit).map(r => JSON.parse(String(r.brief))),
		};
		if (q.length > 1024 || q.trim().split(/\s+/).length > 32) throw new Error("搜索条件过长");
		if (this.last?.q !== q) {
			const { sql, params, content, all } = conditions(q);

			// 按主键区间扫描，让无命中的查询也能定期响应取消及其他请求
			const rows: number[] = [];
			const targets = new Map<number, string>();
			const partial = new Map<number, number>();
			const last = Number(this.db.prepare("SELECT max(n) AS n FROM activity").get()?.n ?? -1);
			const statement = this.db.prepare(sql);
			for (let start = 0; start <= last; start += 1024) {
				if (start) await setImmediate();
				signal?.throwIfAborted();
				for (const row of statement.all(...params, start, start + 1024)) {
					const n = Number(row.n);
					if (row.hits === undefined || row.hits === all) {
						rows.push(n);
						continue;
					}

					// 仅当两端都无法独立满足条件时合并，按结果 ID 导航，避免并行调用之间串配
					const peer = Number(row.peer);
					if (peer > n) partial.set(n, Number(row.hits));
					else {
						const first = partial.get(peer);
						if (first === undefined || ((first | Number(row.hits)) >>> 0) !== all) continue;
						targets.set(peer, String(row.id));
						targets.set(n, String(row.id));
						rows.push(peer, n);
					}
				}
			}
			if (targets.size) rows.sort((a, b) => a - b);
			this.last = { q, rows, targets, content };
		}
		const { rows, targets, content } = this.last;

		// 命中工具名或短属性时直接使用摘要，缺少正文才逐条读取本页的完整活动
		const items: IRow[] = [];
		const full = this.db.prepare("SELECT full FROM activity WHERE n=?");
		const page = this.db.prepare("SELECT n,brief,peer FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n");
		for (const item of page.iterate(JSON.stringify(rows.slice(offset, offset + limit)))) {
			const row: IRow = JSON.parse(String(item.brief));
			if (content.length) {
				const n = Number(item.n);
				const target = targets.get(n);
				const paired = item.peer !== null;
				const match = (content.length === 1 ? searchMatch(row, content, paired, row.toolName) : undefined) ??
					searchMatch(JSON.parse(String(full.get(n)!.full)), content, paired, row.toolName);
				if (match || target) row.match = target ? { ...match, target } : match;
			}
			items.push(row);
		}
		return { total: rows.length, items };
	}

	/**
	 * 读取已配对工具结果的原请求，避免重复传输完整输出和双方证据
	 * @param id 当前快照中的结果活动 ID
	 * @returns 已脱敏的工具名和输入，无法唯一确认时返回空值
	 */
	request(id: string): IDetail["request"] {
		const row = this.db.prepare("SELECT json_extract(r.brief,'$.toolName') AS name, c.full -> '$.attributes.input' AS input," +
			" json_extract(c.full,'$.attributes.command') AS command FROM activity r JOIN activity c ON c.n=r.peer WHERE r.id=? AND r.kind='tool.result'").get(id);
		if (!row || typeof row.name !== "string") return;
		const input = row.input === null ? undefined : JSON.parse(String(row.input));
		const command = typeof row.command === "string" && row.command !== input?.command && row.command !== input ? row.command : undefined;
		const request: IDetail["request"] = { toolName: row.name };
		if (input !== undefined) request.input = input;
		if (command !== undefined) request.command = command;
		return request;
	}

	/**
	 * 返回选中对象及证据
	 * @param id 对象键
	 */
	entity(id: string): IEntity | undefined {
		const row = this.db.prepare("SELECT full FROM activity WHERE id=?").get(id);
		return row ? JSON.parse(String(row.full)) : undefined;
	}

	/**
	 * 读取文件版本正文
	 * @param id 版本键
	 */
	revision(id: string): IRevision | undefined {
		const row = this.db.prepare("SELECT body FROM revision WHERE id=?").get(id);
		return row ? JSON.parse(String(row.body)) : undefined;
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

	/**
	 * 按同一执行流的事件边界重建最后可确认的状态，不猜测异步事件的先后
	 * @param item 选中对象
	 * @param before 是否排除当前事件
	 */
	state(item: IEntity, before: boolean) {
		const op = before ? "<" : "<=";
		const clock = item.clock ?? "unix";
		const at = before ? item.start : item.end ?? (item.start !== undefined ? item.start + (item.duration ?? 0) : undefined);
		const ordinal = Number(this.db.prepare("SELECT n FROM activity WHERE id=?").get(item.id)?.n);
		// 区间结束后可见其间完成的子活动，独立时钟不合并，缺少时刻才回退到记录顺序
		const when = at === undefined ? "a.n " + op + " ?" :
			"(coalesce(a.end,a.start) " + op + " ? OR (a.end IS NULL AND a.start IS NULL AND a.n " + op + " ?))";
		const args = at === undefined ? [ordinal] : [at, ordinal];
		const rows = this.db.prepare("SELECT brief FROM activity a WHERE " + when +
			" AND (actor IS ? OR actor IS NULL) AND clock=? AND kind IN ('permission','model','context','compaction','file') ORDER BY n DESC LIMIT 32")
			.all(...args, item.actor ?? null, clock).map(r => JSON.parse(String(r.brief)) as IRow);
		const active = at === undefined ? [] : this.db.prepare("SELECT brief FROM activity WHERE clock=? AND start " + op + " ? AND end>? AND id<>? LIMIT 40")
			.all(clock, at, at, item.id).map(r => JSON.parse(String(r.brief)) as IRow);
		// 从稀疏的版本表和读数表按主键回查活动，避免无读数时扫描整个时钟域
		const files = this.db.prepare("SELECT summary, max(f.n) FROM file_state f CROSS JOIN activity a ON a.n=f.n WHERE a.clock=? AND " +
			when + " GROUP BY artifact ORDER BY max(f.n) DESC LIMIT 50").all(clock, ...args).map(r => JSON.parse(String(r.summary)));
		const usage = this.db.prepare("SELECT summary FROM usage u CROSS JOIN activity a ON a.n=u.n WHERE a.clock=? AND (actor IS ? OR actor IS NULL) AND " +
			when + " ORDER BY u.n DESC LIMIT 20").all(clock, item.actor ?? null, ...args).map(r => JSON.parse(String(r.summary)) as IMeasurement);
		return { "边界": before ? "事件前" : "事件后", "执行者": item.actor ?? "未知", "同期活动": active.map(r => r.title),
			"活动执行者": [...new Set(active.flatMap(r => r.actor ? [r.actor] : []))],
			"进行中的工具": active.filter(r => r.kind === "tool" || r.kind === "command").map(r => r.title),
			"最近读数": usage.map(m => [m.metric, m.value, m.unit, m.mode, m.scope].join(" · ")),
			"最近文件版本": files,
			"最近的已知状态": rows.map(r => [r.kind, r.title, r.outcome, r.attributes?.model, r.attributes?.path].filter(Boolean).join(" · ")) };
	}
}
