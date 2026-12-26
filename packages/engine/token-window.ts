import { ContractError } from "@agent-insights/sdk";
import type { ITimelinePage } from "./protocol.js";
import type { IQueryDatabase } from "./snapshot-reader.js";
import type { ICompactionMark, IContextPoint, ITokenBucket, ITokenSeries, ITokenTotal } from "./token-protocol.js";
import type { IWindow } from "./window.js";

/** 历史、参与者和时钟，固定顺序对应三个索引前缀 */
type TScope = [string, string, string];

/** 全域原点、列宽以及接纳全域终点的最后一列 */
type TGrid = [number, number, number];

const where = "history=? AND actor=? AND clock=?";
const column = "min(CAST((at-?)/? AS INTEGER),?)";

/**
 * 从已发布的累计表取单个时点，遇到同刻读数按最后一条取值
 * @param db 当前快照
 * @param scope 当前历史、参与者和时钟
 * @param at 视窗左边界或光标位置
 * @param inclusive 是否包含同刻，视窗基数必须严格排除
 */
function prefix(db: IQueryDatabase, scope: TScope, at: number, inclusive: boolean): ITokenTotal {
	const op = inclusive ? "<=" : "<";
	const row = db.prepare("SELECT prefix FROM token_usage WHERE " + where + " AND at" + op + "? ORDER BY at DESC,n DESC LIMIT 1")
		.get(...scope, at);
	return row ? JSON.parse(String(row.prefix)) : {};
}

/**
 * 对原始增量按全域刻度分桶，SQL 的空值与 0 分开保留
 * @param db 当前快照
 * @param scope 已选参与者和时钟
 * @param grid 全局列刻度
 * @param left 当前视窗左边界
 * @param right 当前视窗右边界
 */
function buckets(db: IQueryDatabase, scope: TScope, grid: TGrid, left: number, right: number) {
	const keys = ["total", "input", "output", "cached", "created", "main", "child", "childInput", "childOutput"] as const;
	const columns = keys.map(key => "sum(" + key + ") AS " + key).join(",");
	const result = db.prepare("SELECT min(at) AS start,max(at) AS end,count(*) AS count,max(restart) AS restart," + columns +
		" FROM token_usage WHERE " + where + " AND at BETWEEN ? AND ? GROUP BY " + column + " ORDER BY start")
		.all(...scope, left, right, ...grid);
	return result.map(row => {
		const bucket: ITokenBucket = { start: Number(row.start), end: Number(row.end), count: Number(row.count) };
		if (bucket.start === bucket.end) bucket.at = bucket.start;
		for (const key of keys) if (row[key] !== null) bucket[key] = Number(row[key]);
		if (row.restart) bucket.restart = prefix(db, scope, bucket.end, true);
		return bucket;
	});
}

/**
 * 按线程读取左侧连续占用和视窗内首尾、峰谷及压缩前后点
 * @param db 当前快照
 * @param scope 已选参与者和时钟
 * @param stream 主线程或对照线程
 * @param grid 全域列刻度，光标查询不需要分桶
 * @param left 视窗左端或光标位置
 * @param right 视窗右端
 */
function contexts(db: IQueryDatabase, scope: TScope, stream: string, grid: TGrid | undefined, left: number, right: number) {
	const samples: IContextPoint[] = [];
	const condition = where + " AND stream=?";
	const prior = db.prepare("SELECT segment,body FROM token_contexts WHERE " + condition +
		" AND at" + (grid ? "<" : "<=") + "? ORDER BY at DESC,n DESC LIMIT 1").get(...scope, stream, left);
	if (prior?.body) samples.push(JSON.parse(String(prior.body)));
	if (!grid) return samples;

	// 先选取每列端点与极值，再取最先和最后一次分段处的两侧，密集断档也不会连成一条线
	const rows = db.prepare(`WITH visible AS MATERIALIZED (
		SELECT n,segment,value,body,${column} AS col FROM token_contexts WHERE ${condition} AND at BETWEEN ? AND ? AND body IS NOT NULL
	), groups AS (
		SELECT col,min(n) AS first,max(n) AS last,min(value) AS low,max(value) AS high,
			min(segment) AS firstPart,max(segment) AS lastPart FROM visible GROUP BY col
	), picks AS (
		SELECT col,first,last,min(n) FILTER(WHERE value=low) AS nadir,max(n) FILTER(WHERE value=high) AS peak,
			max(n) FILTER(WHERE segment=firstPart) AS before,min(n) FILTER(WHERE segment=lastPart) AS after
		FROM visible JOIN groups USING(col) GROUP BY col
	)
	SELECT n,segment,body FROM visible JOIN picks USING(col) WHERE n IN (first,last,nadir,peak,before,after) ORDER BY n`)
		.all(...grid, ...scope, stream, left, right);
	let part = prior?.segment;
	for (const row of rows) {
		const point: IContextPoint = JSON.parse(String(row.body));
		if (part !== undefined && part !== row.segment) point.breakBefore = true;
		samples.push(point);
		part = row.segment;
	}
	return samples;
}

/**
 * 按可见起点聚合压缩标记，跨过左端的长区间在第一列计数
 * @param db 当前快照
 * @param scope 已选参与者和时钟
 * @param grid 全域列刻度
 * @param left 当前视窗左边界
 * @param right 当前视窗右边界
 */
