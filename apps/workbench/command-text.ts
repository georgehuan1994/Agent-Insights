import type { ICommandStep, ICommandSummary } from "../../packages/engine/command-summary.ts";
import { tr, type TArguments } from "../../packages/i18n/index.ts";

// 语言包使用 web.command. 加下列键名，保留每条模板中的命名参数即可调整词序
const templates = {
	run: ["执行命令", "Run command"],
	partial: ["执行命令（未完整解析）", "Run command (partially parsed)"],
	powershell: ["执行 PowerShell 脚本 {file}", "Run PowerShell script {file}"],
	script: ["运行项目的 {task} 脚本", "Run the project's {task} script"],
	test: ["运行测试", "Run tests"],
	build: ["构建项目", "Build the project"],
	gitStatus: ["查看工作区和暂存区状态", "Check working tree and staging area status"],
	gitLog: ["查看提交历史", "View commit history"],
	gitLimit: ["最多查看 {count} 条提交记录", "View up to {count} commits"],
	gitShow: ["查看 Git 对象", "Show Git object"],
	gitDiff: ["查看{scope}", "View {scope}"],
	gitDiffCheck: ["检查{scope}中的空白错误", "Check {scope} for whitespace errors"],
	gitDiffStat: ["查看{scope}的文件统计", "View file statistics for {scope}"],
	gitDiffNames: ["查看{scope}的文件名", "List files with {scope}"],
	staged: ["已暂存改动", "staged changes"],
	unstaged: ["未暂存改动", "unstaged changes"],
	changes: ["改动", "changes"],
	path: [" {path} ", "{path}"],
	current: ["当前目录", "the current directory"],
	output: ["输出", "the output"],
	files: ["在{scope}下查找文件", "Find files under {scope}"],
	contains: ["在{scope}下查找文件名包含 {pattern} 的文件", "Find files with {pattern} in their names under {scope}"],
	find: ["在{scope}下按名称查找 {pattern}", "Find {pattern} by name under {scope}"],
	search: ["在{scope}中搜索 {pattern}", "Search {scope} for {pattern}"],
	lineNumbers: ["{action}，显示行号", "{action}, showing line numbers"],
	read: ["读取文件 {file}", "Read {file}"],
	write: ["写入文件 {file}", "Write to {file}"],
	readRange: ["读取 {file} 第 {start}–{end} 行", "Read lines {start}–{end} of {file}"],
	readFrom: ["从 {file} 第 {start} 行起读取", "Read {file} from line {start}"],
	readLimit: ["从 {file} 第 {start} 行起，最多读取 {count} 行", "Read {file} from line {start}, up to {count} lines"],
	head: ["读取 {file} 前 {count} 行", "Read the first {count} lines of {file}"],
	tail: ["读取 {file} 末尾 {count} 行", "Read the last {count} lines of {file}"],
	last: ["保留最后 {count} 行", "Keep the last {count} lines"],
	skip: ["跳过 {count} 条", "Skip {count} entries"],
	first: ["最多保留 {count} 条", "Keep up to {count} entries"],
	select: ["跳过 {skip} 条，最多保留 {count} 条", "Skip {skip} entries, keep up to {count} entries"],
	list: ["列出{scope}下的文件", "List files in {scope}"],
	recursive: ["递归列出{scope}下的文件", "List files recursively in {scope}"],
	hidden: ["{action}（含隐藏项）", "{action}, including hidden entries"],
	details: ["{action}，显示详细信息", "{action}, with details"],
	cd: ["切换到 {target}", "Change directory to {target}"],
	pwd: ["查看当前目录", "Show the current directory"],
	mkdir: ["创建目录 {target}", "Create directory {target}"],
	copy: ["复制文件 {target}", "Copy files {target}"],
	move: ["移动文件 {target}", "Move files {target}"],
	remove: ["删除 {target}", "Remove {target}"],
	withTarget: ["{action} · {target}", "{action} · {target}"],
	onSuccess: ["{before}，成功后再{after}", "{before} then on success, {after}"],
	onFailure: ["{before}，失败后再{after}", "{before} then on failure, {after}"],
	pipe: ["{before}，{after}", "{before}, {after}"],
	next: ["{before}，接着{after}", "{before} then {after}"],
} as const;

