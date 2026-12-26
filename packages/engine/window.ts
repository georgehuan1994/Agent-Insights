import { ContractError } from "@agent-insights/sdk";
import type { IPage, IRow, ITimelinePage } from "./protocol.js";
import type { IQueryDatabase, TBinding } from "./snapshot-reader.js";
import type { ITokenQuery } from "./token-protocol.js";
import { tokenWindow } from "./token-window.js";

/** 大入口的定位、范围和可选轻量行 */
export interface IWindow extends ITokenQuery {
	/** 反向定位的实体内端点下标，从零开始 */
	ordinal?: number;

	/** 所选历史类别，all 包含全部历史 */
	history?: string;

	/** 指定的参与者，省略时包含全部 */
	actor?: string;

	/** 是否仅扫描摘要和快照内行号，不加载邻边 */
	scan?: boolean;

	/** 按可见文本命中顺序回取的当页行号，从零起严格递增 */
	positions?: number[];

	/** 需要在结果中揭示的活动 ID */
	entity?: string;

	/** 是否只选失败与拒绝 */
	issues?: boolean;

	/** 是否只保留统计和文件视图需要的字段 */
	compact?: boolean;

	/** 时间域，sequence 表示原始序号 */
	clock?: string;

	/** 可见区域起点 */
	start?: number;

	/** 可见区域终点 */
	end?: number;
}

/**
 * 绑定窗口端点，不在 SQL 中使用客户端传入的标识符
 * @param options 已指定时钟或未选时间范围的请求
 */
function bounds(options: IWindow) {
	const { clock, start, end } = options;
	const args: TBinding[] = [];
	if (start === undefined && end === undefined) return { where: "1", args };
	if (!clock || start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end) || start > end) {
		throw new ContractError("query.window");
	}
	if (clock === "sequence") {
		args.push(start, end);
		return { where: "seq BETWEEN ? AND ?", args };
	}
	args.push(clock, end, start);
	return { where: "clock=? AND start<=? AND end>=?", args };
}

/**
 * 确定活动在全局结果中的页位置，先匹配再收窄时间与异常，保持跨端命中
 * @param db 当前版本只读索引
 * @param options 原始序号或指定时钟的窗口
 * @param offset 请求的起始下标
 * @param limit 当前页大小
 * @param matches 有搜索时按顺序排列的候选行号
 * @param pairs 要求同时命中的调用和结果行号到同一目标的映射
 */
