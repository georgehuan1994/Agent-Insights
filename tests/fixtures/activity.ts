import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 在隔离的 Claude 目录中生成一轮并行读取、搜索与脚本核对的会话
 * @param root 测试工作台的临时根目录
 * @param withFailure 是否追加带失败回执的 Git 命令，验证语言切换时仍能核对原始错误
 * @param withMixedResults 是否加入任务状态、内容搜索与结构化命令输出，验证清单中的单行结果
 * @returns 两份同名文档的完整路径和需要按需补读的原始命令
 */
export function createActivitySession(root: string, withFailure = false, withMixedResults = false) {
	const project = join(root, "claude", "projects", "D--demo");
	const sessionId = "123e4567-e89b-42d3-a456-426614174022";
	const cwd = "D:\\演示项目\\Studio Workspace";

	// 仅在日志中使用长路径，末段目录及文件名超出普通属性的 256 字符上限
	const base = [cwd, "Source", "Client", "TypeScript", "Components", "Gameplay", "QuestSystem", "Configuration",
		"Tooling", "Narrative", "Campaigns", "Episode 02", "QuestRecall", "Authoring", "Interaction", "Rewards",
		"Checklist", "Validation", "Schemas", "Runtime", "Localization", "Simplified Chinese", "主线任务"].join("\\");
	const reference = base + "\\references\\verification.md";
	const example = base + "\\examples\\verification.md";
	const command = 'pwsh -File .\\tools\\check.ps1 -Mode Recall -Input "' + reference + '" -Report summary';
	const output = JSON.stringify({ ok: true, data: { mode: "workspaceReady", project: "demo", openEditors: 8 } });
	const records = [
		{ type: "user", uuid: "question", message: { content: "核对主线回顾任务的配置引用，并检查验证文档和示例是否一致" } },
		{ type: "assistant", uuid: "read", message: { id: "read-pair", content: [
			{ type: "tool_use", name: "Read", id: "reference", input: { file_path: reference } },
			{ type: "tool_use", name: "Read", id: "example", input: { file_path: example } }
		] } },

		// 示例文档先返回，验证工具关联独立于返回顺序
		{ type: "user", uuid: "example-result", sourceToolAssistantUUID: "read",
			toolUseResult: { file: { filePath: example, startLine: 1, numLines: 37, totalLines: 37 } },
			message: { content: [{ type: "tool_result", tool_use_id: "example", content: "示例配置" }] } },
		{ type: "user", uuid: "reference-result", sourceToolAssistantUUID: "read",
			toolUseResult: { file: { filePath: reference, startLine: 1, numLines: 49, totalLines: 49 } },
			message: { content: [{ type: "tool_result", tool_use_id: "reference", content: "验证步骤" }] } },
		{ type: "last-prompt", lastPrompt: "核对主线任务" },
		{ type: "atis-latch", uuid: "marker" },
		{ type: "attachment", attachment: { type: "total_tokens_reminder", text: "<total_tokens>14964070 tokens left</total_tokens>" } },
		{ type: "assistant", uuid: "check", message: { id: "check-tools", content: [
			{ type: "tool_use", name: "Grep", id: "lookup", input: { path: cwd + "\\Source", pattern: "RecallConfig", glob: "*.ts" } },
			{ type: "tool_use", name: "Bash", id: "verify", input: { command, description: "核对回顾任务的配置引用" } }
		] } },
		{ type: "user", uuid: "lookup-result", sourceToolAssistantUUID: "check", toolUseResult: { numFiles: 4, totalMatches: 12 },
			message: { content: [{ type: "tool_result", tool_use_id: "lookup", content: "4 个文件有 12 处引用" }] } },
		{ type: "user", uuid: "verify-result", sourceToolAssistantUUID: "check", toolUseResult: { stdout: "验证通过", exitCode: 0 },
			message: { content: [{ type: "tool_result", tool_use_id: "verify", content: "验证通过" }] } },

		// 内容搜索只报告返回行数，命令没有退出码，均不能用原始输出或无关计数填充结果列
		...(withMixedResults ? [
			{ type: "assistant", uuid: "review", message: { id: "review-tools", content: [
				{ type: "tool_use", name: "TaskGet", id: "get", input: { taskId: "1" } },
				{ type: "tool_use", name: "Grep", id: "events", input: { path: cwd + "\\Source\\QuestRecall", glob: "*.ts", output_mode: "content",
					pattern: "OnRecallEntryChanged|OnRecallChapterLoaded|RefreshCompletionStatus|UpdateRecallRewardPreview|GetRecallDisplayConfig" } }
			] } },
			{ type: "user", uuid: "get-result", sourceToolAssistantUUID: "review", toolUseResult: { task: { id: "1", status: "in_progress" } },
				message: { content: [{ type: "tool_result", tool_use_id: "get", content: "正在核对配置" }] } },
			{ type: "user", uuid: "events-result", sourceToolAssistantUUID: "review", toolUseResult: { numFiles: 0, numLines: 47 },
				message: { content: [{ type: "tool_result", tool_use_id: "events", content: "已找到相关事件" }] } },
			{ type: "assistant", uuid: "finish", message: { id: "finish-tools", content: [
				{ type: "tool_use", name: "TaskUpdate", id: "update", input: { taskId: "1", status: "completed" } },
				{ type: "tool_use", name: "Bash", id: "status", input: { command: "workspace-cli status --json", description: "检查工作区状态" } }
			] } },
			{ type: "user", uuid: "update-result", sourceToolAssistantUUID: "finish",
				toolUseResult: { taskId: "1", updatedFields: ["status"], success: true, statusChange: { from: "in_progress", to: "completed" } },
				message: { content: [{ type: "tool_result", tool_use_id: "update", content: "已更新核对任务" }] } },
			{ type: "user", uuid: "status-result", sourceToolAssistantUUID: "finish", toolUseResult: { stdout: output },
				message: { content: [{ type: "tool_result", tool_use_id: "status", content: output }] } }
		] : []),

		// 命令文本足以识别用途，脚本返回的诊断则须原样保留
		...(withFailure ? [
			{ type: "assistant", uuid: "diff", message: { id: "diff-tool", content: [
				{ type: "tool_use", name: "Bash", id: "stats", input: { command: "git diff --stat" } }
			] } },
			{ type: "user", uuid: "diff-result", sourceToolAssistantUUID: "diff", toolUseResult: { exitCode: 128 },
				message: { content: [{ type: "tool_result", tool_use_id: "stats", is_error: true, content: "fatal: not a git repository" }] } }
		] : []),
		{ type: "assistant", uuid: "answer", message: { id: "answer", stop_reason: "end_turn",
			content: [{ type: "text", text: "已检查 4 个文件中的 12 处引用，验证文档与示例一致。" }] } }
	];
	mkdirSync(project, { recursive: true });
	const lines = records.map((row, index) => JSON.stringify({
		sessionId, cwd, timestamp: new Date(Date.UTC(2026, 0, 2, 3, 4, 0, index * 600)).toISOString(), ...row
	}));
	writeFileSync(join(project, sessionId + ".jsonl"), lines.join("\n") + "\n");
	return { reference, example, command };
}
