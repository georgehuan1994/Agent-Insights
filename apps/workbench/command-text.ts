import type { ICommandStep, ICommandSummary } from "../../packages/engine/command-summary.ts";
import { tr, type TArguments } from "../../packages/i18n/index.ts";

// 语言包使用 web.command. 加下列键名，保留每条模板中的命名参数即可调整词序
const templates = {
	run: ["执行命令", "Run command"],
	partial: ["执行命令（未完整解析）", "Run command (partially parsed)"],
	unknownSteps: ["执行 {count} 条未识别命令", "Run unrecognized commands ({count})"],
	remainingSteps: ["{before}，另有 {count} 条未识别命令", "{before}, plus unrecognized commands ({count})"],
	unparsed: ["{before}，其余步骤未完整解析", "{before}, remaining steps not fully parsed"],
	scriptCall: ["执行脚本 · {action}", "Run script · {action}"],
	powershell: ["执行 PowerShell 脚本 {file}", "Run PowerShell script {file}"],
	script: ["运行项目的 {task} 脚本", "Run the project's {task} script"],
	test: ["运行测试", "Run tests"],
	build: ["构建项目", "Build the project"],
	gitStatus: ["查看工作区和暂存区状态", "Check working tree and staging area status"],
	gitRemote: ["查看远程仓库地址", "View remote repository URLs"],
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
	paths: ["{before}、{after}", "{before}, {after}"],
	current: ["当前目录", "the current directory"],
	output: ["输出", "the output"],
	files: ["在{scope}下查找文件", "Find files under {scope}"],
	contains: ["在{scope}下查找文件名包含 {pattern} 的文件", "Find files with {pattern} in their names under {scope}"],
	find: ["在{scope}下按名称查找 {pattern}", "Find {pattern} by name under {scope}"],
	search: ["在{scope}中搜索 {pattern}", "Search {scope} for {pattern}"],
	searchText: ["搜索文本", "Search text"],
	findFiles: ["查找文件", "Find files"],
	readFiles: ["读取文件", "Read files"],
	listFiles: ["列出文件", "List files"],
	includeGlobs: ["{action}，包含 {count} 项", "{action}, inclusion patterns: {count}"],
	excludeGlobs: ["{action}，排除 {count} 项", "{action}, exclusion patterns: {count}"],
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
	return brief(tr("web.command." + key, zh, en, args), 200);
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
 * 缩短标题中的长目标和搜索词，为后续过滤条件与未知步骤数保留空间
 * @param text 原始参数或已本地化的动作
 * @param limit 标题片段的 UTF-16 码元上限
 */
function brief(text: string, limit: number) {
	return text.length > limit ? text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…" : text;
}

/**
 * 按当前语言组合多个搜索范围及过滤条件，文件名匹配和正文搜索共用同一规则
 * @param step 已识别的搜索动作
 */
function searchText(step: Extract<ICommandStep["action"], {
	/** 可带多个搜索路径的文件或正文查询 */
	kind: "files" | "search" | "find" | "contains";
}>) {
	const paths = step.paths?.reduce((before, after) => phrase("paths", { before, after }));
	const path = paths || step.path;
	const scope = step.kind === "search" && step.pipe ? phrase("output") : location(path && brief(path, 56));
	let action: string;
	if (step.kind === "files") {
		action = withTarget(phrase("files", { scope }), step.pattern);
	} else {
		// 较长的搜索式优先在首个分组或分支前截短，给行号和排除条件留出可见空间
		let pattern = step.pattern;
		if (pattern.length > 40) {
			const end = pattern.search(/[|(]/);
			pattern = brief(pattern, end >= 4 && end < 24 ? end + 1 : 24);
		}
		action = phrase(step.kind, { scope, pattern });
		if (step.kind === "search") {
			action = withTarget(action, step.glob);
			if (step.lines) action = phrase("lineNumbers", { action });
		}
	}
	if (step.include) action = phrase("includeGlobs", { action, count: step.include });
	if (step.exclude) action = phrase("excludeGlobs", { action, count: step.exclude });
	return action;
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
		case "files": case "contains": case "find": case "search":
			return searchText(step);
		case "unknown": case "unparsed":
			return phrase("partial");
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
 * 按当前语言呈现动作和执行条件，仅合并连续顺序执行的未知步骤
 * @param steps 命令或脚本的摘要步骤
 */
function stepsText(steps: ICommandStep[]): string {
	let before = "";
	for (let i = 0; i < steps.length; i++) {
		const { operator, action } = steps[i]!;
		if (action.kind === "unparsed") {
			before = phrase("unparsed", { before: brief(before, 150) });
			continue;
		}

		// 保留未知步骤在条件链和管道中的位置，防止把前后已知操作直接拼接
		let after: string;
		if (action.kind === "unknown") {
			const start = i;
			while ((!operator || operator === ";") && steps[i + 1]?.operator === ";" && steps[i + 1]?.action.kind === "unknown") i++;
			const count = i - start + 1;
			before = brief(before, 150);
			if (operator === ";" && i === steps.length - 1) return phrase("remainingSteps", { before, count });
			after = phrase("unknownSteps", { count });
		} else after = actionText(action);
		if (!operator) before = after;
		else {
			const relation = operator === "&&" ? "onSuccess" : operator === "||" ? "onFailure" : operator === "|" ? "pipe" : "next";
			before = phrase(relation, { before, after });
		}
	}
	return before;
}

/**
 * 呈现命令的可确认动作，缺少动作时保留同次调用的脱敏说明
 * @param command 列表索引中的命令摘要
 */
export function commandText(command: ICommandSummary): string {
	return command.steps.length ? stepsText(command.steps) : command.description ?? "";
}

/**
 * 为已识别的脚本附加用途，并保留其独立于实际命令的脚本标识
 * @param steps 通过静态检查的脚本命令步骤
 */
export function scriptText(steps: ICommandStep[]) {
	return phrase("scriptCall", { action: stepsText(steps) });
}
