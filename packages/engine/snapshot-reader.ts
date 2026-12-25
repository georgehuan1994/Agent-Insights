import { ContractError, type IEntity, type IMeasurement, type IRevision } from "@agent-insights/sdk";
import type { IDetail, IOverview, IPage, IRow } from "./protocol.js";
import { searchMatch, searchTerms, type ISearchTerm } from "./search.js";
import { readProjection } from "./projection-reader.js";
import { operationPage, type IEndpoint, type IOperationQuery } from "./operation-query.js";
import { searchDocuments } from "./fact-search.js";
import { statistics, type IStatsOptions } from "./statistics.js";
import type { IProjection } from "./projection.js";
import { decorate, timelinePage, windowRows, type IWindow } from "./window.js";

/** 快照查询所需的 SQLite 绑定值 */
export type TBinding = string | number | null;

/** 本地和浏览器共用的只读查询语句 */
interface IQuery {
	/**
	 * 读取匹配的首行，无结果时返回 undefined
	 * @param values 按占位符排列的参数
	 */
	get(...values: TBinding[]): Record<string, unknown> | undefined;

	/**
	 * 读取当前查询窗口的所有行
	 * @param values 按占位符排列的参数
	 */
	all(...values: TBinding[]): Record<string, unknown>[];

	/**
	 * 按查询顺序遍历指定窗口
	 * @param values 按占位符排列的参数
	 */
	iterate(...values: TBinding[]): Iterable<Record<string, unknown>>;
}

/** Node.js 与浏览器内存数据库的只读接口 */
export interface IQueryDatabase {
	/**
	 * 准备一条只读语句
	 * @param sql 宿主生成的参数化查询
	 */
	prepare(sql: string): IQuery;

	/** 关闭数据库并释放当前快照 */
	close(): void;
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

/** 复用本地索引的筛选、工具回执配对、分页及事件状态查询 */
export class SnapshotReader {
	/** 当前版本的规范图，空值表示旧版来源没有提供类型化事实 */
	private projected?: IProjection | null;

	/** 是否已有按实体和操作定位的端点表 */
	private indexed?: boolean;

	/** 仅保留最近一次扫描的匹配端点及行号，翻页无需重新读取正文 */
	private factHits?: {
		/** 当前查询表达式 */
		q: string;

		/** 由各事实实际命中的证据坐标 */
		hits: Map<number, IEndpoint[]>;

		/** 按原始顺序排列的命中活动行号 */
		rows: number[];
	};

	/** 已打开的只读数据库 */
	protected readonly db: IQueryDatabase;

	/** 长查询在两个扫描窗口之间让出执行权，接收取消信号 */
	private readonly pause: () => Promise<void>;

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
	 * 为单份不可变快照创建查询器，搜索缓存只归当前连接所有
	 * @param db 宿主打开的只读快照
	 * @param pause 宿主在分页扫描期间处理其他请求的调度方法
	 */
	constructor(db: IQueryDatabase, pause: () => Promise<void>) {
		this.db = db;
		this.pause = pause;
	}

	/** 释放查询连接 */
	close() {
		this.projected = null;
		this.factHits = undefined;
		this.last = undefined;
		this.db.close();
	}

	/** 按需读取已发布的规范图，后续范围和查询使用相同的身份集合 */
	projection() {
		if (this.projected === undefined) this.projected = readProjection(this.db) ?? null;
		return this.projected ?? undefined;
	}

	/**
	 * 将实体内的事实反向定位到同一次操作的完整端点集合
	 * @param id 当前版本的实体 ID
	 */
	endpoints(id: string) {
		this.indexed ??= !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints_v2'").get();
		if (!this.indexed) return;
		return this.db.prepare("SELECT body FROM endpoints_v2 WHERE op IN (SELECT op FROM endpoints_v2 WHERE entity=?) ORDER BY n")
			.all(id).map(row => JSON.parse(String(row.body)) as IEndpoint);
	}

	/**
	 * 按身份和作用域返回操作、尝试或逐条时序命中
	 * @param options 查询范围、字段与分页
	 */
	operations(options: IOperationQuery = {}) {
		const projection = this.projection();
		if (projection) return operationPage(projection, options);
	}

	/**
	 * 使用同一份规范图计算统计，旧版来源缺少事实时不产生虚假零值
	 * @param options 历史、参与者、子树和时间范围
	 */
	statistics(options: IStatsOptions = {}) {
		const projection = this.projection();
		if (projection) return statistics(projection, options);
	}

	/**
	 * 提供指定范围的关联和统计资料
	 * @param compact 首屏只取参与者和有界诊断
	 */
	summary(compact = false): IOverview {
		return JSON.parse(String(this.db.prepare(compact ? "SELECT body FROM compact" : "SELECT body FROM overview").get()?.body));
	}

