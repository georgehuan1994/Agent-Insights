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

test("保留未知步骤和未解析尾段，时间轴不能将已知前缀当成最后一步", () => {
	for (const [command, last] of [["git status && custom-tool", "unknown"], ["pnpm test | unknown", "unknown"],
		["git status; cat $FILE; pnpm build", "unparsed"]] as const) {
		const summary = commandSummary(bash(command, "调用说明"))!;
		assert.equal(summary.steps.length, 2);
		assert.equal(summary.steps.at(-1)?.action.kind, last);
		assert.equal(summary.agent, true);
		assert.equal(summary.description, "调用说明");
	}

	// 解释器的最后一个原生参数也可能只包含部分可解释的语句
	const argv = ["pwsh", "-Command", "git status; cat $FILE; pnpm build"];
	assert.deepEqual(commandSummary({ kind: "command.run", command: { raw: argv.join(" "), argv } })?.steps.map(s => s.action.kind),
		["gitStatus", "unparsed"]);
});

test("没有可信步骤时保留通用标题和原文", () => {
	for (const command of ["other; missing", "cat $FILE", "git diff > saved.txt", 'rg "foo', "rg abc |"]) {
		const summary = commandSummary(bash(command))!;
		assert.deepEqual(summary.steps, [{ operator: "", action: { kind: "partial" } }]);
		assert.equal(summary.preview, command);
		assert.equal(commandSummary(bash(command, "调用说明"))?.agent, true);
	}
});

test("长解释器路径不挤占正文预览，脚本不能静态解析时仍保留原始排版", () => {
	// 启动程序的路径本身已超过列表上限，预览必须在截短前取得最后一个脚本参数
	const path = "C:\\Program Files\\WindowsApps\\" + "Demo.Runtime_1.0_x64\\".repeat(12) + "pwsh.exe";
	const script = "$files = Get-ChildItem\r\n\t$files | Select-Object -First 2";
	const argv = [path, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
	const raw = argv.join(" ");
	for (const command of [{ raw, argv }, { raw }, { raw: '"' + path + '" -c "' + script + '"' }]) {
		const summary = commandSummary({ kind: "command.run", command })!;
		assert.equal(summary.body, script);
		assert.equal(summary.expandable, true);
		assert.equal(summary.preview.length, 240);
		assert.doesNotMatch(summary.preview, /Get-ChildItem/);
		assert.deepEqual(summary.steps, [{ operator: "", action: { kind: "partial" } }]);
	}

	// 短命令也要能补读解释器，嵌套的第二层包装属于脚本本身
	for (const [raw, body] of [
		["powershell -c git status", "git status"],
		["/bin/bash -lc 'pwsh -Command git status'", "pwsh -Command git status"],
		['sh -c "echo $HOME"', "echo $HOME"],
	] as const) {
		const summary = commandSummary(bash(raw))!;
		assert.equal(summary.body, body);
		assert.equal(summary.preview, raw);
		assert.equal(summary.expandable, true);
	}
});

test("未确认的包装、额外参数与来源截断保留原始预览，不从参数数组补回遮盖内容", () => {
	for (const raw of ["node -c source.js", "bash -Command date", "pwsh -lc pwd", "pwsh -File demo.ps1", "sh -c 'echo hello' arg"]) {
		const summary = commandSummary(bash(raw))!;
		assert.equal(summary.preview, raw);
		assert.equal(summary.body, undefined);
		assert.equal(summary.expandable, undefined);
	}

	// 有原生参数时不能再把多个参数拼回单个脚本，来源截断时也不重建包装范围
	for (const command of [
		{ raw: "bash -c echo hello", argv: ["bash", "-c", "echo", "hello"] },
		{ raw: "pwsh -Command git", truncated: true },
		{ raw: "pwsh -Command 〔内容已遮盖〕", argv: ["pwsh", "-Command", "hidden_script"] },
	]) {
		const summary = commandSummary({ kind: "command.run", command })!;
		assert.equal(summary.preview, command.raw);
		assert.equal(summary.body, undefined);
		assert.doesNotMatch(JSON.stringify(summary), /hidden_script/);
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

	// 短多行预览已有完整正文，是否因面板过窄而需要展开由列表测量
	const multiple = bash("git status\n\tpnpm test");
	assert.equal(commandSummary(multiple)?.preview, "git status pnpm test");
	assert.equal(commandSummary(multiple)?.expandable, undefined);
	assert.equal(commandSummary(multiple)?.body, multiple.command.raw);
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
