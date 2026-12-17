import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 创建用于验证内容遮盖、工具配对和子代理发现的 Claude Code 测试会话
 * @param home 当前测试的临时配置目录
 * @param sessionId 写入主文件名和每条记录的合成会话 UUID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @returns 主会话对应的 `subagents` 目录路径，目录由调用方按需创建
 */
export function sampleClaude(home: string, sessionId: string): string {
	const project = join(home, "projects", "test");
	mkdirSync(project, { recursive: true });
	const base = { sessionId, cwd: "C:/test", version: "2.1.287", entrypoint: "universe-editor" };

	// 将隐藏块放在两次调用之前，并颠倒返回顺序，检验原始块号和调用 ID 的匹配
	const rows = [
		{ ...base, type: "user", origin: { kind: "human" }, message: { content: "核对工具" } },
		{ ...base, type: "assistant", uuid: "batch", message: { content: [
			{ type: "thinking", thinking: "HIDDEN_BLOCK", signature: "HIDDEN_SIG" },
			{ type: "tool_use", name: "Read", id: "read-left", input: { file_path: "left.ts" } },
			{ type: "tool_use", name: "Read", id: "read-right", input: { file_path: "right.ts", api_key: "HIDDEN_KEY" } },
		] } },
		{ ...base, type: "user", sourceToolAssistantUUID: "batch", message: { content: [
			{ type: "tool_result", tool_use_id: "read-right", content: "right output" },
		] } },
		{ ...base, type: "user", sourceToolAssistantUUID: "batch", message: { content: [
			{ type: "tool_result", tool_use_id: "read-left", content: "left output" },
		] } },
		{ ...base, type: "assistant", message: { content: [{ type: "thinking", thinking: "HIDDEN_ROW" }] } },

		// 先写入派发记录，子文件由测试在首次加载后补写
		{ ...base, type: "assistant", message: { content: [{ type: "tool_use", name: "Agent", id: "delegate" }] } },
	];
	const lines: string[] = [];
	for (const row of rows) lines.push(JSON.stringify(row));
	writeFileSync(join(project, sessionId + ".jsonl"), lines.join("\n") + "\n");
	return join(project, sessionId, "subagents");
}
