import { isDeepStrictEqual } from "node:util";
import type { ILocalizedMessage } from "@agent-insights/sdk";
import { resource } from "./edits.js";
import { list, record, type TRecordData } from "./replay.js";
import { readRange, visible } from "./sdk-display.js";
import { type translations, localized, phrase } from "./translations.js";

/**
 * 统一模型与工作台对同一工具的命名，如 `read_file` 和 `copilot_readFile`
 * @param value 模型工具名或工作台工具标识
 */
export function toolName(value: unknown): string {
	if (typeof value !== "string") return "";
	if (value === "grep_search") return "findtextinfiles";
	if (value === "file_search") return "findfiles";
	if (value === "list_dir") return "listdirectory";
	return value.replace(/^copilot_/, "").replaceAll("_", "").toLowerCase();
}

/** 按两侧已核实的工具别名提供统一的动作名称 */
const names = new Map<string, keyof typeof translations>([
	["readfile", "readFile"], ["findtextinfiles", "searchText"], ["findfiles", "findFiles"],
	["listdirectory", "listDirectory"], ["applypatch", "applyPatch"], ["fetchwebpage", "readWebPage"],
	["createfile", "createFile"], ["replacestringinfile", "replaceFileContents"], ["multireplacestringinfile", "batchReplaceFileContents"],
	["runinterminal", "runTerminalCommand"], ["runsubagent", "delegateToSubagent"],
	["runtask", "runTask"], ["geterrors", "checkErrors"], ["managetodolist", "manageToDos"],
	["viewimage", "viewImage"], ["memory", "manageMemory"],
	["vscodeaskquestions", "askUser"], ["taskcomplete", "reportTaskCompletion"], ["runtests", "runTests"],
	["killterminal", "terminateTerminal"], ["getterminaloutput", "getTerminalOutput"], ["sendtoterminal", "sendTerminalInput"],
	["terminallastcommand", "viewLastTerminalCommand"], ["getvscodeapi", "queryVsCodeApi"],
	["vscodefetchwebpageinternal", "readWebPage"], ["sessionstoresql", "querySessionStorage"],
	["activatebranchmanagementtools", "enableBranchManagementTools"], ["activatebasicgitoperations", "enableBasicGitOperations"],
]);

/** 可供卡片与模型提议独立提取并相互核对的参数 */
export const parameterFields = ["path", "startLine", "endLine", "query", "includePattern", "isRegexp"] as const;

/** 一侧已遮盖时无法核对参数，不能归入已证实的参数冲突 */
export const protectedReason = "toolArgumentsRedactedProposalAndCard";

/**
 * 说明卡片保存的确认方式，旧版布尔值不提供授权原因
 * @param value 工作台的 isConfirmed 字段，如 `{ type: 4 }`
 */
export function confirmationLabel(value: unknown) {
	if (typeof value === "boolean") return localized("confirmationLabel", value ? "confirmed" : "rejected");
	const type = record(value).type;
	if (!Number.isInteger(type)) return;
	const key = (["rejected", "noConfirmationNeeded", "approvedBySettings", "singleToolAuthorization", "userAction", "skipped"] as const)[type];
	if (key) return localized("confirmationLabel", key);
}

/**
 * 提取工具参数中可核实的对象和范围，保留缺失值与显式的 false
 * @param input 模型参数或卡片中保存的工具输入
 * @param data 卡片专用数据，不从展示文案猜测模型参数
 */
export function parameters(input: unknown, data: TRecordData = {}) {
	const args = record(input);
	const path = args.filePath ?? args.path ?? data.filePath ?? data.path;
	const start = args.startLine ?? data.startLine;
	const end = args.endLine ?? data.endLine;
	const query = args.query ?? data.query;
	const pattern = args.includePattern ?? data.includePattern;
	const regex = args.isRegexp ?? data.isRegexp;
	return {
		path: typeof path === "string" ? resource(path) : undefined,
		startLine: Number.isSafeInteger(start) && start > 0 ? start : undefined,
		endLine: Number.isSafeInteger(end) && end > 0 ? end : undefined,
		query: visible(query),
		includePattern: visible(pattern),
		isRegexp: typeof regex === "boolean" ? regex : undefined,
	};
}

