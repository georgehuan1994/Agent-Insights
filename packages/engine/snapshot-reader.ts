import type { IActivityView, IMeasurementView, IRevisionView } from "./view.js";
import { ContractError } from "@agent-insights/sdk";
import type { IDetail, IOverview, IPage, IRow } from "./protocol.js";
import { searchMatch, searchTerms, type ISearchTerm } from "./search.js";
import { readProjection } from "./projection-reader.js";
import { compactionInfo, retainedPage } from "./compaction.js";
import { operationPage, type IEndpoint, type IOperationQuery } from "./operation-query.js";
import { searchDocuments } from "./fact-search.js";
import { statistics, type IStatsOptions } from "./statistics.js";
import type { IProjection } from "./projection.js";
import { decorate, timelinePage, windowRows, type IWindow } from "./window.js";
import { readingPlan, readingSlice, type IReadingFilter, type TReadingRow } from "./reading-plan.js";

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
	// 仅独立响应记录需要排除请求上回填的输出，同一载体的内联结果仍然可查
	const inline = "kind NOT IN ('tool','tool.result') OR (kind='tool' AND NOT EXISTS (SELECT 1 FROM edges WHERE dst=activity.id AND json_extract(body,'$.kind')='respondsTo'))";
	if (field === "input") {
		// 按实际参数值匹配，避免 JSON 序列化将路径分隔符和引号重复转义
		params.push(value);
		return "(CASE WHEN " + inline + " THEN " + attribute + " ELSE kind='tool' AND EXISTS " +
			"(SELECT 1 FROM json_tree(full,'$.attributes.input') i WHERE instr(lower(CAST(i.atom AS TEXT)),?)>0) END)";
	}
	const kind = field === "command" ? "tool" : "tool.result";
	const prefix = field === "stdout" || field === "stderr" ? "$.attributes.receipt." : "$.attributes.";
	params.push(kind, prefix + field, value);
	return "(CASE WHEN " + inline + " THEN " + attribute + " ELSE kind=? AND instr(lower(CAST(json_extract(full,?) AS TEXT)),?)>0 END)";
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
	const sql = "SELECT * FROM (SELECT n,id," + mask + " AS hits FROM activity WHERE " + range + ")" +
		" WHERE hits>0 ORDER BY n";
	return { sql, params, content, all };
}

/** 复用本地索引的筛选、工具回执配对、分页及事件状态查询 */
export class SnapshotReader {
	/** 当前版本的规范图，空值表示只构建了活动行索引 */
	private projected?: IProjection | null;

	/** 是否已有按实体和操作定位的端点表 */
	private indexed?: boolean;

	/** 按需读取的分页坐标，不包含原始内容、展示文案及长字段 */
	private coordinates?: TReadingRow[];

