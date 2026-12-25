import { strict as assert } from "node:assert";
import { test } from "node:test";
import { commandSummary } from "../packages/engine/command-summary.ts";
import { commandText } from "../apps/workbench/command-text.ts";
import { setLanguagePacks, setLocale } from "../packages/i18n/index.ts";

/**
 * 模拟 Claude Bash 同一次调用中的命令和用途说明
 * @param command 尚未经列表截短的终端命令
 * @param description 跟随本次请求的 Agent 说明
 */
function bash(command: string, description?: string) {
	return { kind: "tool", title: "Bash", attributes: { track: "command", command, input: { command, description } } };
}

/**
 * 用本次生效的语言包渲染 Bash 请求摘要
 * @param command 日志中已脱敏的命令
 * @param description 请求自身附带的说明
 */
function render(command: string, description?: string) {
	return commandText(commandSummary(bash(command, description))!);
}

test("文件名模式、内容搜索和管道内的引号保留各自的含义", () => {
	assert.equal(render("rg --files -g '*Recall*' src"), "在 src 下查找文件名包含 Recall 的文件");
	assert.equal(render('rg -n "RecallConfig" src'), "在 src 中搜索 RecallConfig，显示行号");
	assert.equal(render('rg -n "a|b" src | head -n 4'), "在 src 中搜索 a|b，显示行号，最多保留 4 条");
	assert.equal(render("grep -n 'a && b' config.txt"), "在 config.txt 中搜索 a && b，显示行号");
	assert.equal(render('Select-String -Path "D:\\测试 项目\\app.ts" -Pattern "a|b"'),
		"在 D:\\测试 项目\\app.ts 中搜索 a|b");
	assert.equal(render('cat src/app.ts | rg -n "a|b"'), "读取文件 app.ts，在输出中搜索 a|b，显示行号");
	assert.equal(render('rg -r replacement "pattern" src', "替换输出中的匹配文本"), "替换输出中的匹配文本");
	assert.equal(render("find src -type f -name '*.ts'"), "在 src 下按名称查找 *.ts");
	assert.equal(render("find src -type f -name '*.ts' -delete"), "执行命令");
});

test("PowerShell 按请求范围说明读取上限，脚本外壳和空格路径不改变起始行", () => {
	// Codex 的调用输入保留在 cmd，执行项另行记录启动程序和命令
	const cmd = 'Get-Content -LiteralPath "D:\\测试 项目\\Quest.ts" | Select-Object -Skip 99 -First 40';
	const call = { kind: "tool", title: "exec_command", attributes: { input: { cmd } } };
	const run = { kind: "command", title: "pwsh", attributes: { command: "pwsh -NoProfile -Command '" + cmd + "'", truncated: true } };
	for (const row of [call, run]) {
		const result = commandSummary(row)!;
		assert.equal(commandText(result), "从 Quest.ts 第 100 行起，最多读取 40 行");
		setLocale("en");
		assert.equal(commandText(result), "Read Quest.ts from line 100, up to 40 lines");
		setLocale("zh-CN");
		assert.equal(result.incomplete, undefined);
		assert.match(result.preview, /D:\\测试 项目\\Quest\.ts/);
	}
	assert.equal(render("C:\\Program Files\\PowerShell\\7\\pwsh.exe -Command Get-Content -Encoding UTF8 .\\app.ts"), "读取文件 app.ts");
	assert.equal(render("cat src/app.ts | head -n 10"), "从 app.ts 第 1 行起，最多读取 10 行");
	assert.equal(render("head -n 10 src/app.ts"), "读取 app.ts 前 10 行");
	assert.equal(render("sed -n '30,50p' src/app.ts"), "读取 app.ts 第 30–50 行");
});

test("常用 Git 查询、构建与测试保留执行条件和先后顺序", () => {
	assert.equal(render("git diff --stat"), "查看未暂存改动的文件统计");
	assert.equal(render("git diff --staged --stat -- src"), "查看已暂存改动的文件统计 · src");
	assert.equal(render("git diff --stat src/core"), "查看改动的文件统计 · src/core");
	assert.equal(render("git diff --stat HEAD"), "查看改动的文件统计 · HEAD");
	assert.equal(render("git diff --stat -- src/core"), "查看未暂存改动的文件统计 · src/core");
	assert.equal(render("ls -lah /path"), "列出 /path 下的文件（含隐藏项），显示详细信息");
	assert.equal(render("pnpm test", "忽略本条说明"), "运行项目的 test 脚本");
	assert.equal(render("pnpm test labels"), "运行项目的 test 脚本 · labels");
	assert.equal(render("npm run test -- labels"), "运行项目的 test 脚本 · labels");
	assert.equal(render("pnpm build && pnpm test"), "运行项目的 build 脚本，成功后再运行项目的 test 脚本");
	assert.equal(render("bash -lc 'pnpm build; pnpm test'"), "运行项目的 build 脚本，接着运行项目的 test 脚本");
	assert.equal(render("npm test || npm run lint"), "运行项目的 test 脚本，失败后再运行项目的 lint 脚本");
});

test("切换第三方语言包仅改变展示词序，原始命令和语义保持不变", t => {
	t.after(() => {
		setLanguagePacks([]);
		setLocale("zh-CN");
	});

	// 同一份列表摘要分别在日语、英语及中文界面中渲染，连词和嵌套参数都由语言包控制
	const command = commandSummary(bash("git diff --stat && pnpm test"))!;
	const serialized = JSON.stringify(command);
	setLanguagePacks([{
		locale: "ja", name: "日本語", messages: {
			"web.command.gitDiffStat": "{scope}のファイル統計を表示",
			"web.command.unstaged": "未ステージの変更",
			"web.command.script": "スクリプト {task} を実行",
			"web.command.onSuccess": "{before}、成功したら{after}",
			"web.command.readLimit": "{file} の {start} 行目から最大 {count} 行を読む",
			"web.command.path": "{path}",
			"web.command.search": "{scope} で {pattern} を検索",
			"web.command.pipe": "{before} → {after}",
			"web.command.first": "先頭 {count} 件を表示",
			"web.command.partial": "コマンドを実行（一部未解析）",
			"web.command.run": "コマンドを実行",
		},
	}]);
	setLocale("ja-JP");
	assert.equal(commandText(command), "未ステージの変更のファイル統計を表示、成功したらスクリプト test を実行");
	assert.equal(render("cat a.ts | head -n 5"), "a.ts の 1 行目から最大 5 行を読む");
	assert.equal(render("rg '{after}' src | head -n 3"), "src で {after} を検索 → 先頭 3 件を表示");
	assert.equal(render("git status && other"), "コマンドを実行（一部未解析）");
	assert.equal(render("other"), "コマンドを実行");
	assert.equal(render("other", "原文说明"), "原文说明");

	// 未提供的键回退到英语，切换语言无需重算已有摘要
	assert.equal(render("git status"), "Check working tree and staging area status");
	setLocale("en");
	assert.equal(commandText(command), "View file statistics for unstaged changes then on success, Run the project's test script");
	assert.equal(render("npm run test -- labels"), "Run the project's test script · labels");
	setLocale("zh-CN");
	assert.equal(commandText(command), "查看未暂存改动的文件统计，成功后再运行项目的 test 脚本");
	assert.equal(JSON.stringify(command), serialized);
});