export function windowRows(db: IQueryDatabase, options: IWindow, offset: number, limit: number, matches?: number[], pairs?: Map<number, string>) {
	const { where, args } = bounds(options);
	const target = options.entity && db.prepare("SELECT n FROM activity WHERE id=?").get(options.entity);
	const n = target ? Number(target.n) : -1;

	// 按坐标只读整数索引，不反序列化未进入本页的正文
	let rows = matches;
	if (where !== "1") {
		const selected = db.prepare("SELECT n FROM points WHERE " + where + " ORDER BY n").all(...args).map(row => Number(row.n));
		if (rows) {
			const positions = new Set(selected);
			rows = rows.filter(id => positions.has(id));
		} else rows = selected;
	}

	// 异常在选定范围内去重，优先使用调用本身作为代表，只有回执命中时也能导航
	const failed = new Map<number, [string, string]>();
	for (const row of db.prepare("SELECT n,issue,failed FROM points WHERE issue IS NOT NULL ORDER BY n").iterate()) {
		failed.set(Number(row.n), [String(row.issue), String(row.failed)]);
	}
	if (options.issues) rows = rows?.filter(id => failed.has(id)) ?? [...failed.keys()];

	// 两端组合条件在分页前做完整性判定，不能因切页丢失另一端
	if (pairs?.size && rows && (options.issues || where !== "1")) {
		const seen = new Set<string>(), complete = new Set<string>();
		for (const id of rows) {
			const key = pairs.get(id);
			if (!key) continue;
			if (seen.has(key)) complete.add(key);
			seen.add(key);
		}
		rows = rows.filter(id => !pairs.has(id) || complete.has(pairs.get(id)!));
	}

	// 无筛选的常规浏览无需取回全表行号
	const total = rows?.length ?? Number(db.prepare("SELECT count(*) AS total FROM points").get()!.total);
	const index = n < 0 || !rows ? n : rows.indexOf(n);
	if (index >= 0 && limit) offset = Math.floor(index / limit) * limit;
	const page = rows?.slice(offset, offset + limit) ??
		Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => i + offset);
	const allowed = rows && failed.size ? new Set(rows) : undefined;
	const targets = new Map<string, number>();
	for (const [id, [key, entity]] of failed) {
		if (allowed && !allowed.has(id)) continue;
		if (key === entity || !targets.has(key)) targets.set(key, id);
	}
	const base = { offset, total, issues: targets.size, rows: page };
	if (!targets.size || options.compact || !page.length) return base;

	// 仅返回页内的目标和两个相邻定位 ID，避免传回全部异常
	const before: string[] = [], after: string[] = [], issueTargets: string[] = [];
	for (const [id, [key, entity]] of failed) {
		if (targets.get(key) !== id) continue;
		if (id < page[0]!) before.push(entity);
		else if (id > page.at(-1)!) after.push(entity);
		else issueTargets.push(entity);
	}
	return { ...base, issueTargets, issueBefore: before.at(-1) ?? after.at(-1), issueAfter: after[0] ?? before[0] };
}

/**
 * 返回一页的轻量事件数据，常规页只附带直接关联
 * @param db 当前版本的只读索引
 * @param page 已读取的摘要行
 * @param options 是否需要紧凑行及关系
 */
export function decorate(db: IQueryDatabase, page: IPage, options: IWindow) {
	if (options.compact) {
		page.items = page.items.map(({ id, sequence, anchor, kind, type, title, titleMessage, actor, start, end, outcome, duration, clock, endpoints, delegatedBy, scope, attributes }) =>
			({ id, sequence, anchor, kind, type, title, titleMessage, actor, start, end, outcome, duration, clock, endpoints, delegatedBy, scope, attributes: {
				model: attributes?.model, timingEntity: attributes?.timingEntity, timingSource: attributes?.timingSource, callEntity: attributes?.callEntity,
			} }));
	} else {
		const ids = JSON.stringify(page.items.map(item => item.id));
		page.relations = db.prepare("SELECT body FROM edges WHERE src IN (SELECT value FROM json_each(?)) " +
			"OR dst IN (SELECT value FROM json_each(?)) ORDER BY n").all(ids, ids).map(row => JSON.parse(String(row.body)));
	}
	return page;
}

/**
 * 按可见范围在时间轴上选取有界代表行，选择具体端点时总是保留该行
 * @param db 固定快照的只读索引
 * @param options 当前时钟、窗口及可选定位
 * @param limit 代表行的最大数量
 */
