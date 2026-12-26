import { ContractError } from "@agent-insights/sdk";
import type { IOperationQuery } from "./operation-query.js";
import type { SnapshotReader } from "./snapshot-reader.js";
import { workbenchStats } from "./workbench-stats.js";

/**
 * 限制查询的行窗口，不接受负数和非整数
 * @param raw 查询参数
 * @param fallback 参数缺省值
 * @param max 上限
 */
function size(raw: string | null, fallback: number, max: number) {
	const value = Number(raw ?? fallback);
	return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

/**
 * 对统计与查询使用同一组范围参数，拒绝不完整的窗口和未知的返回单位
 * @param params 当前只读请求的参数，可重复指定来源、流、参与者和历史范围
 */
export function operationOptions(params: URLSearchParams): IOperationQuery {
	const unit = params.get("unit") ?? "operation";
	const sort = params.get("sort") ?? undefined;
	const history = params.getAll("history").flatMap(value => value === "all" ? ["current", "inherited", "superseded", "unknown"] : [value]);
	if (unit !== "operation" && unit !== "entity" && unit !== "execution") throw new ContractError("query.unit");
	if (sort !== undefined && sort !== "duration" && sort !== "reportedDuration" && sort !== "executionDuration") throw new ContractError("query.sort");
	if (!history.every(h => h === "current" || h === "inherited" || h === "superseded" || h === "unknown")) throw new ContractError("query.history");
	const list = (name: string) => params.has(name) ? params.getAll(name) : undefined;
	const options: IOperationQuery = {
		unit, sort, history: history.length ? history : undefined, actors: list("actor"), streams: list("stream"), sources: list("source"),
		subtree: params.get("subtree") ?? undefined, q: params.get("q") ?? "", descending: params.get("order") === "desc",
		reportedSource: params.get("reportedSource") ?? undefined, reportedUnit: params.get("reportedUnit") ?? undefined,
		offset: size(params.get("offset"), 0, 1e9),
		limit: size(params.get("limit"), 500, 2000),
	};
	if (params.has("clock") || params.has("start") || params.has("end")) {
		const clock = params.get("clock");
		const start = Number(params.get("start")?.trim() || NaN), end = Number(params.get("end")?.trim() || NaN);
		if (!clock || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ContractError("query.window");
		options.window = { clock, start, end };
	}
	return options;
}

/**
 * 在本机连接和静态站的 SQLite 线程中按相同的作用域读取工作台页
 * @param store 当前快照的只读查询连接
 * @param route 查询目标，原始记录、轨道与按事实汇总的统计使用相同的范围
 * @param params 已与所选入口绑定的查询参数
 * @param signal 页面切换或连接关闭时取消本次读取
 * @param count 完整快照中的实体总数，决定普通事件列表是否需要携带邻边
 * @param visible 本次语言查找在快照内命中的行号
 */
export async function workbenchQuery(store: SnapshotReader, route: "events" | "statistics" | "timeline",
	params: URLSearchParams, signal: AbortSignal, count: number, visible?: number[]) {
	signal.throwIfAborted();
	const compact = params.get("compact") === "1";
	const window = {
		ordinal: params.has("ordinal") ? size(params.get("ordinal"), 0, 1e9) : undefined,
		history: params.get("history") ?? undefined, actor: params.get("actor") ?? undefined,
		compact, issues: params.get("issues") === "1", entity: params.get("entity") ?? undefined,
		clock: params.get("clock") ?? undefined, start: params.has("start") ? Number(params.get("start")) : undefined,
		end: params.has("end") ? Number(params.get("end")) : undefined,
	};

	// 初始活动页不套用筛选，反向定位时单独补入锚点所需的邻边
	if (route === "timeline") {
		const tokenView = params.get("tokenView") ?? undefined;
		if (tokenView !== undefined && tokenView !== "series" && tokenView !== "probe" && tokenView !== "members") throw new ContractError("query.window");
		const coordinate = (name: string) => params.has(name) ? Number(params.get(name)?.trim() || NaN) : undefined;
		return store.timeline({ ...window, tokenView, tokensOnly: params.get("tokensOnly") === "1",
			columns: size(params.get("columns"), 1000, 4096), contextStream: params.get("contextStream") || undefined,
			at: coordinate("at"), offset: size(params.get("offset"), 0, 1e9), overlapAt: coordinate("overlapAt"),
		}, size(params.get("limit"), 1000, 2000));
	}
	if (route === "events" && params.get("workbench") !== "1") {
		const scan = params.get("scan") === "1";
		const positions = params.get("positions")?.split(",").map(Number);
		return store.page(params.get("q") ?? "", size(params.get("offset"), 0, 1e9), size(params.get("limit"), 500, 2000),
			signal, count > 2000 || compact || window.issues || window.clock || window.entity || scan || positions
				? { ...window, scan, positions } : undefined);
	}

	// 原文条件、参与者与历史只筛选身份，不重新建立关系，窗口时点由返回单位决定
	const options = operationOptions(params);
	const filter = await store.readingFilter(options.q ?? "", window, visible, signal);
	if (route === "statistics") {
		const { entities, facts } = await store.readingMatches(filter, signal);
		signal.throwIfAborted();
		return workbenchStats(store.projection()!, options, entities, facts, params);
	}
	filter.unit = options.unit!;
	return store.readingPage(filter, { ...window, scan: params.get("scan") === "1" }, options.offset!, options.limit!,
		signal, params.get("fact") ?? undefined, options.q);
}