/**
 * 判断经过保护的输入是否仍含遮盖占位，两个相同占位不能证明原值一致
 * @param value 卡片或提议的参数，可能包含嵌套的自定义工具字段
 */
function masked(value: unknown): boolean {
	if (typeof value === "string") return value.includes("〔内容已遮盖〕");
	return !!value && typeof value === "object" && Object.values(value).some(masked);
}

/**
 * 仅提取补丁协议中的原生文件头，其他修改行中的敏感值不影响目标文件识别
 * @param patch 工具输入中的完整补丁
 */
export function patchTargets(patch: unknown) {
	if (typeof patch !== "string" || !/^\*\*\* Begin Patch\r?\n/.test(patch)) return [];
	const headers = patch.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): ([^\r\n]+)\r?$/gm);
	const values = Array.from(headers, match => resource(match[1])).filter((item): item is string => !!item && !masked(item));
	return [...new Set(values)];
}

/**
 * 检查同名候选的可比参数，区分无法核验和明确冲突
 * @param card 工作台工具卡片属性
 * @param proposal 模型工具提议的属性
 * @returns 不可配对的原因，双方已知参数一致时返回 undefined
 */
export function mismatch(card: TRecordData, proposal: TRecordData): keyof typeof translations | undefined {
	const conflict = "proposalAndCardArgumentsConflict";
	const args = record(proposal.input);
	if (masked(card.input) || masked(proposal.input)) return protectedReason;

	// 终端的 resultDetails.input 可能是编辑后的展示命令，已有原始命令时只与原始命令逐字核对
	const input = card.command ?? card.input;
	if (typeof input === "string") {
		const expected = card.command === undefined ? args.prompt ?? args.command : args.command;
		if (expected !== undefined && input !== expected) return conflict;
		if (typeof proposal.input === "string" && input !== proposal.input) return conflict;
	}

	// 专用字段可能直接来自卡片而未进入 input，仍需单独核对其可见值
	for (const key of ["command", "agentName", "isBackground", "subAgentInvocationId", ...parameterFields]) {
		const expected = proposal[key] ?? args[key];
		if (masked(card[key]) || masked(expected)) return protectedReason;
		if (card[key] !== undefined && expected !== undefined && card[key] !== expected) return conflict;
	}

	// 自定义工具也可能共享路径以外的参数，相同字段的结构化值不一致时拒绝关联
	for (const [key, value] of Object.entries(record(card.input))) {
		if (key === "command" && card.command !== undefined) continue;
		if (Object.hasOwn(args, key) && !isDeepStrictEqual(value, args[key])) return conflict;
	}
}

/**
 * 取已保护的文件或工作区名称，省略文件 URI、父目录和地址查询串
 * @param path 已核对原文和解码结果的资源路径
 */
