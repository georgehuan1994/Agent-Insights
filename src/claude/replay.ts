import type { TClaudeReplay, TNativeOrigin, TNativeRound } from "../shared/replay.js";
import { loadClaudeSession } from "./source.js";
import { reconstructClaude } from "./events.js";

/**
 * 为选定的 Claude Code 会话或子代理构建回放数据
 * @param home Claude Code 配置根目录，如 `D:\.claude`
 * @param id 主会话 ID 或子代理组合 ID，主会话如 `123e4567-e89b-12d3-a456-426614174000`
 * @param path 目录中与 ID 对应的文件路径
 * 主会话文件如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl`
 * @param stamps 按文件绝对路径接收会话正文和子代理元数据版本标记的索引
 */
export function buildClaudeReplay(home: string, id: string, path: string, stamps: Map<string, string>): TClaudeReplay {
	const sources = loadClaudeSession(home, id, path);
	const files: TNativeOrigin[] = [];
	const rounds: TNativeRound[] = [];
	const peers = new Map<string, string>();
	const conflicts = new Set<string>();
	const stopped = new Set<string>();

	// 同时登记正文与元数据的版本，任一来源变化都可能影响回放
	for (const source of sources) {
		stamps.set(source.path, source.stamp);
		if (source.role !== "main" && source.meta) {
			stamps.set(source.meta.metaPath, source.meta.metaStamp);
			if (source.meta.stoppedByUser) stopped.add(source.thread);
		}

		// 选定文件使用自身身份，只有附属子代理需要单独的导航名称
		const origin = { label: source.label, path: source.path, thread: source.thread, first: 1, last: source.raw.length };
		if (source.role !== "agent") {
			files.push({ ...origin, role: source.role });
			continue;
		}
		files.push({ ...origin, role: "agent", agent: source.agent });

		// 收集派发键与子代理的对应关系，记录无法唯一定位的键
		const key = source.meta.toolUseId;
		if (peers.has(key)) conflicts.add(key);
		peers.set(key, source.thread);
	}

	// 移除冲突键，避免跳转到错误的子代理
	for (const key of conflicts) peers.delete(key);
	for (const source of sources) {
		// 子文件与主文件共用会话 ID，重建附属子代理时隔离主会话的派发映射
		const timeline = reconstructClaude(source, source.role === "main" ? peers : new Map());
		for (const round of timeline) {
			for (const item of round.entries) {
				// 仅在元数据明确记录用户停止时覆盖对应调用的状态
				if (item.peer && stopped.has(item.peer)) item.status = "子代理已被用户停止";
			}
			rounds.push(round);
		}

		// 条目已保留所需原文，释放该文件的完整行数组
		source.raw.length = 0;
	}
	return { provider: "claude", standaloneAgent: sources[0].role === "standalone", files, rounds,
		created: Date.now(), version: sources[0].version };
}
