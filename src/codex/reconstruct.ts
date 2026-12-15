import type { IEvidence, IRollout } from "./rollout.js";

export interface ISegment {
	/** 前缀所在的物理文件 */
	file: IRollout;
	/** 从该文件开头取多少条完整记录 */
	length: number;
}

/**
 * 沿物理引用解析选定分支，任一切点缺证时拒绝拼接
 * @param tip 选中的末端文件
 * @param index 物理 rollout ID 对应的候选文件，保留冲突
 */
export function history(tip: IRollout, index: Map<string, IRollout[]>): ISegment[] | undefined {
	const seen = new Set<string>();
	const segments: ISegment[] = [];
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
export function localStart(file: IRollout): number {
	if (file.boundary === undefined || file.boundaryConflict) return 0;
	return Math.max(0, Math.min(file.rows.length, file.boundary - (file.rows[0]?.ordinal ?? 0)));
}

interface ITurn {
	/** 本地轮次开始证据 */
	start: IEvidence;
	/** 唯一且在开始之后出现的终态 */
	stop?: IEvidence;
	/** 关联的模型调用、执行条目和响应等，均保留原始行号 */
	events: IEvidence[];
}

interface IRun {
	/** 有唯一开始记录的轮次 */
	turns: Map<string, ITurn>;
	/** 调用行号指向同一轮次内的全部返回，保留物理顺序 */
	outputs: Map<number, IEvidence[]>;
}

/**
 * 同一索引出现重复键时让全部候选失去唯一性
 * @param index 当前来源内的候选
 * @param key 需要唯一匹配的非空键
 * @param row 新的物理证据
 */
function add(index: Map<string, IEvidence | null>, key: string, row: IEvidence): void {
	index.set(key, index.has(key) ? null : row);
}

/**
 * 单独标出工具类型，防止同 ID 不同协议的调用与返回误配
 * @param row 当前物理行
 */
export function isCall(row: IEvidence): boolean {
	return row.kind === "function_call" || row.kind === "custom_tool_call";
}

/**
 * 检查是否为模型工具返回
 * @param row 当前物理行
 */
function isResult(row: IEvidence): boolean {
	return row.kind === "function_call_output" || row.kind === "custom_tool_call_output";
}

/**
 * 重建物理片段内的本地轮次，按协议和调用 ID 关联返回
 * @param file 经过文件身份校验的原始投影
 */
export function reconstruct(file: IRollout): IRun {
	const rows = file.rows.slice(localStart(file));
	const starts = new Map<string, IEvidence | null>();
	const ends = new Map<string, IEvidence | null>();
	const requests = new Map<string, IEvidence | null>();
	const results = new Map<string, IEvidence[]>();
	// 在整个本地片段内检查唯一性，避免丢弃未归组的记录后误配同键调用
	for (const row of rows) {
		if (row.kind === "task_started" && row.turn) {
			add(starts, row.turn, row);
		} else if ((row.kind === "task_complete" || row.kind === "turn_aborted") && row.turn) {
			add(ends, row.turn, row);
		} else if (isCall(row) && row.ref) {
			add(requests, row.kind + "/" + row.ref, row);
		} else if (isResult(row) && row.ref) {
			const key = row.kind.replace(/_output$/, "") + "/" + row.ref;
			const values = results.get(key) ?? [];
			values.push(row);
			results.set(key, values);
		}
	}

	const turns = new Map<string, ITurn>();
	for (const [key, start] of starts) {
		if (!start) continue;
		const turn: ITurn = { start, events: [] };
		const end = ends.get(key);
		if (end && end.line > start.line) turn.stop = end;
		turns.set(key, turn);
	}

	const open = new Set<string | undefined>();
	const placement = new Map<IEvidence, ITurn>();
	for (const row of rows) {
		if (row.kind === "task_started") {
			open.add(row.turn);
			continue;
		}
		if (row.kind === "task_complete" || row.kind === "turn_aborted") {
			if (row.turn) open.delete(row.turn);
			continue;
		}
		if (row.kind === "unknown" || row.kind === "session_meta") continue;
		// 显式轮次可以接纳晚到的条目，缺少轮次时只能归入唯一开放的区间
		const inferred = open.size === 1 ? open.values().next().value : undefined;
		const key = row.turn ?? inferred;
		const turn = key ? turns.get(key) : undefined;
		if (!turn || row.line < turn.start.line || (row.owner && row.owner !== file.thread)) continue;
		turn.events.push(row);
		if (isCall(row) || isResult(row)) placement.set(row, turn);
	}

	const outputs = new Map<number, IEvidence[]>();
	for (const [key, call] of requests) {
		if (!call) continue;
		const turn = placement.get(call);
		const candidates = results.get(key);
		if (!turn || !candidates) continue;
		// 多条返回必须全部满足顺序与轮次约束，不能只挑其中一条
		const line = call.line;
		/**
		 * 判断候选是否为同轮的后续返回
		 * @param result 同一协议和调用键下的返回
		 */
		function matches(result: IEvidence): boolean {
			return result.line > line && placement.get(result) === turn;
		}
		if (candidates.every(matches)) outputs.set(line, candidates);
	}
	return { turns, outputs };
}