export function timelinePage(db: IQueryDatabase, options: IWindow, limit: number): ITimelinePage {
	if (!limit) throw new ContractError("query.range");

	// 光标、密集候选和小会话只查预先计算的范围与用量索引
	const layer = options.tokenView ? tokenWindow(db, options, limit) : undefined;
	if (layer && (options.tokenView !== "series" || options.tokensOnly)) return layer;

	// 先限制授权快照中的历史与参与者，计时层与顺序层共享同一筛选范围
	const filters: string[] = [];
	const bindings: TBinding[] = [];
	if (options.history !== "all") {
		filters.push("history=?");
		bindings.push(options.history ?? "current");
	}
	if (options.actor) {
		filters.push("actor=?");
		bindings.push(options.actor);
	}
	const scope = filters.join(" AND ") || "1";
	const timed = "(SELECT t.n,t.clock,t.start,t.end FROM timeline_points t JOIN points p USING(n) WHERE " + scope + ")";
	const clocks = layer?.clocks ?? db.prepare("SELECT DISTINCT clock FROM " + timed + " ORDER BY clock").all(...bindings).map(row => String(row.clock));
	if (!clocks.includes("sequence")) clocks.push("sequence");
	const clock = options.clock && clocks.includes(options.clock) ? options.clock : clocks.includes("unix") ? "unix" : clocks[0]!;
	const sequence = clock === "sequence";
	const table = sequence ? "(SELECT n,seq FROM points WHERE " + scope + ")" : timed;
	const range = layer ? { a: layer.start, b: layer.end } : sequence ? db.prepare("SELECT min(seq) AS a,max(seq) AS b FROM " + table).get(...bindings)!
		: db.prepare("SELECT min(start) AS a,max(end) AS b FROM " + table + " WHERE clock=?").get(...bindings, clock)!;
	const start = Number(range.a), end = Number(range.b);
	const changed = options.clock !== undefined && options.clock !== clock;
	const left = changed ? start : options.start ?? start, right = changed ? end : options.end ?? end;
	const { where, args } = bounds({ clock, start: left, end: right });
	args.unshift(...bindings);
	const column = sequence ? "seq" : "start";

	// 稠密区域按时间分箱，范围变窄后自动切换到逐条坐标
	const visible = db.prepare("SELECT DISTINCT n FROM " + table + " WHERE " + where + " LIMIT ?").all(...args, limit + 1);

	/**
	 * 为携带读数的活动单独留出少量代表，避免固定节奏的输入恰好跳过整条指标轨
	 * @param size 此类代表项的最大数量
	 * @param measured 是否只从携带读数的活动中取样
	 */
	function sample(size: number, measured = false) {
		const filter = measured ? " AND n IN (SELECT n FROM usage)" : "";
		return db.prepare("SELECT min(n) AS n FROM " + table + " WHERE " + where + filter +
			" GROUP BY CAST((max(" + column + ",?)-?)/? AS INTEGER) ORDER BY n LIMIT ?")
			.all(...args, left, left, Math.max(Number.EPSILON, (right - left) / Math.max(1, size - 1)), size);
	}
	const measured = visible.length > limit && limit >= 4 && db.prepare("SELECT 1 FROM usage LIMIT 1").get()
		? sample(Math.floor(limit / 4), true) : [];
	const indices = visible.length <= limit
		? visible
		: [...sample(limit - measured.length), ...measured];
	const selected = options.entity && db.prepare("SELECT n FROM points WHERE n=(SELECT n FROM activity WHERE id=?) AND " + scope)
		.get(options.entity, ...bindings);
	if (selected && !indices.some(row => row.n === selected.n)) {
		if (indices.length === limit) indices.pop();
		indices.push(selected);
	}
	// 仅载入本层绘制所需的读数与内部边，不把全局关系表塞入首屏
	const positions = JSON.stringify(indices.map(row => row.n));
	const rows = db.prepare("SELECT brief FROM activity WHERE n IN (SELECT value FROM json_each(?)) ORDER BY n").all(positions);
	const items: IRow[] = rows.map(row => JSON.parse(String(row.brief)));
	const measurements = db.prepare("SELECT summary FROM usage WHERE n IN (SELECT value FROM json_each(?)) ORDER BY rowid")
		.all(positions).map(row => JSON.parse(String(row.summary)));
	const relations = db.prepare("WITH layer AS (SELECT value FROM json_each(?)) " +
		"SELECT body FROM edges WHERE src IN layer AND dst IN layer ORDER BY n")
		.all(JSON.stringify(items.map(item => item.id))).map(row => JSON.parse(String(row.body)));
	return { clock, start, end, clocks, items, measurements, relations, ...(layer && { tokens: layer.tokens }) };
}