/**
 * 翻译一条操作或组合关系，每次插值都限制长度，避免重复引用放大后续步骤
 * @param key 命令模板短名，如 `gitDiffStat`
 * @param args 参数来自已遮盖的命令或先前步骤的译文，插入值不作为模板再次解析
 */
function phrase(key: keyof typeof templates, args?: TArguments): string {
	const [zh, en] = templates[key];
	const text = tr("web.command." + key, zh, en, args);
	return text.length > 200 ? text.slice(0, 199).replace(/[\ud800-\udbff]$/, "") + "…" : text;
}

/**
 * 按语言习惯在路径周围留空，省略路径时展示当前目录
 * @param path 命令明确指定的路径
 */
function location(path?: string) {
	return path ? phrase("path", { path }) : phrase("current");
}

/**
 * 组合动作和可选的筛选条件、目标或脚本参数
 * @param action 已翻译的动作说明
 * @param target 原文中的目标或限定参数
 */
function withTarget(action: string, target?: string) {
	return target ? phrase("withTarget", { action, target }) : action;
}

/**
 * 依据动作语义选择模板，所有展示用词和连接关系都可由语言包控制
 * @param step 命令解析器产出的单步操作
 */
function actionText(step: ICommandStep["action"]): string {
	switch (step.kind) {
		case "gitStatus": case "gitLog": case "gitShow":
			return withTarget(step.limit !== undefined ? phrase("gitLimit", { count: step.limit }) : phrase(step.kind), step.target);
		case "gitDiff": case "gitDiffCheck": case "gitDiffStat": case "gitDiffNames":
			return withTarget(phrase(step.kind, { scope: phrase(step.scope) }), step.target);
		case "script":
			return withTarget(phrase("script", { task: step.task }), step.target);
		case "files":
			return withTarget(phrase("files", { scope: location(step.path) }), step.pattern);
		case "contains": case "find":
			return phrase(step.kind, { scope: location(step.path), pattern: step.pattern });
		case "search": {
			const scope = step.pipe ? phrase("output") : location(step.path);
			const action = withTarget(phrase("search", { scope, pattern: step.pattern }), step.glob);
			return step.lines ? phrase("lineNumbers", { action }) : action;
		}
		case "list": {
			let action = withTarget(phrase(step.recursive ? "recursive" : "list", { scope: location(step.path) }), step.glob);
			if (step.hidden) action = phrase("hidden", { action });
			return step.detail ? phrase("details", { action }) : action;
		}
		case "readFrom": {
			const { file, start, count } = step;
			return count === undefined ? phrase("readFrom", { file, start }) : phrase("readLimit", { file, start, count });
		}
		case "select": {
			const { count, skip } = step;
			if (count === undefined) return phrase("skip", { count: skip });
			return skip ? phrase("select", { skip, count }) : phrase("first", { count });
		}
		default:
			return phrase(step.kind, step);
	}
}

/**
 * 按当前语言呈现整条命令的操作与执行条件，Agent 自述始终使用脱敏原文
 * @param command 列表索引中的命令摘要，无需重新读取详情
 */
export function commandText(command: ICommandSummary): string {
	if (command.description) return command.description;
	let before = "";
	for (const { operator, action } of command.steps) {
		const after = actionText(action);
		if (!operator) before = after;
		else {
			const relation = operator === "&&" ? "onSuccess" : operator === "||" ? "onFailure" : operator === "|" ? "pipe" : "next";
			before = phrase(relation, { before, after });
		}
	}
	return before;
}