function marks(db: IQueryDatabase, scope: TScope, grid: TGrid, left: number, right: number): ICompactionMark[] {
	const groups = db.prepare(`WITH visible AS (
		SELECT n,start,end,body,max(start,?) AS at FROM token_compactions WHERE ${where} AND start<=? AND end>=?
	), bins AS (
		SELECT n,start,end,body,${column} AS col FROM visible
	), ranked AS (
		SELECT *,row_number() OVER (PARTITION BY col ORDER BY start,n) AS ordinal FROM bins
	)
	SELECT min(start) AS firstStart,max(start) AS lastStart,max(end) AS end,count(*) AS count,max(body) FILTER(WHERE ordinal=1) AS body
		FROM ranked GROUP BY col ORDER BY firstStart`).all(left, ...scope, right, left, ...grid);
	return groups.map(row => {
		const mark: ICompactionMark = JSON.parse(String(row.body));
		if (Number(row.count) === 1) return mark;
		const firstStart = Number(row.firstStart);
		return { entity: mark.entity, actor: mark.actor, stream: mark.stream, child: mark.child, stage: mark.stage,
			start: Math.max(firstStart, left), end: Number(row.end), count: Number(row.count), firstStart,
			lastStart: Number(row.lastStart), ...(firstStart < left && { overlapAt: left }) };
	});
}

/**
 * 通过发布时的范围表直接查询用量层，代表行、正文与原始证据均无需加载
 * @param db 当前快照
 * @param options 与常规时间轴共享的筛选、时钟和可见范围
 * @param limit 候选分页上限
 */
export function tokenWindow(db: IQueryDatabase, options: IWindow, limit: number): ITimelinePage {
	const { actor = "", tokenView, at, contextStream, offset = 0, overlapAt } = options;
	let history = options.history ?? "current";
	if (history === "all") {
		const histories = db.prepare("SELECT DISTINCT history FROM token_ranges LIMIT 2").all();
		if (histories.length === 1) history = String(histories[0]!.history);
	}
	const ranges = db.prepare("SELECT clock,start,end,body FROM token_ranges WHERE history=? AND actor=? ORDER BY clock")
		.all(history, actor);
	const clocks = ranges.filter(row => row.clock !== "sequence").map(row => String(row.clock));
	clocks.push("sequence");
	const clock = options.clock && clocks.includes(options.clock) ? options.clock : clocks.includes("unix") ? "unix" : clocks[0]!;
	const range = ranges.find(row => row.clock === clock);
	const start = Number(range?.start ?? 0), end = Number(range?.end ?? 0);
	const changed = options.clock !== undefined && options.clock !== clock;
	const left = changed ? start : options.start ?? start, right = changed ? end : options.end ?? end;
	if (!Number.isFinite(left) || !Number.isFinite(right) || right < left ||
		(tokenView === "probe" && !Number.isFinite(at)) || (overlapAt !== undefined && !Number.isFinite(overlapAt)) ||
		(options.columns !== undefined && (!Number.isSafeInteger(options.columns) || options.columns < 1)) ||
		!Number.isSafeInteger(offset) || offset < 0) throw new ContractError("query.window");

	const scope: TScope = [history, actor, clock];
	const tokens: ITokenSeries = { buckets: [], base: {}, contexts: [], compactions: [], streams: [],
		coverage: { partial: false, unattributed: false, untimed: false }, ...(range && JSON.parse(String(range.body))) };
	const result = { clock, clocks, start, end, tokens, items: [], measurements: [], relations: [] };
	if (tokenView === "members") {
		// 候选窗口用真实起点复查，左侧裁切时额外过滤已在视窗前结束的记录
		const size = Math.min(200, limit);
		const rows = db.prepare("SELECT body FROM token_compactions WHERE " + where +
			" AND start BETWEEN ? AND ? AND end>=? ORDER BY start,n LIMIT ? OFFSET ?")
			.all(...scope, left, right, overlapAt ?? left, size + 1, offset);
		if (rows.length > size) tokens.nextOffset = offset + size;
		tokens.compactions = rows.slice(0, size).map(row => JSON.parse(String(row.body)));
		return result;
	}

	// 列宽随缩放改变，同一倍率平移时保持全域原点不动，最后一列接纳终点
	const columns = Math.min(4096, options.columns ?? 1000);
	const width = Math.max(Number.EPSILON, (right - left) / columns);
	const grid: TGrid = [start, width, Math.max(0, Math.ceil((end - start) / width) - 1)];
	const probe = tokenView === "probe";
	if (probe) tokens.probe = prefix(db, scope, at!, true);
	else {
		tokens.base = prefix(db, scope, left, false);
		if (tokens.hasUsage) tokens.buckets = buckets(db, scope, grid, left, right);
		if (tokens.hasCompaction) tokens.compactions = marks(db, scope, grid, left, right);
	}
	for (const { stream } of tokens.streams) {
		if (stream !== tokens.streams[0]!.stream && stream !== contextStream) continue;
		tokens.contexts.push(...contexts(db, scope, stream, probe ? undefined : grid, probe ? at! : left, right));
	}
	return result;
}
