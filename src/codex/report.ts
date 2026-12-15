import { realpathSync } from "node:fs";

import { history, isCall, localStart, reconstruct, type Run, type Turn } from "./reconstruct.js";
import { readRollout, ReadFailure, type Evidence, type Rollout } from "./rollout.js";

interface Survey {
	/** 身份和容器都通过核对的文件 */
	files: Rollout[];
	/** 被隔离的来源，仅保留原因与物理行号 */
	failures: ReadFailure[];
	/** 物理 ID 到来源的多值索引 */
	index: Map<string, Rollout[]>;
}

interface Summary {
	/** 全样本的观察数量 */
	counts: Record<string, number>;
	/** 每种固定错误类型的文件数量 */
	rejected: Record<string, number>;
}

interface TraceTurn {
	/** 仅在当前时间线有效的根轮次代号，保留有歧义的多个候选 */
	roots: number[];
	/** 轮次和终态的来源行 */
	line: number;
	/** 缺失或冲突时不填写 */
	endLine?: number;
	/** 观测到的终态类型 */
	status: string;
	/** 轮次终态声明的时长 */
	durationMs?: number;
	/** 有明确归属的迟到事件数量 */
	late: number;
	/** 只含固定类型和数值的事件 */
	events: Record<string, string | number | number[] | undefined>[];
}

type Timeline = Record<string, number | boolean | undefined | TraceTurn[]>;

/**
 * 汇总文件快照。相同来源重复传入只计一次，不同来源的 ID 冲突单独报告
 * @param paths 已选中的文件路径
 */
export function inspect(paths: string[]): Survey {
	const files: Rollout[] = [];
	const failures: ReadFailure[] = [];
	const seen = new Set<string>();
	const index = new Map<string, Rollout[]>();
	for (const path of paths) {
		try {
			const resolved = realpathSync(path);
			if (seen.has(resolved)) continue;
			seen.add(resolved);
			const file = readRollout(resolved);
			const list = index.get(file.id) ?? [];
			list.push(file);
			index.set(file.id, list);
		} catch (error) {
			failures.push(error instanceof ReadFailure ? error : new ReadFailure("path"));
		}
	}
	for (const choices of index.values()) {
		const file = choices[0];
		if (choices.length === 1 && file) files.push(file);
		else {
			for (let i = 0; i < choices.length; i++) failures.push(new ReadFailure("duplicate-rollout"));
		}
	}
	return { files, failures, index };
}

/**
 * 汇总白名单事件，保持物理行、继承区间、本地执行三种不同口径
 * @param data 同一批次的来源及读取失败
 */
export function summarize(data: Survey): Summary {
	const counts = {
		files: data.files.length, threads: 0, rows: 0, partial: 0, rejected: data.failures.length,
		bases: 0, verifiedBases: 0, missingPrefixes: 0, childBoundaries: 0, boundaryConflicts: 0,
		boundaryConflictStarts: 0, copiedForkStarts: 0, copiedForkCalls: 0, copiedForkUsage: 0,
		inheritedStarts: 0, inheritedCalls: 0, inheritedCompactions: 0,
		starts: 0, completed: 0, aborted: 0, unresolved: 0, unlinkedEnds: 0, conflictingEnds: 0,
		calls: 0, pairs: 0, multipleResults: 0, missingResults: 0, unpairedResults: 0, anonymousResults: 0,
		commands: 0, changes: 0,
		late: 0, unplaced: 0, compactions: 0, compactionLinks: 0, usageRows: 0, snapshots: 0,
		unknownTopLevel: 0,
	};
	const threads = new Set<string>();
	const rejected: Record<string, number> = {};
	for (const failure of data.failures) rejected[failure.message] = (rejected[failure.message] ?? 0) + 1;
	for (const file of data.files) {
		threads.add(file.thread);
		counts.rows += file.rows.length;
		if (file.tail) counts.partial++;
		if (file.boundary !== undefined) counts.childBoundaries++;
		if (file.boundaryConflict) counts.boundaryConflicts++;
		if (file.base) counts.bases++;
		if (!history(file, data.index)) counts.missingPrefixes++;
		else if (file.base) counts.verifiedBases++;
		const cut = localStart(file);
		// 仅在来源唯一、没有物理前缀指针和子代理边界时核查旧 fork 复制的共同键
		const shared = new Set<string>();
		if (file.fork && !file.base && file.boundary === undefined) {
			const parents = data.index.get(file.fork);
			if (parents?.length === 1 && parents[0]?.thread === file.fork) {
				for (const row of parents[0].rows) {
					if (row.kind === "task_started" && row.turn) shared.add("turn/" + row.turn);
					if ((isCall(row) || row.kind === "token_usage_record") && row.ref) shared.add(row.kind + "/" + row.ref);
				}
			}
		}
		for (const [position, row] of file.rows.entries()) {
			if (row.kind === "unknown") counts.unknownTopLevel++;
			if (position < cut) {
				if (row.kind === "task_started") counts.inheritedStarts++;
				if (isCall(row)) counts.inheritedCalls++;
				if (row.kind === "compacted") counts.inheritedCompactions++;
				continue;
			}
			if (shared.size && row.kind === "task_started" && row.turn && shared.has("turn/" + row.turn)) counts.copiedForkStarts++;
			if (shared.size && row.ref && shared.has(row.kind + "/" + row.ref)) {
				if (isCall(row)) counts.copiedForkCalls++;
				if (row.kind === "token_usage_record") counts.copiedForkUsage++;
			}
			switch (row.kind) {
				case "CommandExecution": counts.commands++; break;
				case "FileChange": counts.changes++; break;
				case "compacted": counts.compactions++; break;
				case "token_usage_record": counts.usageRows++; break;
				case "token_count": counts.snapshots++; break;
			}
		}
		const run = reconstruct(file);
		if (file.boundaryConflict) counts.boundaryConflictStarts += run.starts;
		counts.starts += run.starts;
		counts.calls += run.calls.length;
		counts.pairs += run.pairs.size;
		counts.multipleResults += run.multipleResults.size;
		counts.missingResults += run.missingResults;
		counts.unpairedResults += run.unpairedResults;
		counts.anonymousResults += run.anonymousResults;
		counts.unlinkedEnds += run.unlinkedEnds;
		counts.conflictingEnds += run.conflictingEnds;
		counts.unplaced += run.unplaced;
		counts.compactionLinks += run.compactionLinks.size;
		for (const turn of run.turns.values()) {
			if (turn.stop?.kind === "task_complete") counts.completed++;
			if (turn.stop?.kind === "turn_aborted") counts.aborted++;
			counts.late += turn.late;
		}
	}
	counts.threads = threads.size;
	counts.unresolved = counts.starts - counts.completed - counts.aborted;
	return { counts, rejected };
}

