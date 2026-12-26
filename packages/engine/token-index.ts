import type { DatabaseSync } from "node:sqlite";
import type { IMeasurementV2, ITime } from "@agent-insights/sdk";
import type { TTrace } from "./contract.js";
import type { IRow } from "./protocol.js";
import type { ITimeMark } from "./timeline.js";
import { measurements } from "./measurements.js";
import type {
	ICompactionMark, IContextPoint, ITokenCoverage, ITokenStream, ITokenTotal, TContextQuality,
} from "./token-protocol.js";

/** 所有快照和静态导出共用的覆盖索引，时点相同时保留原顺序 */
export const tokenIndexes = `
	CREATE UNIQUE INDEX token_scope ON token_ranges(history,actor,clock);
	CREATE INDEX token_at ON token_usage(history,actor,clock,at,n);
	CREATE INDEX context_at ON token_contexts(history,actor,clock,stream,at,n);
	CREATE INDEX compaction_at ON token_compactions(history,actor,clock,start,n,end);`;

/** 一次响应的全部有效分项，在各自时钟中按来源时点入账 */
interface IResponse extends ITokenTotal {
	/** 归属的活动 */
	owner: TOwner;

	/** 读数自身的时点 */
	at?: ITime;

	/** 可确认的起始消耗量 */
	base?: number;

	/** 是否需要在该响应处开启新的计数段 */
	restart?: boolean;

	/** 是否为已包含子代理的整个请求 */
	request: boolean;
}

/** 用量活动的最小可见坐标，不保存正文、保留消息或证据 */
type TOwner = Pick<IRow, "id" | "start" | "end" | "duration" | "sequence" | "clock" | "scope" | "attributes" | "kind"> & ITokenStream;

/** 当前时钟的前缀、窗口分段与压缩点 */
interface IClock {
	/** 最早的活动或读数位置 */
	start: number;

	/** 最晚的活动或读数位置 */
	end: number;

	/** 独立用量的起点和明细 */
	usage: [number, IResponse][];

	/** 占用记录，缺读数的条目表示上一窗口失效 */
	contexts: [number, TOwner, IContextPoint?][];

	/** 压缩记录，保留实际坐标 */
	marks: ICompactionMark[];
}

/** 参与者范围，空字符串代表同一历史内的全部参与者 */
interface IRange {
	/** 所选范围各时钟的独立数据 */
	clocks: Map<string, IClock>;

	/** 读数缺失或无法归属的原因 */
	coverage: ITokenCoverage;
}

/** 同一分支中按参与者索引的用量 */
type TActors = Map<string, IRange>;

/**
 * 为全体与单个参与者复用相同的已校正读数
 * @param actors 此历史的全部参与者
 * @param actor 活动归属，未知时只归入总体
 */
function ranges(actors: TActors, actor?: string): IRange[] {
	return (actor ? ["", actor] : [""]).map(id => {
		let range = actors.get(id);
		if (!range) {
			range = { clocks: new Map(), coverage: { partial: false, unattributed: false, untimed: false } };
			actors.set(id, range);
		}
		return range;
	});
}

/**
 * 扩展本时钟的全域，读数与原始活动可以有不同的时点
 * @param range 已选参与者
 * @param clock 时钟域
 * @param start 已核实时点
 * @param end 仅区间取第二端
 */
function extend(range: IRange, clock: string, start: number, end = start) {
	let data = range.clocks.get(clock);
	if (!data) {
		data = { start, end, usage: [], contexts: [], marks: [] };
		range.clocks.set(clock, data);
	}
	data.start = Math.min(data.start, start);
	data.end = Math.max(data.end, end);
	return data;
}

/**
 * 仅接受可核实的非负数，零与未提供分开
 * @param value 插件提供的计量或容量
 */
