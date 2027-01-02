import assert from "node:assert/strict";
import { withSourceRoot } from "./source.js";
import { discoverSessions } from "../../packages/engine/ingest.js";
import claude from "../../plugins/claude-code/index.js";
import { readStreams } from "../../plugins/claude-code/streams.js";

/**
 * 核对 Claude 原生调用跨度、通知和备份，保留拆分为独立请求与回执前的协议状态
 * @param root 合成项目目录
 * @param entryId 需核验的主会话 ID，省略时使用第一份合成样本
 */
export async function readConversation(root: string, entryId?: string) {
	const signal = new AbortController().signal;
	const { sessions } = await discoverSessions(claude, { root, signal });
	const entry = sessions.flatMap(session => session.entries).find(item => !entryId || item.id === entryId);
	assert.ok(entry);
	const trace = await withSourceRoot(claude, root, ctx => readStreams(ctx, entry));
	return { sessions, trace };
}
