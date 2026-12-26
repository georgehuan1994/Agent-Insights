import type { ICommandStep, ICommandSummary } from "../../packages/engine/command-summary.ts";
import type { TArguments } from "../../packages/i18n/index.ts";
import { tr, type TWebKey } from "./catalog.ts";

/**
 * 翻译一条操作或组合关系，每次插值都限制长度，避免重复引用放大后续步骤
 * @param key 命令模板短名，如 `gitDiffStat`
 * @param args 参数来自已遮盖的命令或先前步骤的译文，插入值不作为模板再次解析
 */
function phrase(key: TWebKey<"web.command.">, args?: TArguments): string {
	return brief(tr(`web.command.${key}`, args), 200);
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
