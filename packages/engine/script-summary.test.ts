import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { IAction } from "@agent-insights/sdk";
import { commandSummary } from "./command-summary.js";
import { safe } from "./redact.js";
import { scriptCommandSteps } from "./script-summary.js";

/**
 * 模拟插件明确声明的 JavaScript 工具输入
 * @param raw 仅供静态分析的合成脚本
 */
function script(raw: string): IAction {
	return { kind: "tool.call", nativeName: "exec", script: { language: "javascript", raw } };
}

test("脚本与直接命令共用摘要，连续固定调用保留各自的连接条件", () => {
	const call = 'text(await tools.exec_command({cmd:"git status"}))';
	const direct = commandSummary({ kind: "command.run", command: { raw: "git status" } })!;
	assert.deepEqual(scriptCommandSteps(script(call)), direct.steps);

	// 第二条调用没有 text 包装，不能把内部的成功条件套到两次调用之间
	const followed = call + ';\nawait tools.exec_command({"cmd": "pnpm build && pnpm test", tty:false})';
	assert.deepEqual(scriptCommandSteps(script(followed))?.map(step => [step.operator, step.action.kind]), [
		["", "gitStatus"], [";", "script"], ["&&", "script"],
	]);

	// 字面量命令中的未知步骤与动态尾段沿用命令摘要的不同标记
	for (const [tail, kind] of [["custom-tool", "unknown"], ["cat $FILE", "unparsed"]] as const) {
		const mixed = call.replace("git status", "git status && " + tail);
		assert.deepEqual(scriptCommandSteps(script(mixed))?.map(step => step.action.kind), ["gitStatus", kind]);
	}
});

test("长脚本先解码多行模板和正则转义再概括，保留全部搜索过滤条件的语义", () => {
	const lines = "Get-Location\ngit status --short --branch\ngit remote -v";
	const search = "rg -n -i 'README(\\.md)?|#快速开始|#开发与贡献' -g '!pnpm-lock.yaml' --hidden -g '!.git' -g '!node_modules' -g '!.local' -g '!dist' -g '!*.map'";
	for (const raw of [lines, search]) {
		// 将整个工具调用放在预览范围之外，模板中的双反斜杠应解码为正则中的单个反斜杠
		const source = "/*" + "x".repeat(240) + "*/\ntext(await tools.exec_command({cmd:`" + raw.replaceAll("\\", "\\\\") + "`,max_output_tokens:123}))";
		const steps = scriptCommandSteps(script(source));
		assert.deepEqual(steps?.map(step => step.action.kind), raw === lines ? ["pwd", "gitStatus", "gitRemote"] : ["search"]);
		assert.deepEqual(steps, commandSummary({ kind: "command.run", command: { raw } })?.steps);
		const action = steps?.[0]?.action;
		if (action?.kind === "search") {
			assert.equal(action.pattern, "README(\\.md)?|#快速开始|#开发与贡献");
			assert.equal(action.exclude, 6);
		}
	}
});

test("只有显式 exec 脚本的独立固定调用能生成标题，不从示例或动态代码猜测命令", () => {
	const call = 'await tools.exec_command({cmd:"git status"})';
	const action = script(call);
	assert.equal(scriptCommandSteps({ ...action, nativeName: "other" }), undefined);
	assert.equal(scriptCommandSteps({ ...action, script: { raw: call, language: "python" } }), undefined);
	assert.equal(scriptCommandSteps({ ...action, input: call, script: undefined }), undefined);

	// 即使能识别其中一个调用，也不能忽略会改变调用目标或执行路径的其他语句
	for (const raw of [
		"// " + call, JSON.stringify(call), "if (ready) " + call, "for (const job of jobs) " + call,
		"const tools = other; " + call, call + "; await runOther()", call + "; " + call.replace('"git status"', "load('cmd')"),
		'await tools?.exec_command({cmd:"git status"})', 'await other.exec_command({cmd:"git status"})',
		'await tools.exec_command({cmd: `git ${verb}`})', 'await tools.exec_command({cmd:"git " + "status"})',
		'await tools.exec_command({cmd:"git status", ...extra})', 'await tools.exec_command({cmd:"git status", [key]:"pwd"})',
		'await tools.exec_command({cmd:"git status", "cmd":"pwd"})', 'await tools.exec_command({cmd:"git status", workdir:where()})',
		'await tools.exec_command({cmd:"custom-tool"})', 'await tools.exec_command({cmd:"cat $FILE"})',
	]) assert.equal(scriptCommandSteps(script(raw)), undefined, raw);
});

test("缺失、过长和已遮盖的输入不生成命令用途，解码后再次检查凭据", () => {
	const call = 'await tools.exec_command({cmd:"git status"})';
	assert.equal(scriptCommandSteps(script(call.slice(0, -1))), undefined);
	assert.equal(scriptCommandSteps(script(call + " ".repeat(8192))), undefined);
	assert.equal(scriptCommandSteps(script((call + ";").repeat(9))), undefined);
	assert.equal(scriptCommandSteps(script((call.replace("git status", "pwd;pwd;pwd") + ";").repeat(3))), undefined);
	assert.equal(scriptCommandSteps(script("/* 〔内容已遮盖〕 */ " + call)), undefined);

	// 看似 JSON 的深层嵌套文本可在长度上限内触发遮盖检查的递归边界，不能中断其他活动的读取
	const nested = "[".repeat(3700) + '"password"' + "]".repeat(3700);
	assert.equal(scriptCommandSteps(script("await tools.exec_command({cmd:'" + nested + "'})")), undefined);

	// 字段名和遮盖标记在源码中被转义，原始文本的遮盖检查并不能代替解码后的检查
	for (const raw of ["rg pa\\x73sword=hidden_test src", "rg \\u3014内容已遮盖\\u3015 src"]) {
		const source = 'await tools.exec_command({cmd:"' + raw + '"})';
		assert.equal(safe(source), source);
		assert.equal(scriptCommandSteps(script(source)), undefined);
	}
});
