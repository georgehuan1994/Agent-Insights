import type { Evidence, Rollout } from "./rollout.js";

export interface Segment {
	/** 前缀所在的物理文件 */
	file: Rollout;
	/** 从该文件开头取多少条完整记录 */
	length: number;
}

/**
 * 沿物理引用解析选定分支，任一切点缺证时拒绝拼接
 * @param tip 选中的末端文件
 * @param index 物理 rollout ID 对应的候选文件，保留冲突
 */
export function history(tip: Rollout, index: Map<string, Rollout[]>): Segment[] | undefined {
	const seen = new Set<string>();
	const segments: Segment[] = [];
	let file = tip;
	let length = file.rows.length;
	while (!seen.has(file.id)) {
		seen.add(file.id);
		segments.push({ file, length });
		const base = file.base;
		const first = file.rows[0]?.ordinal;
		if (!base) return first ? undefined : segments.reverse();
		// 同一线程可以有多份 rollout，不能按逻辑线程或修改时间挑一个
		const candidates = index.get(base.source);
		const source = candidates?.[0];
		if (first !== base.until || !source || candidates?.length !== 1) return undefined;
		const origin = source.rows[0]?.ordinal;
		if (origin === undefined) return undefined;
		length = base.until - origin;
		const cut = source.rows[length - 1];
		if (!cut || cut.ordinal !== base.until - 1 || cut.end !== base.offset) return undefined;
		file = source;
	}
	return undefined;
}

/**
 * 找到子线程自身历史的起点，排除继承上下文中的合成终态
 * @param file 当前物理文件
 */
export function localStart(file: Rollout): number {
	if (file.boundary === undefined || file.boundaryConflict) return 0;
	return Math.max(0, Math.min(file.rows.length, file.boundary - (file.rows[0]?.ordinal ?? 0)));
}

export interface Turn {
	/** 本地轮次开始证据 */
	start: Evidence;
	/** 唯一且在开始之后出现的终态 */
	stop?: Evidence;
	/** 关联的模型调用、执行条目和响应等，均保留原始行号 */
	events: Evidence[];
	/** 显式轮次引用在终态之后出现的条目数 */
	late: number;
	/** 开始、显式归属事件和终态提供的所有根轮次候选 */
	roots: Set<string>;
}

export interface Run {
	/** 本地开始声明数，含无法唯一匹配的声明 */
	starts: number;
	/** 有唯一开始键的轮次 */
	turns: Map<string, Turn>;
	/** 没有可靠起点或存在冲突的结束记录 */
	unlinkedEnds: number;
	/** 终态冲突的轮次数 */
	conflictingEnds: number;
	/** 无法归入唯一轮次的执行或工具记录 */
	unplaced: number;
	/** 本地模型工具声明，含缺 ID 或缺返回的记录 */
	calls: Evidence[];
	/** 调用行号指向同文件返回证据 */
	pairs: Map<number, Evidence>;
	/** 有多个同键结果的声明行及对应候选，保留所有物理行 */
	multipleResults: Map<number, Evidence[]>;
	/** 能识别调用 ID 但缺少对应结果的唯一声明数 */
	missingResults: number;
	/** 没有唯一对应声明的返回数，包含没有 ID 的返回 */
	unpairedResults: number;
	/** 缺少调用键的返回数 */
	anonymousResults: number;
	/** 显式压缩响应 ID 回连到唯一用量记录的数量 */
	compactionLinks: Map<number, number>;
}

/**
 * 同一索引出现重复键时让全部候选失去唯一性
 * @param index 当前来源内的候选
 * @param key 需要唯一匹配的非空键
 * @param row 新的物理证据
 */
function add(index: Map<string, Evidence | null>, key: string, row: Evidence): void {
	index.set(key, index.has(key) ? null : row);
}

/**
 * 单独标出工具类型，防止同 ID 不同协议的调用与返回误配
 * @param row 当前物理行
 */
export function isCall(row: Evidence): boolean {
	return row.kind === "function_call" || row.kind === "custom_tool_call";
}

/**
 * 检查是否为模型工具返回
 * @param row 当前物理行
 */
function isResult(row: Evidence): boolean {
	return row.kind === "function_call_output" || row.kind === "custom_tool_call_output";
}

/**
 * 重建一个物理片段内的非继承轮次。显式引用优先，缺 ID 时只允许唯一开放的轮次
 * @param file 经过文件身份校验的原始投影
 */
