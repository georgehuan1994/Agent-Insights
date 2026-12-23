import { memo, type ReactNode } from "react";
import type { IInspector } from "@agent-insights/sdk";

/** 检查器中可按词元着色的只读文本 */
export type TCodeKind = "command" | "output" | "json";

/** 读取回执和补丁预览共用的源码文件扩展名 */
export const sourceFile = /\.(?:[cm]?[jt]sx?|json|py|java|go|c|cpp|cs|h|hpp|hlsli?|rs|css|scss|vue|rb|php|kt|swift)$/i;

/** 保留工具参数中除命令、补丁或输出以外的附加信息 */
interface IPreview {
	/** 主体内容的展示方式 */
	kind: TCodeKind | "patch";

	/** 用于预览的文本或文件变更映射 */
	value: unknown;

	/** 从嵌套对象中提取主体时保留的字段 */
	extra?: Record<string, unknown>;
}

/**
 * 从 Claude Code 的结构化修改中还原片段，缺失行号时只显示原始增删行
 * @param hunks 工具记录中按顺序保存的修改片段
 */
function claudePatch(hunks: unknown[]) {
	const parts: string[] = [];
	for (const hunk of hunks) {
		if (!hunk || typeof hunk !== "object" || !("lines" in hunk) || !Array.isArray(hunk.lines)
			|| !hunk.lines.every(line => typeof line === "string")) return;
		const { oldStart, oldLines, newStart, newLines } = hunk as Record<string, unknown>;
		const header = [oldStart, oldLines, newStart, newLines].every(Number.isSafeInteger)
			? "@@ -" + oldStart + "," + oldLines + " +" + newStart + "," + newLines + " @@" : "@@";
		parts.push(header, hunk.lines.join("\n"));
	}
	return parts.join("\n");
}

// 同时识别裸补丁和没有文件头的局部差异，不把普通日志中的加减号当作变更
const patchStart = /^\s*(?:\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File: )|diff --git |--- [^\n]*\n\+\+\+ |@@(?:\s|$))/;

/**
 * 尝试解码完整的 JSON 日志，限制缩进展开时的嵌套深度
 * @param text 可能以对象或数组开头的工具输出
 * @returns 普通日志和超出预览范围的内容保留原文
 */
function decode(text: string): unknown {
	if (text.length > 200_000 || !/^\s*[{[]/.test(text)) return text;
	try {
		const value: unknown = JSON.parse(text);

		// 跳过字符串中的括号，避免把记录内的代码当成额外的 JSON 层级
		let depth = 0;
		for (const [part] of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
			if (part === "{" || part === "[") depth++;
			if (part === "}" || part === "]") depth--;
			if (depth > 48) return text;
		}
		return value;
	} catch {
		return text;
	}
}

/**
 * 按字段和内容选择预览方式，无法识别的纯文本保留原来的排版
 * @param name 插件字段名，如命令参数中的 `cmd`
 * @param source 原始属性或正文，复制操作始终使用这一层的值
 * @param type 插件指定的展示方式
 */
export function previewValue(name: string, source: unknown, type?: IInspector["type"]): IPreview | undefined {
	let value = source;
	if (typeof value === "string") {
		if (patchStart.test(value) || /^(?:unified_diff|patch|apply_patch|diff)$/i.test(name)) return { kind: "patch", value };
		if (/^(?:command|cmd|commandLine|script|shell)$/i.test(name)) return { kind: "command", value };

		// 部分工具将 JSON 结果作为字符串传递，只对完整的对象和数组做一次解码
		value = decode(value);
	}
	if (value && typeof value === "object") {
		if (!Array.isArray(value)) {
			if (name === "changes") return { kind: "patch", value };

			// 提取工具参数中的可读内容，工作目录、退出码等其余信息仍在同一块下方展示
			const fields = value as Record<string, unknown>;
			for (const key of ["patch", "unified_diff", "structuredPatch", "cmd", "command", "input", "stdout", "output", "stderr", "detailedContent", "content"]) {
				const item = fields[key];
				const body = key === "structuredPatch" && Array.isArray(item) ? claudePatch(item) : item;
				if (typeof body !== "string" || !body || key === "content" && name !== "result") continue;
				const patch = /patch|diff/i.test(key) || patchStart.test(body);
				if (key === "input" && !patch) continue;
				const kind = patch ? "patch" : key === "command" || key === "cmd" ? "command" : "output";
				const extra = { ...fields };
				delete extra[key];
				return { kind, value: body, extra: Object.keys(extra).length ? extra : undefined };
			}
		}
		return { kind: "json", value };
	}
	if (type === "json") return { kind: "json", value: source };
	if (type === "terminal" || /^(?:output|stdout|stderr|result|error|aggregated_output)$/i.test(name)) {
		return { kind: "output", value: source };
	}
}

/**
 * 将按优先级排列的匹配规则组合为一次扫描，命名捕获组对应词元样式
 * @param rules 按词元名分组的正则表达式
 * @param flags 整组规则共用的匹配标记
 */
function grammar(rules: Record<string, RegExp>, flags = "gm") {
	return new RegExp(Object.entries(rules).map(([name, rule]) => "(?<" + name + ">" + rule.source + ")").join("|"), flags);
}

// 只识别可独立显示的片段，不解释变量、不拼装命令，也不把输出交给 HTML 解析器
const patterns = {
	command: grammar({
		comment: /(?:^|(?<=\s))#[^\n]*/,
		string: /(?<!\\)"(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*'/,
		variable: /\$[\w:]+|%\w+%/,
		flag: /(?<!\S)--?[\w.-]*/,
		operator: /\|\||&&|[|;&><=]/,
		program: /(?:^|(?<=[|;&]))[ \t]*[\w./\\:-]+|\b[A-Z][a-z]+-[A-Z]\w+/,
		number: /\b\d+(?:\.\d+)?\b/
	}),
	output: grammar({
		sgr: /\x1b\[[\d;]*m/,
		ok: /\b(?:no errors?|0 (?:errors?|failures?|failed)|\d+ passed|passed|pass|success(?:ful)?|ok|(?:exit code|exited with code)[: ]+0)\b|成功|通过|✓/,
		bad: /\b(?:error|fail(?:ed|ure)?|fatal|exception|denied|(?:exit code|exited with code)[: ]+-?[1-9]\d*)\b|失败|错误|✗/,
		warn: /\bwarn(?:ing)?\b|警告|⚠/,
		time: /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b|\b\d+(?:\.\d+)? ?(?:ms|seconds?|s|kb|mb)\b/,

		// 路径必须在终端控制序列前结束，否则会吞掉颜色重置并影响后面的状态词
		path: /(?<![\w./\\-])(?:[a-z]:[\\/]|\.{0,2}[\\/]|[\w.-]+[\\/])[^\s"'<>\x1b]+|(?<![\w.-])[\w.-]+\.\w+:\d+(?::\d+)?/,
		label: /^(?:Chunk ID|Wall time|Output|Original token count|Process ID|Exit code):/
	}, "gim"),
	json: grammar({
		string: /"(?:\\.|[^"\\\n])*"/,
		number: /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/,
		literal: /\b(?:true|false|null)\b/,
		punctuation: /[{}[\],:]/
	}),
	source: grammar({
		comment: /\/\/.*|\/\*.*?\*\/|^\s*#.*/,
		string: /(?<!\\)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\\n])*\x60)/,
		keyword: /\b(?:as|async|await|break|case|catch|cbuffer|class|const|continue|def|default|else|enum|export|extends|float[1-4]?|for|from|function|if|import|interface|let|new|private|public|return|static|struct|switch|throw|try|type|var|void|while|yield)\b/,
		literal: /\b(?:true|false|null|undefined|True|False|None)\b/,
		program: /\b[A-Za-z_$][\w$]*(?=\()/,
		number: /\b\d+(?:\.\d+)?\b/
	})
};