	/**
	 * 读取一个时间轴窗口
	 * @param options 视口坐标和定位实体
	 * @param limit 当前宽度允许展示的最大代表行数
	 */
	timeline(options: IWindow, limit: number) {
		return timelinePage(this.db, options, limit);
	}

	/**
	 * 读取当前窗口以及查询匹配数
	 * @param q 原始搜索条件，如 `command:python3 output:-320`，空串返回未筛选列表
	 * @param offset 当前页首行在结果中的下标，从 0 开始
	 * @param limit 当前页最多返回的活动行数
	 * @param signal 翻页、筛选切换或离开任务时的取消信号
	 * @param options 大入口的坐标、异常筛选和可见页定位
	 * @returns 按执行顺序排列的活动页，组合命中的请求和结果分别占一行
	 */
	async page(q: string, offset: number, limit: number, signal?: AbortSignal, options?: IWindow): Promise<IPage> {
		signal?.throwIfAborted();
		if (!q && options) {
			// 可见文本检索在展示层匹配，回取只接受有界、严格递增的快照内行号
			const positions = options.positions;
			if (positions && (positions.length > Math.min(limit, 1000) || positions.some((n, i) =>
				!Number.isSafeInteger(n) || n < 0 || (i > 0 && n <= positions[i - 1]!)))) throw new ContractError("query.range");
			const { rows, ...page } = positions
				? { rows: positions, offset: 0, total: positions.length }
				: windowRows(this.db, options, offset, limit);
			const items = this.db.prepare("SELECT brief FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n")
				.all(JSON.stringify(rows)).map(r => JSON.parse(String(r.brief)));
			if (options.scan) return { ...page, items, positions: rows };
			return decorate(this.db, { ...page, items }, options);
		}
		if (!q) return {
			total: Number(this.db.prepare("SELECT count(*) AS n FROM activity").get()?.n),
			items: this.db.prepare("SELECT brief FROM activity WHERE n>=? ORDER BY n LIMIT ?").all(offset, limit).map(r => JSON.parse(String(r.brief))),
		};
		if (q.length > 1024 || q.trim().split(/\s+/).length > 32) throw new Error("搜索条件过长");

		// 类型化条件从事实命中反查实体，禁止回退到旧版单一配对或用实体跨度替代响应时间
		const fields = ["input", "output", "duration", "executionduration", "reportedduration", "command", "script", "role",
			"file", "intent", "effect", "action", "status", "requeststatus", "executionstatus", "tool", "exitcode", "step", "pattern"];
		const terms = searchTerms(q);
		this.indexed ??= !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints_v2'").get();
		if (this.indexed && terms.some(term => term.field && fields.includes(term.field))) {
			if (this.factHits?.q !== q) {
				const hits = await searchDocuments(this.db, terms, this.pause, signal);
				signal?.throwIfAborted();
				this.factHits = { q, hits, rows: [...hits.keys()].sort((a, b) => a - b) };
			}
			const { rows, hits } = this.factHits;
			const window = options && windowRows(this.db, options, offset, limit, rows);
			const lookup = this.db.prepare("SELECT brief FROM activity WHERE n=?");
			const items = (window?.rows ?? rows.slice(offset, offset + limit)).map(n => {
				const row: IRow = JSON.parse(String(lookup.get(n)!.brief));
				row.hits = hits.get(n)!;
				const first = row.hits[0]?.matches[0];
				if (first) row.match = { field: first.field, text: String(first.value),
					terms: terms.filter(term => !term.field || term.field === first.field).map(term => term.value) };
				return row;
			});
			if (!window || !options) return { total: rows.length, items };
			const { rows: _, ...page } = window;
			return decorate(this.db, { ...page, items }, options);
		}
		if (this.last?.q !== q) {
			const { sql, params, content, all } = conditions(q);

			// 按主键区间扫描，让无命中的查询也能定期响应取消及其他请求
			const rows: number[] = [];
			const targets = new Map<number, string>();
			const partial = new Map<number, number>();
			const last = Number(this.db.prepare("SELECT max(n) AS n FROM activity").get()?.n ?? -1);
			const statement = this.db.prepare(sql);
			for (let start = 0; start <= last; start += 1024) {
				if (start) await this.pause();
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
		const window = options && windowRows(this.db, options, offset, limit, rows, targets);

		// 命中工具名或短属性时直接使用摘要，缺少正文才逐条读取本页的完整活动
		const items: IRow[] = [];
		const full = this.db.prepare("SELECT full FROM activity WHERE n=?");
		const page = this.db.prepare("SELECT n,brief,peer FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n");
		for (const item of page.iterate(JSON.stringify(window?.rows ?? rows.slice(offset, offset + limit)))) {
			const row: IRow = JSON.parse(String(item.brief));
			if (content.length && !options?.compact) {
				const n = Number(item.n);
				const target = targets.get(n);
				const paired = item.peer !== null;
				const match = (content.length === 1 ? searchMatch(row, content, paired, row.toolName) : undefined) ??
					searchMatch(JSON.parse(String(full.get(n)!.full)), content, paired, row.toolName);
				if (match || target) row.match = target ? { ...match, target } : match;
			}
			items.push(row);
		}
		if (!window || !options) return { total: rows.length, items };
		const { rows: _, ...metadata } = window;
		return decorate(this.db, { ...metadata, items }, options);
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
	 * 为本机服务和浏览器只读演示生成一致的单入口详情，跨来源关联另由调用方核验
	 * @param id 当前快照内的活动 ID
	 * @param before 是否只查看活动发生前的状态
	 * @param compact 仅返回已遮盖摘要，不读取正文、回放证据或请求参数
	 * @param supplement 是否补齐分页入口在首屏省略的单项计量和版本资料
	 */
	detail(id: string, before: boolean, compact = false, supplement = false): IDetail | undefined {
		const brief = compact && this.db.prepare("SELECT brief FROM activity WHERE id=?").get(id);
		const entity: IEntity | undefined = compact ? brief ? { ...JSON.parse(String(brief.brief)), evidence: [] } : undefined : this.entity(id);
		if (!entity) return;
		const state = this.state(entity, before);
		const detail: IDetail = { entity, state, related: [], pending: false };
		if (supplement && !compact) detail.materials = this.materials(id, state.latestFileVersions.map(row => row.version));
		const points = this.endpoints(id);
		if (points?.length) detail.endpoints = points;
		if (compact) detail.truncated = true;
		else if (entity.kind === "tool.result") detail.request = this.request(id);
		return detail;
	}

	/**
	 * 从轻量索引提取当前检查器所需的局部概览，独立于列表的筛选和分页位置
	 * @param id 本次查看的活动
	 * @param recent 状态边界可见的最近版本标识
	 */
	private materials(id: string, recent: string[]): NonNullable<IDetail["materials"]> {
		const measurements = this.db.prepare("SELECT summary FROM usage WHERE n=(SELECT n FROM activity WHERE id=?) ORDER BY rowid")
			.all(id).map(row => JSON.parse(String(row.summary)));
		const revisions = this.db.prepare("SELECT summary FROM version_index WHERE entity=? OR id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
			.all(id, JSON.stringify(recent)).map(row => JSON.parse(String(row.summary)));
		const relations = this.db.prepare("SELECT body FROM edges WHERE src=? OR dst=? ORDER BY n")
			.all(id, id).map(row => JSON.parse(String(row.body)));
		// 文件版本本身已引用文件，来源不必再提供一条重复的直接关系
		const artifacts = this.db.prepare("SELECT summary FROM artifact_index WHERE id IN " +
			"(SELECT dst FROM edges WHERE src=? UNION SELECT value FROM json_each(?))")
			.all(id, JSON.stringify(revisions.map(row => row.artifact))).map(row => JSON.parse(String(row.summary)));
		return { measurements, revisions, relations, artifacts };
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
	 * 按同一执行流的事件边界重建最后可确认的状态，不猜测异步事件的先后
	 * @param item 选中对象
	 * @param before 是否排除当前事件
	 */
	state(item: IEntity, before: boolean): IDetail["state"] {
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

		// 同一活动可携带多条读数，固定按写入顺序倒排，避免不同 SQLite 版本选用不同索引后展示顺序变化
		const usage = this.db.prepare("SELECT summary FROM usage u CROSS JOIN activity a ON a.n=u.n WHERE a.clock=? AND (actor IS ? OR actor IS NULL) AND " +
			when + " ORDER BY u.n DESC, u.rowid DESC LIMIT 20").all(clock, item.actor ?? null, ...args).map(r => JSON.parse(String(r.summary)) as IMeasurement);

		// 以稳定字段和语言无关的值跨进程传递，保留插件消息供展示层实时切换语言
		return {
			boundary: before ? "before" : "after", actor: item.actor ?? null,
			concurrentActivities: active.map(({ title, titleMessage }) => ({ title, titleMessage })),
			activeParticipants: [...new Set(active.flatMap(r => r.actor ? [r.actor] : []))],
			runningTools: active.filter(r => r.kind === "tool" || r.kind === "command").map(({ title, titleMessage }) => ({ title, titleMessage })),
			latestReadings: usage, latestFileVersions: files,
			lastKnownState: rows.map(({ kind, title, titleMessage, outcome, attributes }) => ({
				kind, title, titleMessage, outcome, model: attributes?.model, path: attributes?.path
			}))
		};
	}
}
