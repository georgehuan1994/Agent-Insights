import type { IOrigin, IReplay, IRound } from "../replay/model.js";
import { loadClaudeSession } from "./source.js";
import { reconstructClaude } from "./events.js";

/**
 * 为选定的 Claude Code 会话或子代理构建回放数据
 * @param home Claude Code 配置根目录
 * @param id 已枚举的主会话或独立子代理 ID
 * @param path 目录提供的物理路径
 * @param stamps 用于接收会话文件和派发元数据版本的缓存索引
 */
export function buildClaudeReplay(home: string, id: string, path: string, stamps: Map<string, string>): IReplay {
	const sources = loadClaudeSession(home, id, path);
	const files: IOrigin[] = [];
	const rounds: IRound[] = [];
	const peers = new Map<string, string>();
	const conflicts = new Set<string>();
	const stopped = new Set<string>();

	// 同时登记正文与元数据的版本，任一来源变化都可能影响回放
	for (const source of sources) {
		stamps.set(source.path, source.stamp);
		if (source.metaPath && source.metaStamp) stamps.set(source.metaPath, source.metaStamp);
		if (source.stoppedByUser) stopped.add(source.thread);
		files.push({ label: source.label, path: source.path, thread: source.thread, agent: source.agent,
			first: 1, last: source.raw.length });

		// 收集派发键与子代理的对应关系，记录无法唯一定位的键
		const key = source.toolUseId;
		if (!source.agent || !key) continue;
		if (peers.has(key)) conflicts.add(key);
		peers.set(key, source.thread);
	}

	// 移除冲突键，避免跳转到错误的子代理
	for (const key of conflicts) peers.delete(key);
	for (const source of sources) {
		// 子文件与主文件共用会话 ID，重建附属子代理时隔离主会话的派发映射
		const timeline = reconstructClaude(source, source.agent ? new Map() : peers);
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
	return { provider: "claude", standaloneAgent: id.includes("~"), files, rounds,
		created: Date.now(), version: sources[0]?.version ?? "" };
}