	/** 仅保留最近一次扫描的匹配端点及行号，翻页无需重新读取正文 */
	private factHits?: {
		/** 独立满足结构条件的规范执行身份 */
		executions: Set<string>;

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

	/**
	 * 仅读取请求相关的全局命中，原文检索、语言检索与结构查询共享同一行号
	 * @param q 稳定查询或空查询
	 * @param options 归属和时间范围
	 * @param visible 当前语言资源版本下的全量命中行
	 * @param signal 请求被新查询取代时取消
	 */
	async readingFilter(q: string, options: IWindow, visible?: number[], signal?: AbortSignal): Promise<IReadingFilter> {
		signal?.throwIfAborted();
		const { history, actor, issues, clock, start, end } = options;
		const filter: IReadingFilter = { unit: "entity", history, actor, issues, clock, start, end };
		if (visible) {
			filter.matches = new Map(visible.map(n => [n, []]));
		} else if (q) {
			// 复用批量检索生成的端点索引，零行请求不加载列表或原始详情
			await this.page(q, 0, 0, signal, undefined, filter);
			signal?.throwIfAborted();
		}
		return filter;
	}

	/**
	 * 按操作、实体或执行分页，单次最多载入目标页涉及的原始载体
	 * @param filter 本次读取的作用范围
	 * @param options 可见文字扫描及反向定位参数
	 * @param offset 零基起点
	 * @param limit 每页单位数
	 * @param signal 取消当前查询
	 * @param fact 需要揭示的原始事实
	 * @param q 原文检索回填命中摘要所用的表达式
	 */
	async readingPage(filter: IReadingFilter, options: IWindow, offset: number, limit: number, signal?: AbortSignal, fact?: string, q = ""): Promise<IPage> {
		signal?.throwIfAborted();
		// 语言扫描只按原始行读取，避免每千行重建全量操作计划以及解码其他页的活动
		if (options.scan && !filter.matches && filter.unit === "entity" && filter.start === undefined && !filter.issues) {
			const params = [filter.history ?? "current", filter.history ?? "current", filter.actor ?? null, filter.actor ?? null];
			const where = " WHERE (?='all' OR history=?) AND (? IS NULL OR actor=?)";
			const total = Number(this.db.prepare("SELECT count(*) AS n FROM points" + where).get(...params)?.n);
			const selected = this.db.prepare("SELECT n,brief FROM activity WHERE n IN (SELECT n FROM points" +
				where + " ORDER BY n LIMIT ? OFFSET ?) ORDER BY n").all(...params, limit, offset);
			return { total, offset, positions: selected.map(row => Number(row.n)), items: selected.map(row => JSON.parse(String(row.brief))) };
		}
		if (!this.coordinates) {
			const rows: TReadingRow[] = [];
			const read = this.db.prepare("SELECT body FROM reading WHERE n>=? ORDER BY n LIMIT 1024");
			while (true) {
				const segment = read.all(rows.length);
				for (const row of segment) rows.push(JSON.parse(String(row.body)));
				if (segment.length < 1024) break;
				await this.pause();
				signal?.throwIfAborted();
			}
			this.coordinates = rows;
		}
		const rows = this.coordinates;
		const plan = readingPlan(rows, filter);
		const { metadata, positions, page } = readingSlice(plan, rows, offset, limit, options.entity, fact, options.ordinal);
		const visible = new Set(page.map(group => group.id));
		const terms = searchTerms(q);
		const items: IRow[] = [];
		const full = this.db.prepare("SELECT full FROM activity WHERE n=?");
		const select = this.db.prepare("SELECT n,brief FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n");
		for (const item of select.iterate(JSON.stringify(positions))) {
			const row: IRow = JSON.parse(String(item.brief));
			const n = Number(item.n);
			// 多操作共用一行时只传本页对应端点，保留原下标供检查器与深链回查
			if (filter.unit !== "entity") row.endpoints = row.endpoints?.filter(p =>
				visible.has(filter.unit === "operation" ? "o:" + p.operation : "e:" + p.canonical));
			for (const point of row.endpoints ?? []) if (plan.contextFacts.has(point.fact)) point.context = true;
			// 内联事实按载体内原始顺序导航，避免字典序让尝试跳到提交之前
			const matched = filter.matches?.get(n);
			const byFact = matched?.length ? new Map(matched.map(hit => [hit.fact, hit])) : undefined;
			const hits = byFact && row.endpoints?.flatMap(p => byFact.get(p.fact) ?? []);
			if (plan.context.has(n)) row.context = true;
			if (hits?.length) {
				row.hits = hits.map(point => ({ ...point, context: plan.contextFacts.has(point.fact) }));
				const first = hits[0]!.matches[0];
				if (first) row.match = { field: first.field, text: String(first.value),
					terms: terms.filter(term => !term.field || term.field === first.field).map(term => term.value) };
			} else if (terms.some(term => term.content)) {
				const content = terms.filter(term => term.content);
				row.match = searchMatch(row, content, row.kind === "tool" || row.toolName !== undefined, row.toolName) ??
					searchMatch(JSON.parse(String(full.get(n)!.full)), content, row.kind === "tool" || row.toolName !== undefined, row.toolName);
			}
			items.push(row);
		}
		if (options.scan) return { ...metadata, positions, items };
		if (!filter.matches && !filter.issues && filter.start === undefined && filter.unit !== "execution") {
			// 锚点均在本行且每行至多属于一个不同的操作时，单位切换无需再次请求首页
			const seen = new Set<string>();
			metadata.aligned = rows.every(row => {
				if (!row.endpoints?.length) return true;
				const operation = row.endpoints[0]!.operation;
				if (seen.has(operation) || !row.endpoints.some(p => p.anchor) || row.endpoints.some(p => p.operation !== operation)) return false;
				seen.add(operation);
				return true;
			});
		}
		if (filter.unit === "execution") metadata.executions = page.map(item => item.id.slice(2));
		return decorate(this.db, { ...metadata, items }, options);
	}

	/**
	 * 返回对统计有效的命中身份，时间窗另由各指标按自己的时点计算
	 * @param filter 结构、显示摘要或异常筛选
	 * @param signal 主动取消请求
	 */
	async readingMatches(filter: IReadingFilter, signal?: AbortSignal) {
		if (!filter.issues && !filter.matches) return {};
		const entities = new Set<string>();
		const facts = filter.executions || filter.issues ? new Set<string>() : undefined;
		const read = this.db.prepare("SELECT n,body FROM reading WHERE n>=? ORDER BY n LIMIT 1024");
		for (let offset = 0; ; offset += 1024) {
			if (offset) await this.pause();
			signal?.throwIfAborted();
			const segment = read.all(offset);
			for (const item of segment) {
				const hits = filter.matches?.get(Number(item.n));
				if (filter.matches && !hits) continue;
				const row: TReadingRow = JSON.parse(String(item.body));
				const candidates = hits?.length ? hits : row.endpoints ?? [];
				const selected = candidates.filter(p => !filter.issues || p.outcome === "failed" || p.outcome === "denied" || p.outcome === "conflict");
				if (filter.issues && !selected.length && row.outcome !== "failed" && row.outcome !== "denied") continue;
				entities.add(row.id);
				for (const point of selected) facts?.add(point.fact);
			}
			if (segment.length < 1024) break;
		}
		return { entities, facts };
	}

	/** 释放查询连接 */
	close() {
		this.coordinates = undefined;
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
		this.indexed ??= !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints'").get();
		if (!this.indexed) return;
		return this.db.prepare("SELECT body FROM endpoints WHERE op IN (SELECT op FROM endpoints WHERE entity=?) ORDER BY n")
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
	 * 使用同一份规范图计算统计，只有活动行索引时不产生虚假零值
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
	 * @param scope 本次工作台查询私有的作用域，直接交付命中以防止并发扫描互相覆盖
	 * @returns 按执行顺序排列的活动页，组合命中的请求和结果分别占一行
	 */
	async page(q: string, offset: number, limit: number, signal?: AbortSignal, options?: IWindow, scope?: IReadingFilter): Promise<IPage> {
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

		// 类型化条件从事实命中反查实体，禁止回退到单一配对或用实体跨度替代响应时间
		const fields = ["input", "output", "duration", "executionduration", "reportedduration", "command", "script", "role",
			"file", "intent", "effect", "action", "status", "requeststatus", "executionstatus", "tool", "exitcode", "step", "pattern"];
		const terms = searchTerms(q);
		this.indexed ??= !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints'").get();
		if (this.indexed && terms.some(term => term.field && fields.includes(term.field))) {
			const key = JSON.stringify([q, scope?.history, scope?.actor]);
			if (this.factHits?.q !== key) {
				const executions = new Set<string>();
				const hits = await searchDocuments(this.db, terms, this.pause, signal, scope?.history, scope?.actor, executions);
				signal?.throwIfAborted();
				this.factHits = { q: key, executions, hits, rows: [...hits.keys()].sort((a, b) => a - b) };
			}
			const { rows, hits } = this.factHits;
			if (scope) {
				scope.matches = hits;
				scope.executions = this.factHits.executions;
				return { total: rows.length, items: [] };
			}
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
			const partial = new Map<string, [number, number]>();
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
					partial.set(String(row.id), [n, Number(row.hits)]);
				}
			}

			// 原文的互补词只沿已确认的直接响应边联合，不能因相邻、相同名称或推断关系拼接
			if (partial.size) {
				const linked = new Set<number>();
				const edges = this.db.prepare("SELECT src,dst FROM edges JOIN activity ON activity.id=src" +
					" WHERE json_extract(brief,'$.toolName') IS NOT NULL AND json_extract(body,'$.kind')='respondsTo'" +
					" AND json_extract(body,'$.confidence')='confirmed'");
				for (const edge of edges.iterate()) {
					const from = partial.get(String(edge.src)), to = partial.get(String(edge.dst));
					if (!from || !to || ((from[1] | to[1]) >>> 0) !== all) continue;
					for (const n of [from[0], to[0]]) {
						linked.add(n);
						targets.set(n, String(edge.src));
					}
				}
				for (const n of linked) rows.push(n);
				rows.sort((a, b) => a - b);
			}
			this.last = { q, rows, targets, content };
		}
		const { rows, targets, content } = this.last;
		if (scope) {
			scope.matches = new Map(rows.map(n => [n, []]));
			return { total: rows.length, items: [] };
		}
		const window = options && windowRows(this.db, options, offset, limit, rows, targets);

		// 命中工具名或短属性时直接使用摘要，缺少正文才逐条读取本页的完整活动
		const items: IRow[] = [];
		const full = this.db.prepare("SELECT full FROM activity WHERE n=?");
		const page = this.db.prepare("SELECT n,brief FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n");
		for (const item of page.iterate(JSON.stringify(window?.rows ?? rows.slice(offset, offset + limit)))) {
			const row: IRow = JSON.parse(String(item.brief));
			if (content.length && !options?.compact) {
				const n = Number(item.n);
				const paired = row.kind === "tool" || row.toolName !== undefined;
				const match = (content.length === 1 ? searchMatch(row, content, paired, row.toolName) : undefined) ??
					searchMatch(JSON.parse(String(full.get(n)!.full)), content, paired, row.toolName);
				if (match) row.match = match;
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
			" json_extract(c.full,'$.attributes.command') AS command FROM activity r JOIN edges e ON e.src=r.id JOIN activity c ON c.id=e.dst" +
			" WHERE r.id=? AND json_extract(e.body,'$.kind')='respondsTo' AND json_extract(e.body,'$.confidence')='confirmed'").get(id);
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
	entity(id: string): IActivityView | undefined {
		const row = this.db.prepare("SELECT full FROM activity WHERE id=?").get(id);
		if (!row) return;

		// 保留消息只能经独立的清单投影返回，跨来源详情也不能连带展开
		const entity: IActivityView = JSON.parse(String(row.full));
		if (entity.kind === "compaction" && entity.attributes) delete entity.attributes.retainedMessages;
		return entity;
	}

	/**
	 * 从当前快照读取一次压缩后保留的消息
	 * @param id 压缩活动标识
	 * @param offset 清单内的起始下标，从零开始
	 */
	retained(id: string, offset: number) {
		return retainedPage(this.db, id, offset);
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
		const entity: IActivityView | undefined = compact ? brief ? { ...JSON.parse(String(brief.brief)), evidence: [] } : undefined : this.entity(id);
		if (!entity) return;
		const state = this.state(entity, before);
		const detail: IDetail = { entity, state, related: [], pending: false };
		if (entity.kind === "compaction") detail.compaction = compactionInfo(entity);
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
	revision(id: string): IRevisionView | undefined {
		let row = this.db.prepare("SELECT body FROM revision WHERE id=?").get(id);
		// 非当前历史的修订不参与当前文件状态机，明确按版本反查时才读取该份内容
		if (!row && this.indexed !== false && this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='records'").get()) {
			row = this.db.prepare("SELECT body FROM records WHERE collection='revisions' AND json_extract(body,'$.id')=? LIMIT 1").get(id);
		}
		return row ? JSON.parse(String(row.body)) : undefined;
	}

	/**
	 * 按同一执行流的事件边界重建最后可确认的状态，不猜测异步事件的先后
	 * @param item 选中对象
	 * @param before 是否排除当前事件
	 */
	state(item: IActivityView, before: boolean): IDetail["state"] {
		const op = before ? "<" : "<=";
		const clock = item.clock ?? "unix";
		// 压缩边界可能是完成后的检查点，只在明示结束时间时向后推进
		const at = before ? item.start : item.end ?? (item.kind === "compaction" ? item.start :
			item.start !== undefined ? item.start + (item.duration ?? 0) : undefined);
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
			when + " ORDER BY u.n DESC, u.rowid DESC LIMIT 20").all(clock, item.actor ?? null, ...args).map(r => JSON.parse(String(r.summary)) as IMeasurementView);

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