/**
 * 仅引用原始物理行号
 * @param row 候选返回
 */
function lineOf(row: Evidence): number {
	return row.line;
}

/**
 * 生成可分享的相对时间线，不输出 ID、路径、自由文本或工具参数
 * @param turn 当前物理文件中的一个轮次
 * @param run 用于查询可靠的工具返回行
 * @param peers 本次调用内的子线程代号
 * @param rootIds 当前文件的根轮次代号
 */
function traceTurn(turn: Turn, run: Run, peers: Map<string, number>, rootIds: Map<string, number>): TraceTurn {
	const start = turn.start.time;
	const events = [];
	const roots: number[] = [];
	for (const key of turn.roots) {
		const alias = rootIds.get(key) ?? rootIds.size + 1;
		rootIds.set(key, alias);
		roots.push(alias);
	}
	for (const row of turn.events) {
		if (["other_item", "other_response", "other_event"].includes(row.kind)) continue;
		if (row.peer && !peers.has(row.peer)) peers.set(row.peer, peers.size + 1);
		events.push({
			line: row.line, ordinal: row.ordinal, kind: row.kind,
			atMs: start !== undefined && row.time !== undefined ? row.time - start : undefined,
			startMs: start !== undefined && row.start !== undefined ? row.start - start : undefined,
			endMs: start !== undefined && row.finish !== undefined ? row.finish - start : undefined,
			resultLine: run.pairs.get(row.line)?.line,
			usageLine: run.compactionLinks.get(row.line),
			candidateLines: run.multipleResults.get(row.line)?.map(lineOf),
			peer: row.peer ? peers.get(row.peer) : undefined,
			exit: row.exit, tokens: row.tokens,
		});
	}
	return {
		roots, line: turn.start.line, endLine: turn.stop?.line, status: turn.stop?.kind ?? "unresolved",
		durationMs: turn.stop?.duration, late: turn.late, events,
	};
}

/**
 * 生成单个文件的脱敏轨迹，未归属行不强塞给最后一轮
 * @param file 已校验的物理来源
 */
export function timeline(file: Rollout): Timeline {
	const run = reconstruct(file);
	const peers = new Map<string, number>();
	const roots = new Map<string, number>();
	const turns = [];
	for (const turn of run.turns.values()) turns.push(traceTurn(turn, run, peers, roots));
	return {
		rows: file.rows.length, skippedPrefix: localStart(file), tail: file.tail, hasHistoryBase: Boolean(file.base),
		boundaryConflict: Boolean(file.boundaryConflict),
		starts: run.starts, unplaced: run.unplaced, unlinkedEnds: run.unlinkedEnds, conflictingEnds: run.conflictingEnds,
		calls: run.calls.length, pairs: run.pairs.size, unpairedResults: run.unpairedResults, turns,
	};
}

/**
 * 用结构定位 Stage 0 的 C1，不将真实标识写入代码
 * @param file 已读入的来源
 */
export function isC1(file: Rollout): boolean {
	if (file.parent || file.rows.length !== 124 || file.rows[123]?.duration !== 90_220) return false;
	const commands: Evidence[] = [];
	let changes = 0;
	for (const row of file.rows) {
		if (row.kind === "CommandExecution") commands.push(row);
		if (row.kind === "FileChange") changes++;
	}
	return commands.length === 18 && changes === 2 && file.rows[1]?.kind === "task_started";
}
