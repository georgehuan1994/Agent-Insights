import { strict as assert } from "node:assert";
import { test } from "node:test";
import { commandSummary } from "../packages/engine/command-summary.ts";
import { commandText, scriptText } from "../apps/workbench/command-text.ts";
import { activityHeading } from "../apps/workbench/conversation.ts";
import { setLanguagePacks, setLocale } from "../packages/i18n/index.ts";

/**
 * 模拟 Claude Bash 同一次调用中的命令和用途说明
 * @param command 尚未经列表截短的终端命令
 * @param description 跟随本次请求的 Agent 说明
 */
function bash(command: string, description?: string) {
	return { kind: "command.run" as const, command: { raw: command },
		purposes: description ? [{ role: "description" as const, source: "agent" as const, text: description }] : [] };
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
	const call = bash(cmd);
	const run = bash("pwsh -NoProfile -Command '" + cmd + "'");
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

test("多目录与多条文件过滤规则保留搜索意图，正则里的竖线不分隔管道", () => {
	// 模拟同一次搜索中穿插在过滤条件之间的普通开关
	const search = "rg -n -i 'README(\\.md)?|#快速开始|#开发与贡献' -g '!pnpm-lock.yaml' --hidden"
		+ " -g '!.git' -g '!node_modules' -g '!.local' -g '!dist' -g '!*.map'";
	assert.equal(render(search), "在当前目录中搜索 README(\\.md)?|#快速开始|#开发与贡献，显示行号，排除 6 项");
	assert.equal(render(search.replace("#快速开始", "#快速开始|#复盘一次任务|#数据来源|#个人部署与维护")), "在当前目录中搜索 README…，显示行号，排除 6 项");
	assert.equal(render("rg -n foo apps packages"), "在 apps、packages 中搜索 foo，显示行号");
	assert.equal(render("rg --files -g '*.ts' --glob '!dist'"), "在当前目录下查找文件，包含 1 项，排除 1 项");
	assert.equal(render("rg -C 2 foo src"), "在 src 中搜索 foo");
	assert.equal(render("rg --files --type ts"), "查找文件");
	assert.equal(render("rg --files --glob='*.ts' -g '!vendor' -g '!dist' src"), "在 src 下查找文件，包含 1 项，排除 2 项");
});

test("粗略概括与 Agent 说明分别展示，未知参数值不出现在标题", () => {
	for (const [raw, title] of [["git log --date=short", "查看提交历史"], ["Get-Content -Unknown missing", "读取文件"],
		["rg --unknown missing xxx", "搜索文本"], ["Get-ChildItem -Unknown missing", "列出文件"]] as const) {
		const command = commandSummary(bash(raw, "核对项目"))!;
		assert.equal(activityHeading({ id: "cmd", anchor: "cmd", sequence: 0, type: "event", kind: "command",
			title: "cmd", activity: { command } }), title + " · 代理说明 · 核对项目");
	}
	for (const raw of ['pwsh -lc "git remote -v"', 'bash -Command "git remote -v"']) {
		assert.doesNotMatch(render(raw), /远程仓库/);
	}
});

test("Git 查询恢复主要用途，远程仓库修改不能被概括成查看地址", () => {
	const script = ["Get-Location", "git status --short --branch", "git remote -v"];
	const expected = "查看当前目录，接着查看工作区和暂存区状态，接着查看远程仓库地址";
	for (const separator of ["\n", "\r\n"]) {
		const cmd = script.join(separator);
		const argv = ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-NoProfile", "-Command", cmd];
		assert.equal(render(cmd), expected);
		assert.equal(render(argv.join(" ")), expected);
		assert.equal(commandText(commandSummary({ kind: "command.run", command: { raw: argv.join(" "), argv } })!), expected);
	}
	assert.equal(render("git log -5 --oneline HEAD"), "最多查看 5 条提交记录 · HEAD");
	assert.equal(render("git show --format=short HEAD"), "查看 Git 对象 · HEAD");
	assert.equal(render("git log --date=short"), "查看提交历史");
	assert.equal(render("git status --porcelain=v1"), "查看工作区和暂存区状态");
	for (const command of ["git remote remove demo", "git remote set-url demo example", "git remote -v add demo example", "git log --help"]) {
		assert.equal(render(command), "执行命令");
	}
});

test("未知命令保留顺序和条件，无法可靠分隔的尾段不猜数量", () => {
	assert.equal(render("git status; other"), "查看工作区和暂存区状态，另有 1 条未识别命令");
	assert.equal(render("git status && other"), "查看工作区和暂存区状态，成功后再执行 1 条未识别命令");
	assert.equal(render("git status; foo; bar; pnpm test"), "查看工作区和暂存区状态，接着执行 2 条未识别命令，接着运行项目的 test 脚本");
	assert.equal(render("other || git status"), "执行 1 条未识别命令，失败后再查看工作区和暂存区状态");
	assert.equal(render("cat a.ts | head -n 2; other"), "从 a.ts 第 1 行起，最多读取 2 行，另有 1 条未识别命令");
	assert.equal(render('git status; rg "unclosed; other'), "查看工作区和暂存区状态，其余步骤未完整解析");
	assert.equal(render("git status; cat $FILE; other"), "查看工作区和暂存区状态，其余步骤未完整解析");
	assert.equal(render("git log --date=short; other"), "查看提交历史，另有 1 条未识别命令");
});

test("切换第三方语言包仅改变展示词序，原始命令和语义保持不变", t => {
	t.after(() => {
		setLanguagePacks([]);
		setLocale("zh-CN");
	});

	// 日语补译只替换指定的连词和嵌套动作，未提供的键沿用内置日语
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
			"web.command.unknownSteps": "未認識のコマンドを {count} 件実行",
			"web.command.scriptCall": "スクリプトを実行 · {action}",
			"web.command.gitRemote": "リモートの URL を表示",
			"web.command.run": "コマンドを実行",
		},
	}, {
		locale: "fr", name: "Français", messages: {
			"web.command.onSuccess": "{before} puis, en cas de succès, {after}",
			"web.command.unknownSteps": "exécuter {count} commande non reconnue",
		},
	}]);
	setLocale("ja-JP");
	assert.equal(commandText(command), "未ステージの変更のファイル統計を表示、成功したらスクリプト test を実行");
	assert.equal(render("cat a.ts | head -n 5"), "a.ts の 1 行目から最大 5 行を読む");
	assert.equal(render("rg '{after}' src | head -n 3"), "src で {after} を検索 → 先頭 3 件を表示");
	assert.equal(render("git status && other"), "作業ツリーとステージングエリアの状態を確認、成功したら未認識のコマンドを 1 件実行");
	assert.equal(render("git status; cat $FILE"), "作業ツリーとステージングエリアの状態を確認、残りの手順は一部未解析");
	assert.equal(render("other"), "コマンドを実行");
	assert.equal(render("other", "原文说明"), "原文说明");
	const remote = commandSummary(bash("git remote -v"))!;
	assert.equal(scriptText(remote.steps), "スクリプトを実行 · リモートの URL を表示");

	// 未内置的法语只提供连接词和未知动作，单个命令和未解析的组合模板仍须回退到英语
	setLocale("fr-CA");
	assert.equal(render("git status && other"), "Check working tree and staging area status puis, en cas de succès, exécuter 1 commande non reconnue");
	assert.equal(render("git status; cat $FILE"), "Check working tree and staging area status, remaining steps not fully parsed");
	assert.equal(render("git status"), "Check working tree and staging area status");

	// 在已有摘要上切换语言，无需再次解析命令
	setLocale("en");
	assert.equal(scriptText(remote.steps), "Run script · View remote repository URLs");
	assert.equal(commandText(command), "View file statistics for unstaged changes then on success, Run the project's test script");
	assert.equal(render("npm run test -- labels"), "Run the project's test script · labels");
	setLocale("zh-CN");
	assert.equal(scriptText(remote.steps), "执行脚本 · 查看远程仓库地址");
	assert.equal(commandText(command), "查看未暂存改动的文件统计，成功后再运行项目的 test 脚本");
	assert.equal(JSON.stringify(command), serialized);
});
