import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 在测试目录创建同时包含隐藏块、两个交错工具和一个待派发子代理的 Claude Code 会话
 * @param home 当前测试的临时配置目录
 * @param sessionId 与 Codex 样本共用的合成 ID
 */
export function sampleClaude(home: string, sessionId: string): string {
	const project = join(home, "projects", "test");
	mkdirSync(project, { recursive: true });
	const base = { sessionId, cwd: "C:/test", version: "2.1.287" };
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
		{ ...base, type: "assistant", message: { content: [{ type: "tool_use", name: "Agent", id: "delegate" }] } },
	];
	const lines: string[] = [];
	for (const row of rows) lines.push(JSON.stringify(row));
	writeFileSync(join(project, sessionId + ".jsonl"), lines.join("\n") + "\n");
	return join(project, sessionId, "subagents");
}
