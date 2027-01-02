import { analyzeCommand, type IAction, type IResourceTarget, type TAction } from "@agent-insights/sdk";
import { resource } from "./edits.js";
import { parameters, patchTargets, toolName } from "./local-tools.js";
import { list, record, type TRecordData } from "./replay.js";
import { visible } from "./sdk-display.js";

/** 只解释两套协议中已知的工具，未知扩展仍可检索原名和参数 */
const kinds = new Map<string, TAction>([
	["readfile", "file.read"], ["view", "file.read"], ["viewimage", "file.read"],
	["findtextinfiles", "text.search"], ["grep", "text.search"], ["glob", "file.search"], ["findfiles", "file.search"],
	["listdirectory", "file.list"], ["create", "file.write"], ["createfile", "file.write"],
	["edit", "file.edit"], ["editfile", "file.edit"], ["applypatch", "file.edit"],
	["replacestringinfile", "file.edit"], ["multireplacestringinfile", "file.edit"],
	["bash", "command.run"], ["powershell", "command.run"], ["shell", "command.run"],
	["executecommand", "command.run"], ["runinterminal", "command.run"],
	["runsubagent", "agent.delegate"], ["task", "agent.delegate"],
	["fetchwebpage", "web.fetch"], ["vscodefetchwebpageinternal", "web.fetch"], ["webfetch", "web.fetch"], ["websearch", "web.search"],
]);

/**
 * 将允许公开的工具原值转换为可检索文本，保留布尔值、空串和结构化输出
 * @param value 已经过产品字段筛选的输入或输出
 */
export function serialized(value: unknown): string | undefined {
	return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

/**
 * 获取行参数声明的请求范围，view 的结束行 -1 表示直到文件末尾
 * @param args 该工具原始参数
 * @param fields 卡片或模型提议的独立参数
 */
function range(args: TRecordData, fields: TRecordData) {
	const [start, end] = Array.isArray(args.view_range) ? args.view_range : [fields.startLine, fields.endLine];
	if (Number.isSafeInteger(start) && start > 0) {
		return { firstLine: start, ...(Number.isSafeInteger(end) && end >= start && { lineCount: end - start + 1 }) };
	}
}

/**
 * 从同一条提议、卡片或 SDK 调用解码动作，命令静态分析交给公共层
 * @param attrs 当前协议记录的已保护字段
 * @param host 是否为 VS Code 卡片，卡片文案按宿主信息标记
 */
export function action(attrs: TRecordData, host = false): IAction {
	const nativeName = visible(attrs.toolId ?? attrs.toolName);
	const tool = toolName(nativeName);
	const input = attrs.input ?? attrs.arguments;
	const args = record(input);

	// SDK 旧预览可能以首个实际写入路径补空缺，只有宿主卡片才有独立的结构化参数
	const fields = parameters(input, host ? attrs : undefined);
	const kind = kinds.get(tool) ?? (attrs.track === "command" ? "command.run" : attrs.track === "agent" ? "agent.delegate" : "tool.call");
	const payload = serialized(input);
	const result: IAction = { kind, ...(nativeName && { nativeName }), ...(payload !== undefined && { input: payload }) };
	const targets: IResourceTarget[] = [];
	const cwd = resource(attrs.cwd ?? args.cwd);

	// 原始参数优先于专供终端展示的缩短文案，不能将用途文本当命令执行
	const raw = host ? visible(attrs.command) ?? visible(args.command) : visible(args.command);
	if (kind === "command.run" && raw) {
		result.command = { raw, ...(cwd && { cwd }), ...((tool === "bash" || tool === "powershell") && { shell: tool }) };
	}

	// 保留每条用途的来源，不允许从同名卡片或相邻模型回复补值
	const purposes: NonNullable<IAction["purposes"]> = [];
	for (const [role, value] of [["goal", args.goal], ["description", args.description], ["justification", args.explanation],
		["justification", args.justification]] as const) {
		const text = visible(value);
		if (text) purposes.push({ source: "agent", role, text });
	}
	if (host && visible(attrs.description)) purposes.push({ source: "host", role: "description", text: attrs.description });
	if (host && visible(attrs.forDisplay)) purposes.push({ source: "host", role: "display", text: attrs.forDisplay });
	if (!host && visible(attrs.displayCommand)) purposes.push({ source: "runtime", role: "display", text: attrs.displayCommand });
	if (purposes.length) result.purposes = purposes;

	// 区分路径、文本模式和文件匹配式。搜索位置既可为目录也可为单个文件
	const pattern = fields.query ?? visible(args.pattern);
	if (pattern && (kind === "text.search" || kind === "web.search")) result.pattern = pattern;
	const glob = kind === "file.search" ? fields.query ?? visible(args.pattern ?? args.glob)
		: kind === "text.search" ? fields.includePattern ?? visible(args.glob) : undefined;
	if (glob) result.glob = glob;
	const path = fields.path ?? resource(args.file_path);
	if (path && !path.includes("〔内容已遮盖〕")) {
		const targetKind = kind === "file.list" ? "directory" : tool === "view" || kind.endsWith(".search") ? "other" : "file";
		const lines = kind === "file.read" ? range(args, fields) : undefined;
		targets.push({ kind: targetKind, value: path, ...(cwd && { base: cwd }), basis: "argument", ...(lines && { range: lines }) });
	}

	// 批量替换和补丁可能涉及多个目标，提到资源不等于修改已落盘
	if (tool === "multireplacestringinfile") {
		for (const replacement of list(args.replacements)) {
			const value = resource(replacement?.filePath);
			if (value) targets.push({ kind: "file", basis: "argument", value, ...(cwd && { base: cwd }) });
		}
	}
	if (tool === "applypatch") {
		for (const value of patchTargets(args.input ?? args.patch ?? input)) targets.push({ kind: "file", basis: "argument", value, ...(cwd && { base: cwd }) });
	}
	if (kind === "web.fetch") {
		for (const address of [args.url, ...list(args.urls)]) {
			const value = resource(address);
			if (value) targets.push({ kind: "uri", basis: "argument", value });
		}
	}
	for (const value of list(attrs.uriHints)) targets.push({ kind: "uri", basis: "hint", value });
	if (result.command) {
		const { raw, cwd, argv } = result.command;
		result.command.analysis = analyzeCommand(raw, cwd, argv);
		targets.push(...result.command.analysis.steps.flatMap(step => step.targets));
	}
	if (targets.length) result.targets = targets;
	return result;
}