// 终端前景色映射到当前主题，忽略隐藏、背景和光标控制，不允许日志改变工作台布局
const foreground = ["muted", "bad", "ok", "warn", "key", "literal", "program", "plain"];

/**
 * 为命令、终端输出、JSON 和补丁代码保留原有空白并标记可识别的词元
 * @param text 已经脱敏的字段文本
 * @param kind 由字段或插件声明确定的展示方式
 */
export function highlightTokens(text: string, kind: TCodeKind | "source"): ReactNode {
	// 大块日志保持单个文本节点，密集 JSON 也限制额外生成的元素数
	if (text.length > 200_000) return text;
	const parts: ReactNode[] = [];
	let offset = 0;
	let ink: string | undefined;
	for (const match of text.matchAll(patterns[kind])) {
		if (parts.length >= 6000) break;
		const start = match.index;
		const end = start + match[0].length;
		if (start > offset) {
			const gap = text.slice(offset, start);
			parts.push(ink ? <span key={offset} className={"tok-" + ink}>{gap}</span> : gap);
		}
		offset = end;

		// 只接受标准和亮色前景序号，扩展色的参数不能当作独立的控制码
		let token = Object.keys(match.groups!).find(key => match.groups![key] !== undefined);
		if (token === "sgr") {
			for (const code of match[0].slice(2, -1).split(";").map(Number)) {
				if (code === 0 || code === 39) ink = undefined;
				if (code === 38 || code === 48) break;
				if (code >= 30 && code <= 37 || code >= 90 && code <= 97) ink = foreground[code % 10];
			}
			continue;
		}

		// 格式化 JSON 的键和字符串值采用不同颜色
		if (kind === "json" && token === "string" && text[end] === ":") token = "key";
		parts.push(<span key={start} className={"tok-" + (ink ?? token)}>{match[0]}</span>);
	}
	if (offset < text.length) {
		const tail = text.slice(offset);
		parts.push(ink ? <span key={offset} className={"tok-" + ink}>{tail}</span> : tail);
	}
	return parts;
}

/** 检查器预格式化文本块的展示参数 */
interface ICodeProps {
	/** 保留换行和缩进的完整文本 */
	text: string;

	/** 文本的着色规则 */
	kind: TCodeKind | "source";
}

/**
 * 复用未变化的高亮结果，避免关联记录轮询时重复渲染长输出
 * @param props 文本及其着色规则
 */
export const InspectorCode = memo(function InspectorCode({ text, kind }: ICodeProps) {
	return <pre className="inspector-code" data-kind={kind}>{highlightTokens(text, kind)}</pre>;
});