function count(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 区分实测值与估值，最近一次响应量不能代替窗口用量
 * @param value 上下文读数类型
 */
function quality(value: unknown): TContextQuality | undefined {
	return value === "measured" || value === "estimated" ? value : undefined;
}

/**
 * 同时生成顺序标记和有真实时点的压缩标记，不根据耗时反推端点
 * @param owner 压缩活动
 * @param targets 该历史下的可见范围
 */
function compaction(owner: TOwner, targets: IRange[]) {
	const { actor, stream, child, id, sequence, duration, attributes = {} } = owner;
	const { compactionStage: phase, contextBefore, contextAfter, contextBeforeQuality, contextAfterQuality } = attributes;
	const interval = owner.start !== undefined && owner.end !== undefined && owner.start <= owner.end;
	const stage = interval && (phase === "interval" || !phase) ? "interval" :
		phase === "completed" || phase === "started" || phase === "duration" ? phase : "checkpoint";
	const stamp = owner.start ?? owner.end;
	const mark: ICompactionMark = { actor, stream, child, entity: id, stage, start: sequence, end: sequence,
		duration: duration ?? (stage === "interval" ? owner.end! - owner.start! : undefined),
		before: contextBeforeQuality === "response" ? undefined : count(contextBefore), beforeQuality: quality(contextBeforeQuality),
		after: contextAfterQuality === "response" ? undefined : count(contextAfter), afterQuality: quality(contextAfterQuality) };
	for (const target of targets) {
		const ordered = extend(target, "sequence", sequence);
		ordered.marks.push(mark);
		ordered.contexts.push([sequence, owner]);
		if (stamp === undefined) continue;
		const end = stage === "interval" ? owner.end! : stamp;
		const timed = extend(target, owner.clock ?? "unix", stamp, end);
		timed.marks.push({ ...mark, start: stamp, end });
		timed.contexts.push([stamp, owner]);
	}
}

/**
 * 将窗口读数写入本流，只有原始测量时刻才能对应到真实时间
 * @param owner 贡献读数的原活动
 * @param targets 当前历史下的查询范围
 * @param value 窗口占用
 * @param at 计量时点
 * @param basis 由已核实输入量推算时标为 input
 */
function context(owner: TOwner, targets: IRange[], value: number, at?: ITime, basis?: "input") {
	const { id, sequence, stream, actor, child, attributes = {} } = owner;
	const point: IContextPoint = { at: sequence, entity: id, value, stream, actor, child,
		quality: basis ? "estimated" : quality(attributes.contextQuality) ?? "measured", basis, limit: count(attributes.contextLimit) || undefined };
	for (const target of targets) {
		extend(target, "sequence", sequence).contexts.push([sequence, owner, point]);
		if (at) extend(target, at.clock, at.ms).contexts.push([at.ms, owner, { ...point, at: at.ms }]);
		else target.coverage.untimed = true;
	}
}

/**
 * 从来源级校正结果组装独立响应，确保参与者筛选不能恢复已作废的读数
 * @param actors 同一历史的可见范围
 * @param owners 原始活动的坐标和归属
 * @param rows 当前历史的全部原始用量
 * @param sample 资源采样及取消检查
 */
function normalize(actors: TActors, owners: Map<string, TOwner>, rows: IMeasurementV2[], sample?: () => void) {
	const responses = new Map<string, IResponse>();
	const subjects = new Set<string>(), multiple = new Set<string>();
	const direct = new Set<string>();
	const location = (owner: TOwner, at: ITime) => JSON.stringify([owner.scope?.history, owner.stream, at.clock, at.ms]);
	const conflicts = new Set<string>();
	const inherited = new Set<string>();
	for (const row of rows) if (owners.get(row.subject)?.scope?.history === "inherited") inherited.add(row.subject);
	let processed = 0;
	for (const group of measurements(rows, new Map(), undefined, undefined, inherited)) {
		for (const ids of group.conflicts) for (const id of ids) conflicts.add(id);
		const request = group.metric.startsWith("copilot.turn.");
		const metric = group.metric.slice(group.metric.lastIndexOf(".") + 1);
		for (const { subject, at, value } of group.readings) {
			if (processed++ % 256 === 0) sample?.();
			const owner = owners.get(subject)!;
			const targets = ranges(actors, owner.actor);
			if (value < 0) {
				for (const target of targets) target.coverage.partial = true;
				continue;
			}
			if (group.metric === "context.tokens") {
				if (owner.attributes?.contextQuality === "response") continue;
				if (at) direct.add(location(owner, at));
				context(owner, targets, value, at);
				continue;
			}

			// 请求级最终累计只对明确记录覆盖范围的完整请求有效
			if (request && owner.attributes?.includesSubagents !== true) continue;
			if (metric !== "input" && metric !== "output" && metric !== "cached" && metric !== "created" && metric !== "total") continue;
			// Copilot SDK 同次调用可分多条上报，按原调用和执行流拼合校正后的分项
			const call = owner.attributes?.sourceType === "assistant.usage" && typeof owner.attributes.apiCallId === "string" ?
				owner.attributes.apiCallId : undefined;
			const key = call ? JSON.stringify(["call", group.scope, owner.scope?.history, owner.stream, owner.actor, call]) :
				JSON.stringify([subject, group.scope, at?.clock, at?.ms, request]);
			if (!responses.has(key)) {
				if (subjects.has(subject)) multiple.add(subject);
				subjects.add(subject);
			}
			const response = responses.get(key) ?? { owner, at, request };
			if (call && (metric === "input" || metric === "output" || metric === "total") &&
				(response.total === undefined && response.input === undefined && response.output === undefined ||
					owner.sequence > response.owner.sequence)) {
				// 以最后一个有效用量分块归账，晚到的缓存明细不改变完成位置
				response.owner = owner;
				response.at = at;
			}
			response[metric] = (response[metric] ?? 0) + value;
			responses.set(key, response);
		}
	}
	if (conflicts.size) {
		for (const row of rows) if (conflicts.has(row.id)) {
			for (const target of ranges(actors, owners.get(row.subject)!.actor)) target.coverage.partial = true;
		}
	}

	// 先确定已覆盖的完整请求，避免再将其中的模型调用计入全体
	const ordered = [...responses.values()].sort((a, b) => a.owner.sequence - b.owner.sequence);
	const complete = ordered.filter(row => row.request && row.at && row.input !== undefined && row.output !== undefined);
	const requests = new Set(complete.map(row => row.owner.scope?.turn ?? row.owner.id));
	if (complete.length) for (const range of actors.values()) range.coverage.unattributed = true;
	const origins = new Set<string>();
	for (const response of ordered) {
		const { owner, at, input, output, request } = response;
		const { actor, stream, child, sequence, attributes = {} } = owner;
		const targets = ranges(actors, actor);
		if (request && (!at || input === undefined || output === undefined)) {
			targets[0]!.coverage.partial = true;
			if (!at) targets[0]!.coverage.untimed = true;
			continue;
		}

		// 仅用来源确认的普通请求输入推算占用，线程同刻有单独上报时以原读数为准
		if (!request && attributes.contextInputEstimate === true && at && input !== undefined && !direct.has(location(owner, at))) {
			context(owner, targets, input, at, "input");
		}

		// 总量与分项只取一个口径，部分分项不能冒充完整总量
		const explicit = multiple.has(owner.id) ? undefined : count(attributes.tokenTotal);
		response.total ??= explicit ?? (input !== undefined && output !== undefined ? input + output : undefined);
		if (!request && response.total !== undefined) {
			if (actor) response[child ? "child" : "main"] = response.total;
			else targets[0]!.coverage.unattributed = true;
		}
		const overlapping = !request && requests.size > 0 && (!owner.scope?.turn || requests.has(owner.scope.turn));
		if (overlapping && !owner.scope?.turn) targets[0]!.coverage.partial = true;
		const selected = request ? [targets[0]!] : overlapping ? targets.slice(1) : targets;

		// 恢复起点仅在该流首次有效响应使用，明确重置只断开曲线，不再累加历史快照
		const base = multiple.has(owner.id) ? undefined : count(attributes.tokenBase);
		response.base = !origins.has(stream) ? base : undefined;
		response.restart = !!response.base || attributes.tokenReset === true;
		origins.add(stream);
		for (const target of selected) {
			if (response.total === undefined) target.coverage.partial = true;
			extend(target, "sequence", sequence).usage.push([sequence, response]);
			if (at) extend(target, at.clock, at.ms).usage.push([at.ms, response]);
			else target.coverage.untimed = true;
		}
	}
}

/**
 * 在同一个快照事务内建立曲线、上下文与压缩索引
 * @param db 当前待提交的 SQLite 数据库
 * @param trace 参与者和已确认的委派关系
 * @param raw 发布前的原始读数，包括所有历史分支
 * @param sample 发布过程资源采样及取消检查
 */
export function tokenIndex(db: DatabaseSync, trace: TTrace, raw: IMeasurementV2[], sample?: () => void) {
	db.exec(`CREATE TABLE token_ranges(history TEXT,actor TEXT,clock TEXT,start REAL,end REAL,body TEXT);
		CREATE TABLE token_usage(history TEXT,actor TEXT,clock TEXT,at REAL,n INTEGER,total REAL,input REAL,output REAL,
			cached REAL,created REAL,main REAL,child REAL,childInput REAL,childOutput REAL,restart INTEGER,prefix TEXT);
		CREATE TABLE token_contexts(history TEXT,actor TEXT,clock TEXT,stream TEXT,at REAL,n INTEGER,segment INTEGER,value REAL,body TEXT);
		CREATE TABLE token_compactions(history TEXT,actor TEXT,clock TEXT,start REAL,end REAL,n INTEGER,body TEXT);`);
	const usage = db.prepare("INSERT INTO token_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
	const point = db.prepare("INSERT INTO token_contexts VALUES(?,?,?,?,?,?,?,?,?)");
	const mark = db.prepare("INSERT INTO token_compactions VALUES(?,?,?,?,?,?,?)");
	const scope = db.prepare("INSERT INTO token_ranges VALUES(?,?,?,?,?,?)");
	const children = new Set(trace.actors.filter(actor => actor.role === "subagent").map(actor => actor.id));
	const delegated = new Set<string>();
	const deltas = new Set(["tokens.total", "tokens.input", "tokens.output", "tokens.cached", "tokens.created"]);
	const reports = new Set(["copilot.turn.input", "copilot.turn.output", "copilot.turn.cached"]);
	const rows = raw.filter(row => row.unit === "token" && (row.metric === "context.tokens" && row.mode === "gauge" ||
		deltas.has(row.metric) && row.mode === "delta" || reports.has(row.metric) && row.mode === "cumulative"));
	const subjects = new Set(rows.map(row => row.subject));
	const owners = new Map<string, TOwner>();
	const histories = new Map<string, TActors>();

	/**
	 * 复用活动索引的可见范围，仅为携带用量或压缩的活动保留必要的关联字段
	 * @param row 脱敏后的列表摘要
	 * @param marks 同一活动的全部时钟端点
	 */
	function observe(row: IRow, marks: ITimeMark[]) {
		const { id, actor, start, end, clock, sequence, kind, duration, scope, attributes } = row;
		const history = scope?.history ?? "current";
		if (kind === "agent" || row.delegatedBy) delegated.add(id);
		const group = histories.get(history) ?? new Map<string, IRange>();
		histories.set(history, group);
		for (const target of ranges(group, actor)) {
			if (attributes?.tokenIncomplete === true) target.coverage.partial = true;
			extend(target, "sequence", sequence);
			for (const time of marks) extend(target, time.clock, time.start, time.end);
		}
		if (kind === "compaction" || subjects.has(id)) {
			owners.set(id, { id, actor, start, end, clock, sequence, kind, duration, scope, attributes,
				stream: scope?.stream ?? actor ?? "main", child: !!row.delegatedBy || children.has(actor ?? "") });
		}
	}

	/**
	 * 在相同的历史、参与者和时钟内生成前缀和，保留空值以区分零消耗和未记录
	 * @param history 历史范围
	 * @param actor 参与者或空字符串
	 * @param clock 时钟域
	 * @param data 本时钟的全部读数
	 * @param coverage 已核对的覆盖信息
	 */
	function write(history: string, actor: string, clock: string, data: IClock, coverage: ITokenCoverage) {
		const prefix: ITokenTotal = {};
		data.usage.sort(([a, x], [b, y]) => a - b || x.owner.sequence - y.owner.sequence);
		for (const [n, [at, row]] of data.usage.entries()) {
			if (n % 256 === 0) sample?.();
			const { total, input, output, cached, created, main, child, base, restart, owner } = row;
			for (const key of ["total", "input", "output", "cached", "created", "main", "child"] as const) {
				const value = row[key];
				if (value !== undefined) prefix[key] = (prefix[key] ?? 0) + value;
			}
			if (base) {
				prefix.total = (prefix.total ?? 0) + base;
				const attribution = owner.child ? "child" : "main";
				if (owner.actor) prefix[attribution] = (prefix[attribution] ?? 0) + base;
			}
			usage.run(history, actor, clock, at, n, total ?? null, input ?? null, output ?? null, cached ?? null,
				created ?? null, main ?? null, child ?? null, owner.child ? input ?? null : null, owner.child ? output ?? null : null,
				restart ? 1 : 0, JSON.stringify(prefix));
		}

		// 同刻先使旧窗口失效，再记入压缩后占用，不同线程和历史分段之间绝不沿用旧值
		data.contexts.sort(([a, x, xp], [b, y, yp]) => a - b || x.sequence - y.sequence || Number(!!xp) - Number(!!yp));
		const previous = new Map<string, [number, string, number?]>();
		const streams = new Map<string, ITokenStream>();
		for (const [n, [at, owner, samplePoint]] of data.contexts.entries()) {
			if (n % 256 === 0) sample?.();
			const { actor: id, stream, child, scope } = owner;
			const segment = JSON.stringify([scope?.history, scope?.segment]);
			const last = previous.get(stream);
			const changed = !samplePoint || !last || last[1] !== segment || last[2] !== samplePoint.limit;
			const part = (last?.[0] ?? 0) + Number(changed);
			previous.set(stream, [part, samplePoint ? segment : "", samplePoint?.limit]);
			if (samplePoint) streams.set(stream, { actor: id, stream, child });
			point.run(history, actor, clock, stream, at, n, part, samplePoint?.value ?? null,
				samplePoint ? JSON.stringify({ ...samplePoint, breakBefore: !!last && changed || undefined }) : null);
		}
		const hasContext = !!streams.size;
		for (const [n, item] of data.marks.entries()) {
			if (n % 256 === 0) sample?.();
			if (!streams.has(item.stream)) streams.set(item.stream, { stream: item.stream, actor: item.actor, child: item.child });
			mark.run(history, actor, clock, item.start, item.end, n, JSON.stringify(item));
		}
		scope.run(history, actor, clock, data.start, data.end, JSON.stringify({
			streams: [...streams.values()].sort((a, b) => Number(a.child) - Number(b.child)),
			hasUsage: !!data.usage.length, hasContext, hasCompaction: !!data.marks.length,
			coverage: { ...coverage, untimed: coverage.untimed && clock !== "sequence" },
		}));
	}

	/** 从全量原始主体建立各历史视图，常规单分支快照只需一份数据 */
	function finish() {
		// 委派可能只指向轮次，子活动继承已确认的包含关系，不依据时间重叠或名称判断
		if (delegated.size) {
			const descendants = new Map<string, string[]>();
			for (const edge of trace.relations) if (edge.kind === "contains" && edge.confidence === "confirmed") {
				const ids = descendants.get(edge.from) ?? [];
				ids.push(edge.to);
				descendants.set(edge.from, ids);
			}
			for (const id of delegated) {
				for (const child of descendants.get(id) ?? []) delegated.add(child);
				const row = owners.get(id);
				if (row) row.child = true;
			}
		}
		if (histories.size > 1) {
			const combined: TActors = new Map();
			for (const group of histories.values()) for (const [actor, { clocks, coverage }] of group) {
				const target = ranges(combined, actor)[actor ? 1 : 0]!;
				target.coverage.partial ||= coverage.partial;
				for (const [clock, { start, end }] of clocks) extend(target, clock, start, end);
			}
			histories.set("all", combined);
		}
		for (const [history, group] of histories) {
			const selected = (row: TOwner) => history === "all" || (row.scope?.history ?? "current") === history;
			for (const owner of owners.values()) {
				if (selected(owner) && owner.kind === "compaction") compaction(owner, ranges(group, owner.actor));
			}

			// 无法核实归属的历史仅在单独查看该分支时计入，防止失效尾段和继承副本重算
			const candidates = rows.filter(row => {
				const owner = owners.get(row.subject);
				if (!owner || !selected(owner)) return false;
				if (history !== "all" || owner.scope?.history === "current" || row.metric === "context.tokens") return true;
				if (owner.scope?.history === "inherited" && row.deduplicationKey) return true;
				for (const target of ranges(group, owner.actor)) target.coverage.partial = true;
				return false;
			});
			normalize(group, owners, candidates, sample);
			for (const [actor, { clocks, coverage }] of group) for (const [clock, data] of clocks) {
				write(history, actor, clock, data, coverage);
				data.usage.length = data.contexts.length = data.marks.length = 0;
			}
		}
		db.exec(tokenIndexes);
	}
	return { observe, finish };
}