export function reconstruct(file: Rollout): Run {
	const rows = file.rows.slice(localStart(file));
	const starts = new Map<string, Evidence | null>();
	const ends = new Map<string, Evidence | null>();
	const requests = new Map<string, Evidence | null>();
	const results = new Map<string, Evidence[]>();
	const usage = new Map<string, Evidence | null>();
	const compact = new Map<string, Evidence | null>();
	const calls: Evidence[] = [];
	let startCount = 0;
	let endCount = 0;
	let resultCount = 0;
	let anonymousResults = 0;
	// 先收齐重复键和终态，再处理跨越终态到达的条目
	for (const row of rows) {
		if (row.kind === "task_started") {
			startCount++;
			if (row.turn) add(starts, row.turn, row);
		} else if (row.kind === "task_complete" || row.kind === "turn_aborted") {
			endCount++;
			if (row.turn) add(ends, row.turn, row);
		} else if (isCall(row)) {
			calls.push(row);
			if (row.ref) add(requests, row.kind + "/" + row.ref, row);
		} else if (isResult(row)) {
			resultCount++;
			if (!row.ref) {
				anonymousResults++;
				continue;
			}
			const key = row.kind.replace(/_output$/, "") + "/" + row.ref;
			const values = results.get(key) ?? [];
			values.push(row);
			results.set(key, values);
		} else if (row.kind === "token_usage_record" && row.ref && row.owner === file.thread) {
			add(usage, row.ref, row);
		} else if (row.kind === "compacted" && row.ref) {
			add(compact, row.ref, row);
		}
	}

	const turns = new Map<string, Turn>();
	let conflictingEnds = 0;
	for (const [key, start] of starts) {
		if (!start) continue;
		const turn: Turn = { start, events: [], late: 0, roots: new Set() };
		if (start.root) turn.roots.add(start.root);
		const end = ends.get(key);
		if (end && end.line > start.line) {
			turn.stop = end;
			if (end.root) turn.roots.add(end.root);
			endCount--;
		} else if (ends.has(key)) {
			conflictingEnds++;
		}
		turns.set(key, turn);
	}

	const open = new Set<string | undefined>();
	const placement = new Map<number, Turn>();
	let unplaced = 0;
	for (const row of rows) {
		if (row.kind === "task_started") {
			open.add(row.turn);
			continue;
		}
		if (row.kind === "task_complete" || row.kind === "turn_aborted") {
			if (row.turn) open.delete(row.turn);
			continue;
		}
		// 无显式轮次的调用按唯一开放区间归组，不能据此断定命令由哪个调用发起
		const inferred = open.size === 1 ? open.values().next().value : undefined;
		const key = row.turn ?? inferred;
		const turn = key ? turns.get(key) : undefined;
		if (!turn || row.line < turn.start.line || (row.owner && row.owner !== file.thread)) {
			if (row.owner || isCall(row) || isResult(row)) unplaced++;
			continue;
		}
		turn.events.push(row);
		if (row.turn && row.root) turn.roots.add(row.root);
		if (turn.stop && row.line > turn.stop.line) turn.late++;
		if (isCall(row) || isResult(row)) placement.set(row.line, turn);
	}

	const pairs = new Map<number, Evidence>();
	const multipleResults = new Map<number, Evidence[]>();
	let missingResults = 0;
	for (const [key, call] of requests) {
		if (!call) continue;
		const candidates = results.get(key);
		if (!candidates) {
			missingResults++;
			continue;
		}
		// 重复返回可能是分段或补充信息，无法用首条或末条代表全部
		if (candidates.length > 1) {
			multipleResults.set(call.line, candidates);
			continue;
		}
		const result = candidates[0];
		if (!result || result.line <= call.line) continue;
		const origin = placement.get(call.line);
		const target = placement.get(result.line);
		if (origin && target && origin !== target) continue;
		pairs.set(call.line, result);
	}
	const compactionLinks = new Map<number, number>();
	for (const [response, row] of compact) {
		const record = usage.get(response);
		if (row && record) compactionLinks.set(row.line, record.line);
	}
	return {
		starts: startCount, turns, unlinkedEnds: endCount, conflictingEnds, unplaced, calls, pairs, multipleResults,
		unpairedResults: resultCount - pairs.size, anonymousResults, missingResults, compactionLinks,
	};
}