function basename(path: string): string | undefined {
	return path.split(/[?#]/, 1)[0]?.split(/[\\/]/).filter(Boolean).at(-1);
}

/**
 * 按完整目标去重，仅列出前两个文件名和已核实的文件数
 * @param values 检查错误的文件路径或补丁头中的目标文件
 * @param messages 需要另行展示的文件数量提示
 */
function files(values: unknown[], messages: ILocalizedMessage[]): string | undefined {
	const targets = new Set<string>();
	for (const item of values) {
		const path = typeof item === "string" ? resource(item) : undefined;
		if (path && !masked(path)) targets.add(path);
	}
	const labels = [...targets].slice(0, 2).map(basename).filter(Boolean);
	if (targets.size > 2) messages.push(phrase("fileCount", { count: targets.size }));
	if (labels.length) return labels.join("、");
}

/**
 * 根据工具参数提取动作对象，补丁正文和待办事项的详细内容仅保留在受保护的输入字段
 * @param tool 已合并工作台和模型别名的工具名称
 * @param args 本次调用的受保护参数
 * @param messages 只收集可翻译的动作和计数，文件名与用户输入保留原文
 * @param path 已验证的单个目标路径
 */
function target(tool: string, args: TRecordData, messages: ILocalizedMessage[], path?: string): string | undefined {
	switch (tool) {
		case "runtask": {
			// 任务标识包含任务类型，保留完整标识，避免同名任务在不同工作区难以区分
			const id = visible(args.id);
			const workspace = resource(args.workspaceFolder);
			if (id) return [id, workspace && basename(workspace)].filter(Boolean).join(" · ");
			break;
		}
		case "geterrors":
			return files(list(args.filePaths), messages);
		case "applypatch":
			return files(patchTargets(args.input ?? args.patch), messages);
		case "managetodolist": {
			if (!Array.isArray(args.todoList)) break;
			const states = args.todoList.map((item: unknown) => record(item).status);
			messages.push(phrase("todoCount", { count: states.length }));
			for (const [key, label] of [["completed", "todoCompleted"], ["in-progress", "todoInProgress"], ["not-started", "todoNotStarted"]] as const) {
				const total = states.filter((state: unknown) => state === key).length;
				if (total) messages.push(phrase(label, { count: total }));
			}
			return;
		}
		case "memory": {
			const command = visible(args.command);
			if (command === "view" || command === "insert") {
				messages.push(phrase(command));
				return path;
			}
			return [command, path].filter(Boolean).join(" · ");
		}
	}
}

/**
 * 简化工具卡片的 Markdown 文件链接和重复动作，保留无法识别的本地化说明
 * @param title 工作台原始调用提示，如 `Reading [](file:///d%3A/src/price.ts)`
 * @param tool 工作台工具标识，如 `copilot_readFile`
 */
function hint(title: string, tool?: string): string {
	const name = toolName(tool);
	const text = title.replace(/\[([^\]]*)\]\((file:\/\/[^)]+)\)/gi, (_, label: string, uri: string) => {
		const path = resource(uri);
		if (!path) return "〔内容已遮盖〕";
		return label || (name === "runtask" || name === "geterrors" ? basename(path) : path) || "";
	}).replace(/\x60([^\x60]+)\x60/g, "$1");
	switch (name) {
		case "readfile": return text.replace(/^(?:Reading|Read|正在读取|读取)\s+/i, "");
		case "findtextinfiles": return text.replace(/^Searching for (?:regex|text)\s+/i, "");
		default: return text;
	}
}

/**
 * 按工具语义生成列表标题和对象说明，原名、输入与结果保留在各自的详情字段
 * @param attrs 卡片或提议的活动属性
 * @param proposal 是否为模型提议，提议本身不能证明执行
 * @param fallback 卡片提供的展示文字，缺少结构化参数时使用
 * @returns 由工作台按当前语言渲染的短语
 */
export function describeTool(attrs: TRecordData, proposal: boolean, fallback?: string): ILocalizedMessage[] | undefined {
	const original = typeof attrs.toolId === "string" ? attrs.toolId : undefined;
	const tool = toolName(original);
	const name = names.get(tool);
	attrs.sourceType = original ?? (proposal ? "toolCalls" : "toolInvocationSerialized");
	Object.assign(attrs, localized("displayName", attrs.track === "command" ? "runTerminalCommand" : attrs.track === "agent" ? "delegateToSubagent" : name ?? "invokeTool"));

	// 只有明确给出的行号才进入读取范围，行号从 1 开始并包含末行
	const { startLine, endLine, path, query, includePattern, isRegexp } = attrs;
	const messages: ILocalizedMessage[] = [];
	const lines = readRange(startLine, endLine);
	if (lines) messages.push(lines);
	if (query && isRegexp === true) messages.push(phrase("regularExpression"));
	const args = record(attrs.input);
	const command = attrs.command ?? (typeof args.command === "string" ? args.command : undefined);
	const task = attrs.description ?? (typeof args.description === "string" ? args.description : undefined);
	const specific = target(tool, args, messages, path);
	let action = specific || (messages.length ? undefined : command || task) || [path, query, includePattern].filter(Boolean).join(" · ");

	// 只在缺少结构化目标时简化工作台 Markdown 链接，保留原始提示供核对
	if (!action && !messages.length) {
		if (fallback && fallback !== original) {
			action = hint(fallback, original);
			if (tool === "findtextinfiles" && /^Searching for regex\s+/i.test(fallback)) messages.push(phrase("regularExpression"));
		}
		if (!action && masked(attrs.input)) messages.push(phrase("redactedArguments"));
	}
	attrs.preview = visible(action);
	return messages.length ? messages : undefined;
}
