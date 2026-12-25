/** 独立回放共用的虚构主会话标识和插件可发现的相对路径 */
const sessionId = "123e4567-e89b-42d3-a456-426614174002";
const base = "projects/D--demo/" + sessionId;

/**
 * 按实际行序写出合成的 Claude Code 记录，主流和子流分别从第一行定位
 * @param records 按物理行排列的原生对象
 * @param agentId 子代理的合成标识，主流省略
 */
function jsonl(records: object[], agentId?: string) {
	return records.map(row => JSON.stringify({ sessionId, agentId, isSidechain: !!agentId, ...row })).join("\n") + "\n";
}

/** 构造 A3 的双耗时样本，保留不同的消息时间戳和工具上报值 */
export function claudeTimingFiles() {
	return { [base + ".jsonl"]: jsonl([
		{ type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "检查演示构建" }, timestamp: "2026-01-01T00:00:00.000Z" },
		{ type: "assistant", uuid: "a1", timestamp: "2026-01-01T00:00:01.000Z",
			message: { id: "m1", stop_reason: "tool_use", content: [
				{ type: "tool_use", id: "build", name: "Bash", input: { command: "pnpm test demo-build", description: "运行演示构建测试" } }
			] } },
		{ type: "user", uuid: "r1", timestamp: "2026-01-01T00:00:17.198Z", sourceToolAssistantUUID: "a1",
			toolUseResult: { durationMs: 11107, exitCode: 0, stdout: "demo-build complete" },
			message: { content: [{ type: "tool_result", tool_use_id: "build", content: "demo-build complete" }] } }
	]) };
}

/** 构造 A2 同轮并行读取，先返回拒绝再返回实际读取的 12 行，保留两种发言阶段和连续辅助记录 */
export function claudeReadFiles() {
	const content = Array.from({ length: 12 }, (_, index) => "export const line" + (index + 1) + " = true").join("\n");
	return { [base + ".jsonl"]: jsonl([
		{ type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "核对两个演示文件" } },
		{ type: "assistant", uuid: "a1", message: { id: "m1", stop_reason: "tool_use", content: [
			{ type: "text", text: "正在读取演示文件" },
			{ type: "tool_use", id: "read", name: "Read", input: { file_path: "src/demo.ts", offset: 1, limit: 80 } },
			{ type: "tool_use", id: "blocked", name: "Read", input: { file_path: "src/blocked.ts" } }
		] } },
		{ type: "user", uuid: "r2", sourceToolAssistantUUID: "a1", toolDenialKind: "permission-rule",
			message: { content: [{ type: "tool_result", tool_use_id: "blocked", is_error: true, content: "read-denied" }] } },
		{ type: "user", uuid: "r1", sourceToolAssistantUUID: "a1",
			toolUseResult: { type: "text", file: { filePath: "src/demo.ts", startLine: 1, numLines: 12, totalLines: 12, content } },
			message: { content: [{ type: "tool_result", tool_use_id: "read", content }] } },
		{ type: "assistant", uuid: "a2", message: { id: "m2", stop_reason: "end_turn",
			content: [{ type: "text", text: "一个文件返回了内容，另一项读取被拒绝" }] } },
		{ type: "last-prompt", lastPrompt: "核对两个演示文件" },
		{ type: "atis-latch", uuid: "latch", body: "demo" }
	]) };
}

/** 构造 A2 主流与子流共用工具声明 ID 的边界，避免把主流成功与子流失败串联 */
export function claudeDelegationFiles() {
	const agentId = "a1111111111111111";
	const child = base + "/subagents/agent-" + agentId;
	return {
		[base + ".jsonl"]: jsonl([
			{ type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "委派演示任务" } },
			{ type: "assistant", uuid: "a1", message: { id: "m1", content: [
				{ type: "tool_use", id: "shared", name: "Agent", input: { subagent_type: "Explore", description: "检查演示入口" } }
			] } },
			{ type: "user", uuid: "r1", sourceToolAssistantUUID: "a1", toolUseResult: { agentId, status: "completed", totalToolUseCount: 1 },
				message: { content: [{ type: "tool_result", tool_use_id: "shared", content: "delegation-completed" }] } }
		]),
		[child + ".meta.json"]: JSON.stringify({ agentType: "Explore", toolUseId: "shared", spawnDepth: 1 }),
		[child + ".jsonl"]: jsonl([
			{ type: "assistant", uuid: "a1", message: { id: "m1", content: [
				{ type: "tool_use", id: "shared", name: "Bash", input: { command: "pnpm test demo-child" } }
			] } },
			{ type: "user", uuid: "r1", sourceToolAssistantUUID: "a1", toolUseResult: { exitCode: 1 },
				message: { content: [{ type: "tool_result", tool_use_id: "shared", is_error: true, content: "child-failed" }] } }
		], agentId)
	};
}
