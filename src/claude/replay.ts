import type { IOrigin, IReplay, IRound } from "../replay/model.js";
import { loadClaudeSession } from "./source.js";
import { reconstructClaude } from "./events.js";

/**
 * 先验证本地父子关系再装配各自的流，子文件复用 sessionId 但不共用主流的调用表
 * @param home Claude Code 配置根目录
 * @param id 已枚举的主会话或独立子代理 ID
 * @param path 目录提供的物理路径
 * @param stamps 交给缓存的原始文件及派发元数据版本
 */
export function buildClaudeReplay(home: string, id: string, path: string, stamps: Map<string, string>): IReplay {
	const sources = loadClaudeSession(home, id, path);
	const files: IOrigin[] = [];
	const rounds: IRound[] = [];
	const peers = new Map<string, string>();
	const conflicts = new Set<string>();
	const stopped = new Set<string>();
	for (const source of sources) {
		stamps.set(source.path, source.stamp);
		if (source.metaPath && source.metaStamp) stamps.set(source.metaPath, source.metaStamp);
		if (source.stoppedByUser) stopped.add(source.thread);
		files.push({ label: source.label, path: source.path, thread: source.thread, agent: source.agent,
			first: 1, last: source.raw.length });
		const key = source.toolUseId;
		if (!source.agent || !key) continue;
		if (peers.has(key)) conflicts.add(key);
		peers.set(key, source.thread);
	}
	for (const key of conflicts) peers.delete(key);
	for (const source of sources) {
		const timeline = reconstructClaude(source, source.agent ? new Map() : peers);
		for (const round of timeline) {
			for (const item of round.entries) {
				if (item.peer && stopped.has(item.peer)) item.status = "子代理已被用户停止";
			}
			rounds.push(round);
		}
		source.raw.length = 0;
	}
	return { provider: "claude", standaloneAgent: id.includes("~"), files, rounds,
		created: Date.now(), version: sources[0]?.version ?? "" };
}
