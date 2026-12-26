import { strict as assert } from "node:assert";
import { test } from "node:test";
import { commandSummary } from "./command-summary.js";
import { safe } from "./index-store.js";

/**
 * 模拟 Claude Bash 同一次调用中的命令和用途说明
 * @param command 尚未经列表截短的终端命令
 * @param description 跟随本次请求的 Agent 说明
 */
function bash(command: string, description?: string) {
	return { kind: "command.run" as const, command: { raw: command },
		purposes: description ? [{ role: "description" as const, source: "agent" as const, text: description }] : [] };
}

test("索引只保存动作、参数与连接符，切换显示语言无需重新解析命令", () => {
	const summary = commandSummary(bash("git diff --stat && pnpm test labels || pnpm build; git status"))!;
	assert.deepEqual(summary.steps, [
		{ operator: "", action: { kind: "gitDiffStat", scope: "unstaged", target: "" } },
		{ operator: "&&", action: { kind: "script", task: "test", target: "labels" } },
		{ operator: "||", action: { kind: "script", task: "build", target: "" } },
		{ operator: ";", action: { kind: "gitStatus", target: "" } },
	]);
	assert.equal("text" in summary || "english" in summary, false);
});

test("管道合并文件读取范围时保留前置条件，搜索及输出截取按步骤记录", () => {
	const summary = commandSummary(bash('cd src && Get-Content Quest.ts | Select-Object -Skip 99 -First 40'))!;
	assert.deepEqual(summary.steps, [
		{ operator: "", action: { kind: "cd", target: "src" } },
		{ operator: "&&", action: { kind: "readFrom", file: "Quest.ts", start: 100, count: 40 } },
	]);
	assert.deepEqual(commandSummary(bash("cat src/app.ts | tail -n 4"))?.steps, [
		{ operator: "", action: { kind: "tail", file: "app.ts", count: 4 } },
	]);
	assert.deepEqual(commandSummary(bash('rg -n "a|b" -g "*.ts" src | head -n 4'))?.steps, [
		{ operator: "", action: { kind: "search", pattern: "a|b", path: "src", pipe: false, glob: "*.ts", lines: true } },
		{ operator: "|", action: { kind: "select", skip: 0, count: 4 } },
	]);
});

test("无法完整解析时只采用同次命令的 Agent 说明，不从其他调用、卡片文本或结果借用", () => {
	const command = "pwsh -File .\\check.ps1 -Mode Recall";
	const description = "核对回顾任务的配置引用";
	const failed = { ...bash(command, description), outcome: "failed" };
	const first = commandSummary(failed)!;
	assert.equal(first.agent, true);
	assert.equal(first.description, description);
	assert.deepEqual(first.steps, []);
	assert.equal(first.preview, command);
	const second = commandSummary(bash(command))!;
	assert.deepEqual(second.steps, [{ operator: "", action: { kind: "powershell", file: "check.ps1" } }]);
	assert.equal(second.agent, undefined);

	// 原生工具名、宿主提示、权限理由均不能作为命令证据或 Agent 用途
	for (const nativeName of ["Bash", "exec_command", "run_in_terminal", "custom"]) {
		assert.equal(commandSummary({ kind: "command.run", nativeName, input: command }), undefined);
		const proposal = commandSummary({ ...bash(command), nativeName, purposes: [{ source: "agent", role: "justification", text: description }] });
		assert.equal(proposal?.agent, undefined);
	}
	assert.deepEqual(commandSummary(bash("pnpm test"))?.steps[0]?.action, { kind: "script", task: "test", target: "" });
});

test("组合步骤、变量和重定向无法确认时不把首段解释为整条命令", () => {
	for (const command of ["git status && custom-tool", "pnpm test | unknown", "cat $FILE", "git diff > saved.txt", 'rg "foo', "rg abc |"]) {
		const summary = commandSummary(bash(command))!;
		assert.deepEqual(summary.steps, [{ operator: "", action: { kind: "partial" } }]);
		assert.equal(summary.preview, command);
		assert.equal(commandSummary(bash(command, "调用说明"))?.agent, true);
	}
});

test("预览省略、来源截断和内容遮盖彼此独立", () => {
	// 把双码元字符放在截短边界，原文和来源的截断标记不受界面长度影响
	const long = bash("rg " + "x".repeat(235) + "🧭 src");
	const row = commandSummary(long)!;
	assert.equal(row.expandable, true);
	assert.equal(row.incomplete, undefined);
	assert.equal(row.preview, "rg " + "x".repeat(235) + "…");
	assert.equal(long.command.raw.length, 244);

	const multiple = bash("git status\npnpm test");
	assert.equal(commandSummary(multiple)?.preview, "git status pnpm test");
	assert.equal(commandSummary(multiple)?.expandable, true);
	assert.equal(multiple.command.raw, "git status\npnpm test");
	const partial = commandSummary({ kind: "command.run", command: { raw: "git status", truncated: true } });
	assert.equal(partial?.incomplete, true);
	assert.deepEqual(partial?.steps, [{ operator: "", action: { kind: "run" } }]);

	// 先交由真实宿主遮盖，再验证命令和用途没有通过派生说明重新出现
	const masked = safe(bash("rg token=hidden_value src", "核对隐藏的目标"));
	assert.equal(masked.command.raw, "rg token=〔内容已遮盖〕 src");
	assert.equal(commandSummary(masked)?.preview, masked.command.raw);
	assert.doesNotMatch(JSON.stringify(commandSummary(masked)), /hidden_value|核对隐藏/);
	assert.equal(commandSummary(safe(bash("custom-tool", "password=hidden_value")))?.description, "password=〔内容已遮盖〕");
});
