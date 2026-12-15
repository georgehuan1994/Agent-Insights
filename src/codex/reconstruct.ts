import type { ICall, IResult, IRollout, ITurnStart, TEvidence, TTurnEnd } from "./rollout.js";

/** 分支历史中取自单个物理文件的连续记录 */
export interface ISegment {
	/** 历史片段所在的物理文件 */
	file: IRollout;

	/** 从文件开头保留的完整记录数 */
	length: number;
}

/**
 * 解析指定分支的历史片段并按从根到末端的顺序排列
 * @param tip 选中的末端文件
 * @param index 按物理文件 ID 索引的全部候选文件，键如 `123e4567-e89b-12d3-a456-426614174001`
 * @returns 按顺序拼接所需的片段，引用成环、来源不唯一或切点不一致时返回 undefined
 */
export function history(tip: IRollout, index: Map<string, IRollout[]>): ISegment[] | undefined {
	const seen = new Set<string>();
	const segments: ISegment[] = [];
	let file = tip;
	let length = file.rows.length;

	// 从分支末端反向追溯，重复遇到同一物理 ID 表示引用成环
	while (!seen.has(file.id)) {
		seen.add(file.id);
		segments.push({ file, length });
		const base = file.base;
		const first = file.rows[0]?.ordinal;

		// 根文件的首条序号应为 0，也兼容未写入序号的旧记录
		if (!base) return first ? undefined : segments.reverse();

		// 同一线程可以有多份文件，必须通过物理 ID 唯一定位父文件
		const candidates = index.get(base.source);
		const source = candidates?.[0];
		if (first !== base.until || !source || candidates?.length !== 1) return undefined;

		// 用父文件的起始序号换算记录数，同时核对前缀末条记录的序号和字节偏移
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
 * 计算本线程在文件中的首条本地记录下标
 * @param file 当前物理文件
 * @returns 从 0 开始的记录下标，等于记录总数时表示没有本地记录
 */
export function localStart(file: IRollout): number {
	// 缺少可信的继承边界时保留全部记录，避免丢弃本线程的事件
	if (file.boundary === undefined || file.boundaryConflict) return 0;

	// 将继承边界的序号换算为文件内的下标，并限制在有效范围内
	return Math.max(0, Math.min(file.rows.length, file.boundary - (file.rows[0]?.ordinal ?? 0)));
}

/** 本地轮次的起止记录及所属事件 */
interface ITurn {
	/** 唯一标识轮次开始的 `task_started` 记录 */
	start: ITurnStart;

	/** 轮次结束记录，如 `task_complete` 或 `turn_aborted`，缺失、重复或早于开始记录时省略 */
	stop?: TTurnEnd;

	/** 归入该轮次的事件，按文件中的行号排列 */
	events: TEvidence[];
}

/** 单个物理文件中重建的轮次和工具调用结果 */
interface IRun {
	/** 按轮次 ID 索引的本地轮次，键如 `turn_demo01` */
	turns: Map<string, ITurn>;

	/** 工具调用行号到同轮返回记录列表的映射 */
	outputs: Map<number, IResult[]>;
}

/**
 * 按关联键登记一条候选记录
 * @param index 以 null 标记重复键的候选索引
 * @param key 需要唯一匹配的关联键，轮次如 `turn_demo01`，工具调用如 `function_call/call_demo01`
 * @param row 待登记的原始记录
 */
function add<T extends TEvidence>(index: Map<string, T | null>, key: string, row: T): void {
	// 重复键一律标为冲突，避免用后出现的记录覆盖原候选
	index.set(key, index.has(key) ? null : row);
}

/**
 * 判断记录是否为模型发起的工具调用
 * @param row 当前物理行
 */
export function isCall(row: TEvidence): row is ICall {
	return row.kind === "function_call" || row.kind === "custom_tool_call";
}

/**
 * 判断记录是否为工具调用的返回结果
 * @param row 当前物理行
 */
function isResult(row: TEvidence): row is IResult {
	return row.kind === "function_call_output" || row.kind === "custom_tool_call_output";
}

/**
 * 重建文件中的本地轮次及工具调用与返回的对应关系
 * @param file 经过文件身份校验的原始投影
 */
export function reconstruct(file: IRollout): IRun {
	// 跳过继承的上下文，避免把父线程的终态当作本地轮次的结束
	const rows = file.rows.slice(localStart(file));
	const starts = new Map<string, ITurnStart | null>();
	const ends = new Map<string, TTurnEnd | null>();
	const requests = new Map<string, ICall | null>();
	const results = new Map<string, IResult[]>();

	// 在整个本地片段内检查唯一性，避免丢弃未归组的记录后误配同键调用
	for (const row of rows) {
		if (row.kind === "task_started" && row.turn) {
			add(starts, row.turn, row);
		} else if ((row.kind === "task_complete" || row.kind === "turn_aborted") && row.turn) {
			add(ends, row.turn, row);
		} else if (isCall(row) && row.ref) {
			add(requests, row.kind + "/" + row.ref, row);
		} else if (isResult(row) && row.ref) {
			// 按工具协议和调用 ID 一起匹配，保留同一调用的全部候选返回
			const key = row.kind.replace(/_output$/, "") + "/" + row.ref;
			const values = results.get(key) ?? [];
			values.push(row);
			results.set(key, values);
		}
	}

	// 用唯一的开始记录建立轮次，只接受唯一且晚于开始记录的终态
	const turns = new Map<string, ITurn>();
	for (const [key, start] of starts) {
		if (!start) continue;
		const turn: ITurn = { start, events: [] };
		const end = ends.get(key);
		if (end && end.line > start.line) turn.stop = end;
		turns.set(key, turn);
	}

	// 按文件顺序跟踪尚未结束的轮次，记录工具调用和返回各自所属的轮次
	const open = new Set<string | undefined>();
	const placement = new Map<ICall | IResult, ITurn>();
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

		// 显式轮次可接收晚到的事件，未指定轮次时只归入唯一尚未结束的轮次
		const inferred = open.size === 1 ? open.values().next().value : undefined;
		const key = row.type === "response_item" ? inferred : row.turn ?? inferred;
		const turn = key ? turns.get(key) : undefined;
		if (!turn || row.line < turn.start.line) continue;
		if (row.type === "item_completed" && row.owner && row.owner !== file.thread) continue;
		turn.events.push(row);
		if (isCall(row) || isResult(row)) placement.set(row, turn);
	}

	const outputs = new Map<number, IResult[]>();
	for (const [key, call] of requests) {
		if (!call) continue;
		const turn = placement.get(call);
		const candidates = results.get(key);
		if (!turn || !candidates) continue;
		const line = call.line;

		/**
		 * 判断返回记录是否位于同一轮次的调用之后
		 * @param result 同一协议和调用键下的返回
		 */
		function matches(result: IResult): boolean {
			return result.line > line && placement.get(result) === turn;
		}

		// 同键返回必须全部满足顺序和轮次约束，不能只选其中一条
		if (candidates.every(matches)) outputs.set(line, candidates);
	}
	return { turns, outputs };
}
