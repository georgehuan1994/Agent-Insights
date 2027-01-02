import type { IResourceTarget, TAction as TKind } from "./action.js";

/** 引号外的连接关系，空串代表首条命令，换行归为顺序执行 */
type TOperator = "" | ";" | "&&" | "||" | "|";

/** 只用于列表标题的多路径和过滤条件摘要，不替代精确查询所用的单个目标 */
interface ISearchScope {
	/** 多个搜索目录或文件，按参数顺序排列，单个路径沿用 path */
	paths?: string[];

	/** 同时给出多条文件过滤规则时，要求包含的模式数 */
	include?: number;

	/** 同时给出多条文件过滤规则时，要求排除的模式数 */
	exclude?: number;
}

/** 一条命令的可确认语义，字段只包含请求参数和枚举，不依赖显示语言 */
type TAction = {
	/** unknown 是边界明确的单个未知步骤，unparsed 是数量不确定的尾段，partial 表示整段无法解释 */
	kind: "run" | "partial" | "unknown" | "unparsed" | "pwd" | "test" | "build" | "gitRemote" | "searchText" | "findFiles" | "readFiles" | "listFiles";
} | ISearchScope & {
	/** 按名称查找文件，contains 只用于普通的两端星号匹配 */
	kind: "find" | "contains";

	/** 搜索路径，未指定时使用当前目录 */
	path?: string;

	/** 文件名模式或从两端星号中提取的字面量，如 `*.ts` 或 `Recall` */
	pattern: string;
} | ISearchScope & {
	/** 列出符合筛选条件的文件 */
	kind: "files";

	/** 搜索路径，未指定时使用当前目录 */
	path?: string;

	/** 可选的文件匹配模式，如 `*.ts` */
	pattern?: string;
} | ISearchScope & {
	/** 在指定范围内搜索内容 */
	kind: "search";

	/** 搜索路径，管道输入或当前目录时省略 */
	path?: string;

	/** 是否搜索上一步的输出 */
	pipe: boolean;

	/** 原始搜索模式，如 `main|index` */
	pattern: string;

	/** 文件筛选模式，如 `*.ts` */
	glob?: string;

	/** 是否请求输出行号 */
	lines: boolean;
} | {
	/** Git 状态、历史和对象查询 */
	kind: "gitStatus" | "gitLog" | "gitShow";

	/** Git 历史查询显式要求的最多提交数 */
	limit?: number;

	/** 显式指定的引用或路径，空串代表未指定 */
	target: string;
} | {
	/** Git 差异的展示或检查方式 */
	kind: "gitDiff" | "gitDiffCheck" | "gitDiffStat" | "gitDiffNames";

	/** 比较范围，changes 表示已给出引用或无法确定是否针对暂存区 */
	scope: "staged" | "unstaged" | "changes";

	/** 显式指定的引用或路径，空串代表未指定 */
	target: string;
} | {
	/** 读取文件或执行 PowerShell 脚本 */
	kind: "read" | "powershell" | "write";

	/** 文件名，完整路径仍在命令原文中 */
	file: string;
} | {
	/** 按起始行和可选上限读取文件 */
	kind: "readFrom";

	/** 文件名 */
	file: string;

	/** 请求起始行，从 1 开始 */
	start: number;

	/** 最多读取的行数，未指定上限时省略 */
	count?: number;
} | {
	/** 读取指定行号区间 */
	kind: "readRange";

	/** 文件名 */
	file: string;

	/** 起始行，从 1 开始 */
	start: number;

	/** 结束行，包含该行 */
	end: number;
} | {
	/** 从文件开头或末尾读取 */
	kind: "head" | "tail";

	/** 文件名 */
	file: string;

	/** 请求行数 */
	count: number;
} | {
	/** 截取管道输出末尾的若干行 */
	kind: "last";

	/** 保留行数 */
	count: number;
} | {
	/** 从管道输出中选择一段 */
	kind: "select";

	/** 跳过的条目数 */
	skip: number;

	/** 最多保留的条目数，未指定上限时省略 */
	count?: number;
} | {
	/** 列出目录内容 */
	kind: "list";

	/** 是否递归枚举子目录 */
	recursive?: boolean;

	/** 用于筛选子项的文件名表达式 */
	glob?: string;

	/** 目标目录，空串代表当前目录 */
	path: string;

	/** 是否包含隐藏项 */
	hidden: boolean;

	/** 是否请求详细信息 */
	detail: boolean;
} | {
	/** 目录或文件操作 */
	kind: "cd" | "mkdir" | "copy" | "move" | "remove";

	/** 命令指定的操作对象，复制和移动时同时包含来源和目标 */
	target: string;
} | {
	/** 请求执行项目脚本 */
	kind: "script";

	/** 脚本名，如 `test:web` */
	task: string;

	/** 脚本参数，空串代表没有参数 */
	target: string;
};

/** 一个命令步骤或未解析片段及其前置条件 */
export interface ICommandStep {
	/** 与上一步的关系，空串代表第一步 */
	operator: TOperator;

	/** 已提取的动作及参数，无法确认时保留占位以免拼接不相邻的步骤 */
	action: TAction;
}

/** 一条简单命令及其与前一步的关系 */
interface IStep {
	/** 原文中的 UTF-16 起点，从 0 起算 */
	start: number;

	/** 原文中不含尾部空白的开区间终点 */
	end: number;

	/** 前置连接符，首条为空，换行按顺序执行处理 */
	operator: TOperator;

	/** 已去除外围引号的程序名和参数 */
	words: string[];
}

/**
 * 将列表文本压成单行，截短时保留完整的代理对
 * @param text 已脱敏的原文或说明
 * @param limit 允许展示的 UTF-16 码元数
 */
export function shorten(text: string, limit: number) {
	// 只清理不可见的控制字符，保留引号内连续的空格
	const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim();
	return line.length > limit ? line.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…" : line;
}

/**
 * 识别引号外的简单连接符，不展开变量、替换或执行脚本
 * @param script 待概括的脚本
 * @param result 保存已完成切分的步骤，供结构索引在动态参数前保留可信前缀
 * @returns 按原顺序排列的步骤，语法超出支持范围时放弃整段解析
 */
function steps(script: string, result: IStep[] = []): IStep[] | undefined {
	let begin = 0, words: string[] = [], word = "", quote = "", operator: TOperator = "";
	for (let i = 0; i <= script.length; i++) {
		const ch = script[i] ?? "\n";
		const next = script[i + 1];

		// 引号内的竖线和分号属于搜索词或路径，动态表达式无法静态确定目标
		if (quote) {
			if (ch === quote) quote = "";
			else if (quote === '"' && /[$`\\]/.test(ch) && (ch !== "\\" || next === '"')) return;
			else word += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			if (next === ch) return;
			quote = ch;
			continue;
		}
		if (ch === "$" && /^set-content$/i.test(words[0] ?? "") && /^-value$/i.test(words.at(-1) ?? "") && !word) {
			word += ch;
			continue;
		}
		if (/[<>$`(){}#]/.test(ch) || ch === "\\" && next && /[\s"'|;&]/.test(next)) return;
		if (!/[\s|;&]/.test(ch)) {
			word += ch;
			continue;
		}
		if (word) words.push(word);
		word = "";
		if (!/[|;&\n]/.test(ch)) continue;

		// 换行允许分隔连续步骤，单个 & 和空管道不能按普通顺序处理
		if (!words.length) {
			if (i === script.length && operator && operator !== ";") return;
			if (ch === "\n") continue;
			return;
		}
		if (ch === "&" && next !== "&" || result.length >= 8) return;
		const segment = script.slice(begin, i);
		result.push({ operator, words, start: begin + segment.search(/\S/), end: begin + segment.trimEnd().length });
		words = [];
		operator = ch === "&" ? "&&" : ch === "|" ? next === "|" ? "||" : "|" : ";";
		if (operator.length === 2) i++;
		begin = i + 1;
	}
	return !quote && result.length ? result : undefined;
}

/**
 * 从 Windows 或 POSIX 路径中取出最后一个组件
 * @param value 路径或可执行程序名
 */
export function basename(value: string) {
	return value.split(/[\\/]/).at(-1) || value;
}

/**
 * 区分按名称列文件与按内容搜索，保留查找目录、模式和可确认的筛选条件
 * @param program 搜索工具名
 * @param args 不含程序名的参数
 * @param pipe 是否在上一步的输出里搜索
 * @param display 是否允许标题用多个目录和过滤规则的概括，精确查询仍只使用已支持的语法
 */
function search(program: string, args: string[], pipe: boolean, display = false): TAction | undefined {
	let files = false, lines = false, pattern = "", end = false;
	const globs: string[] = [], paths: string[] = [];
	const powershell = program === "select-string";

	// rg 的 -r 和 -E 后接替换文本和编码，不能按 grep 的递归及正则开关跳过
	for (let i = 0; i < args.length; i++) {
		const value = args[i]!;
		const flag = powershell ? value.toLowerCase() : value;
		if (!end && flag.startsWith("-")) {
			if (flag === "--") end = true;
			else if (program === "rg" && flag === "--files") files = true;
			else if (program === "rg" && (flag === "-g" || flag === "--glob") && args[i + 1]) globs.push(args[++i]!);
			else if (program === "rg" && display && /^--glob=.+/.test(flag)) globs.push(flag.slice(7));
			else if (powershell && (flag === "-path" || flag === "-literalpath") && !paths.length && args[i + 1]) paths.push(args[++i]!);
			else if (flag === (powershell ? "-pattern" : "-e") && !pattern && args[i + 1]) pattern = args[++i]!;
			else if (!powershell && flag === "--line-number") lines = true;
			else if (display && !powershell && /^(-[ABC]|--(?:before-|after-)?context)$/.test(flag) && /^\d+$/.test(args[i + 1] ?? "")) i++;
			else if (program === "rg" && /^-[nFiS]+$/.test(flag) || program === "grep" && /^-[nrRFiE]+$/.test(flag)) lines ||= flag.includes("n");
			else if (powershell || !["--hidden", "--no-heading", "--fixed-strings", "--ignore-case", "--smart-case"].includes(flag)) return;
		} else if (!files && !pattern) pattern = value;
		else paths.push(value);
	}

	// 只在摘要层合并条件，不能将多个路径或多条规则拼成一个虚构的搜索目标
	if (pipe && (files || paths.length) || paths.length > 1 && (!display || powershell) || globs.length > 1 && !display) return;
	const scope: ISearchScope = {};
	const path = paths.length === 1 ? paths[0] : undefined;
	if (paths.length > 1) {
		scope.paths = paths.slice(0, 8).map(item => shorten(item, 56));
		if (paths.length > scope.paths.length) scope.paths.push("…");
	}
	const glob = globs.length === 1 ? globs[0] : undefined;
	if (globs.length > 1) {
		scope.exclude = globs.filter(item => item.startsWith("!")).length;
		scope.include = globs.length - scope.exclude;
	}

	const location = path === undefined ? scope : { ...scope, path };

	// 文件名包含匹配仅适用于两端为星号的普通字面量，其余保留原始 glob
	if (files && !pattern) {
		const contains = /^\*([^*?{}[\]\\/]+)\*$/.exec(glob ?? "")?.[1];
		if (contains) return { kind: "contains", pattern: contains, ...location };
		return { kind: "files", ...location, ...(glob !== undefined && { pattern: glob }) };
	}
	if (files || !pattern) return;
	return { kind: "search", pattern, pipe, lines, ...location, ...(glob !== undefined && { glob }) };
}

/**
 * 解读 Git 的只读查询，区分工作区与暂存区
 * @param args 子命令及其参数
 */
function git(args: string[]): TAction | undefined {
	const [sub, ...flags] = args;
	const split = flags.indexOf("--");
	const before = split < 0 ? flags : flags.slice(0, split);
	const paths = split < 0 ? [] : flags.slice(split + 1);
	const references = before.filter(arg => !arg.startsWith("-"));
	const target = [...references, ...paths].join(" ");
	if (sub === "status" && before.every(arg => /^(?:-s|-b|-sb|--short|--branch|--porcelain)$/.test(arg))) return { kind: "gitStatus", target };
	if (sub === "log") {
		const history = logOptions(args);
		if (history) return { kind: "gitLog", target: history.paths.join(" "),
			...(history.limit !== undefined && { limit: history.limit }) };
		return;
	}
	if (sub === "show" && before.every(arg => !arg.startsWith("-") || ["--stat", "--name-only"].includes(arg))) return { kind: "gitShow", target };
	if (sub !== "diff") return;
	const options = before.filter(arg => arg.startsWith("-"));
	if (!options.every(f => ["--cached", "--staged", "--stat", "--name-only", "--check"].includes(f))) return;

	// 分隔符之前的参数也可能是提交或分支，不能把相对指定版本的差异称为未暂存改动
	const staged = options.includes("--cached") || options.includes("--staged");
	const scope = staged ? "staged" : references.length ? "changes" : "unstaged";
	const kind = options.includes("--check") ? "gitDiffCheck" : options.includes("--stat") ? "gitDiffStat" :
		options.includes("--name-only") ? "gitDiffNames" : "gitDiff";
	return { kind, scope, target };
}

/**
 * 仅为标题补充用途确定的常见查询，未知选项后的值不能冒充路径、提交或搜索词
 * @param program 小写程序名
 * @param args 已分词的参数，不含程序名
 */
function displayAction(program: string, args: string[]): TAction | undefined {
	// 帮助、版本及其他工作模式不能沿用默认动作
	if (args.some(word => /^(?:--help|--version|-h|-\?)$/.test(word))) return;
	if (program === "git") {
		const [sub, ...flags] = args;
		if (sub === "remote" && flags.length === 1 && (flags[0] === "-v" || flags[0] === "--verbose")) return { kind: "gitRemote" };

		// 输出重定向及外部程序可能另有副作用，不将整条命令概括为单纯查询
		if (flags.some(flag => /^(?:--output|--ext-diff|--exec)(?:=|$)/.test(flag))) return;
		if (sub === "status") return { kind: "gitStatus", target: "" };
		if (sub === "log") {
			const history = logOptions(args, true);
			return { kind: "gitLog", target: history?.paths.join(" ") ?? "",
				...(history?.limit !== undefined && { limit: history.limit }) };
		}
		if (sub === "show") {
			const split = flags.indexOf("--");
			const simple = flags.filter((flag, i) => split >= 0 && i > split || !/^--(?:format|pretty|date)=/.test(flag));
			return git(["show", ...simple]) ?? { kind: "gitShow", target: "" };
		}
		if (sub === "diff") return { kind: "gitDiff", scope: "changes", target: "" };
	}

	// 未知参数可能占用后面的值，只说出动作，不猜测目标和范围
	if (program === "rg" || program === "grep" || program === "select-string") {
		if (!args.length || args.some(arg => /^(?:--type-list|--generate|--pcre2-version|-r|--replace)(?:=|$)/.test(arg))) return;
		if (program === "rg" && args[0] === "--files") return { kind: "findFiles" };
		if (!args.includes("--files")) return { kind: "searchText" };
	}
	if (program === "cat" || program === "get-content") return { kind: "readFiles" };
	if (program === "ls" || program === "get-childitem" || program === "dir") return { kind: "listFiles" };
}

/**
 * 提取常见读取工具的单个文件参数
 * @param program 小写程序名
 * @param args 文件参数和读取选项
 */
function readTarget(program: string, args: string[]) {
	if (program === "cat" && args.length === 1 && !args[0]!.startsWith("-")) return args[0];
	if (program !== "get-content") return;
	return content(args)?.path;
}

/**
 * 用请求上限解释简单的输出截取，实际行数只能来自结果
 * @param program 输出筛选程序名
 * @param args 筛选参数
 * @param file 紧接文件读取时提供文件名，否则按通用管道输出处理
 */
function selection(program: string, args: string[], file?: string): TAction | undefined {
	let skip = 0, first: number | undefined;
	if (program === "select-object") {
		for (let i = 0; i < args.length; i += 2) {
			const n = args[i + 1];
			if (!n || !/^\d{1,9}$/.test(n)) return;
			const option = args[i]!.toLowerCase();
			if (option === "-skip") skip = Number(n);
			else if (option === "-first") first = Number(n);
			else return;
		}
	} else if (program === "head" || program === "tail") {
		const count = /^(?:-n\s*|-)(\d{1,9})$/.exec(args.join(" "))?.[1];
		if (!count) return;
		if (program === "tail") return file ? { kind: "tail", file, count: Number(count) } : { kind: "last", count: Number(count) };
		first = Number(count);
	} else return;
	if (!skip && first === undefined) return;

	// Select-Object 的 Skip 从零开始计数，用户看到的文件行号从 1 开始
	const limit = first === undefined ? {} : { count: first };
	if (file) return { kind: "readFrom", file, start: skip + 1, ...limit };
	return { kind: "select", skip, ...limit };
}

/**
 * 根据程序及其子命令识别动作，保留未知程序供用途说明兜底
 * @param program 小写程序名，不含可执行文件扩展名
 * @param args 已拆分的命令参数
 */
function action(program: string, args: string[]): TAction | undefined {
	if (program === "git") return git(args);

	// 文件路径展示在命令预览中，首行优先突出文件名
	const file = readTarget(program, args);
	if (file) {
		const count = program === "get-content" && content(args)?.limit;
		return typeof count === "number" ? { kind: "readFrom", file: basename(file), start: 1, count } : { kind: "read", file: basename(file) };
	}
	if (program === "set-content" && args.length === 4 && /^-(literalpath|path)$/i.test(args[0]!) && !args[1]!.startsWith("-")
		&& /^-value$/i.test(args[2]!) && !args[3]!.startsWith("-")) return { kind: "write", file: args[1]! };
	if (program === "sed" && args.length === 3 && args[0] === "-n" && !args[2]!.startsWith("-")) {
		const range = /^([1-9]\d{0,8}),([1-9]\d{0,8})p$/.exec(args[1]!);
		if (!range || Number(range[1]) > Number(range[2])) return;
		return { kind: "readRange", file: basename(args[2]!), start: Number(range[1]), end: Number(range[2]) };
	}
	if ((program === "head" || program === "tail") && args.length && !args.at(-1)!.startsWith("-")) {
		const count = args.length === 1 ? "10" : /^(?:-n\s*|-)(\d{1,9})$/.exec(args.slice(0, -1).join(" "))?.[1];
		if (!count) return;
		return { kind: program, file: basename(args.at(-1)!), count: Number(count) };
	}

	// 只解读按文件名匹配的 find 查询，避免忽略后面的执行或删除动作
	if (program === "find" && args[0] && !args[0].startsWith("-")) {
		const index = args[1] === "-type" && args[2] === "f" ? 3 : 1;
		if (args[index] === "-name" && args.length === index + 2) {
			return { kind: "find", path: args[0], pattern: args[index + 1]! };
		}
	}
	const target = args.filter(v => !v.startsWith("-")).join(" ");
	if (["ls", "dir", "get-childitem"].includes(program)) {
		const listing = program === "ls" ? undefined : directory(args);
		if (program !== "ls" && !listing || program === "ls" && args.some(arg => arg.startsWith("-") && !/^(?:-[alhARt]+|--all)$/.test(arg))) return;
		const options = args.filter(arg => /^-[a-z]+$/i.test(arg)).join("");
		const hidden = program === "ls" ? /[aA]/.test(options) || args.includes("--all") : args.some(arg => /^-Force$/i.test(arg));
		const detail = program === "ls" && options.includes("l");
		return { kind: "list", path: listing?.path ?? target, hidden, detail,
			...(listing?.glob && { glob: listing.glob }), ...(listing?.recursive && { recursive: true }) };
	}
	if (["cd", "set-location"].includes(program) && target) return { kind: "cd", target };
	if (program === "pwd" || program === "get-location") return { kind: "pwd" };
	if (program === "mkdir" && target) return { kind: "mkdir", target };
	if (["cp", "copy-item"].includes(program) && target) return { kind: "copy", target };
	if (["mv", "move-item"].includes(program) && target) return { kind: "move", target };
	if (["rm", "remove-item"].includes(program) && target) return { kind: "remove", target };

	// 脚本名只表明请求运行的项目任务，不能推断实际完成状态
	const sub = args[0];
	if (["npm", "pnpm", "yarn", "bun"].includes(program)) {
		const task = sub === "run" ? args[1] : sub;
		if (task && (sub === "run" && /^[\w:.-]+$/.test(task) || /^(?:test|build|check|lint|dev|start)(?::[\w.-]+)?$/.test(task))) {
			const params = args.slice(sub === "run" ? 2 : 1);
			if (params[0] === "--") params.shift();
			return { kind: "script", task, target: params.join(" ") };
		}
	}
	if (["cargo", "dotnet", "go"].includes(program) && sub === "build" || program === "cmake" && sub === "--build") return { kind: "build" };
	if (["cargo", "dotnet", "go"].includes(program) && sub === "test" || ["pytest", "ctest"].includes(program) ||
		program === "node" && args.includes("--test") || /^python3?$/.test(program) && sub === "-m" && args[1] === "pytest") {
		return { kind: "test" };
	}
}

// 日志中的 Windows 程序路径可含未加引号的空格，按已有静态语法识别一层解释器
const wrapper = /^(?:"[^"]*[\\/]|[a-z]:\\(?:[\w .-]+\\)+|[^\s"]*[\\/])?(?<name>pwsh|powershell|bash|sh)(?:\.exe)?"?\s+(?<options>(?:-(?:noprofile|nologo|noninteractive)\s+)*)(?<flag>-(?:command|lc|c))\s+(?<script>[\s\S]+)$/i;

/**
 * 判断解释器及其选项是否将最后一个参数作为脚本
 * @param name 去除路径后的程序名
 * @param options 解释器在脚本开关前收到的选项
 * @param flag 紧邻脚本的开关
 */
function acceptsScript(name: string, options: string[], flag: string) {
	return /^(?:pwsh|powershell)(?:\.exe)?$/i.test(name) && /^-(?:command|c)$/i.test(flag)
		&& options.every(arg => /^-(noprofile|nologo|noninteractive)$/i.test(arg))
		|| /^(?:sh|bash)(?:\.exe)?$/i.test(name) && !options.length && /^-(?:lc|c)$/.test(flag);
}

/**
 * 为列表提取单层解释器的脚本正文，正文能否静态解析不影响预览
 * @param raw 已脱敏的完整命令
 * @param argv 来源记录的原生程序与参数
 * @returns 能确认边界时返回原文中的脚本片段，否则保留整条命令
 */
export function commandBody(raw: string, argv?: string[]): string {
	// 有原生参数时只信任明确的单个脚本参数，避免重新分词或从参数数组补回被遮盖的内容
	if (argv) {
		const script = argv.at(-1);
		return argv.length >= 3 && script?.trim() && acceptsScript(basename(argv[0]!), argv.slice(1, -2), argv.at(-2)!)
			&& raw.endsWith(script) ? script : raw;
	}

	// 只有文本时核对程序与开关的组合，不把脚本文件名或其他程序的同名选项当成内联脚本
	const match = wrapper.exec(raw.trim())?.groups;
	if (!match || !acceptsScript(match.name!, match.options!.match(/\S+/g) ?? [], match.flag!)) return raw;
	const script = match.script!;
	if (!/^["']/.test(script)) return script;

	// 外围引号后若另有参数或连接符，无法确认单个脚本的范围
	if (script.indexOf(script[0]!, 1) !== script.length - 1 || !script.slice(1, -1).trim()) return raw;
	return script.slice(1, -1);
}

/**
 * 保留完整步骤之后无法再切分的尾段，动态表达式或引号内部可能仍有连接符
 * @param script 待切分的脚本正文
 * @param onlyPrefix 是否只取失败前缀，避免把无法验证的解释器包装重新当作普通命令
 */
function stepsWithTail(script: string, onlyPrefix = false) {
	const prefix: IStep[] = [];
	const parsed = steps(script, prefix);
	if (parsed) return onlyPrefix ? undefined : parsed;
	const end = prefix.at(-1)?.end;
	if (end === undefined) return;

	// 没有实际后续内容的悬空连接符不代表新的步骤
	const boundary = /^[ \t\r]*(\|\||&&|;|\||\n)\s*/.exec(script.slice(end));
	if (!boundary || end + boundary[0].length === script.length) return;
	const operator = boundary[1] === "\n" ? ";" : boundary[1] as TOperator;
	prefix.push({ operator, words: [], start: end + boundary[0].length, end: script.length });
	return prefix;
}

/**
 * 识别终端外壳后拆分命令，超长脚本只提供原文，避免索引时处理无界输入
 * @param command 经过遮盖的完整执行请求
 * @param partial 是否为列表保留语法不完整的尾段
 */
export function scriptSteps(command: string, partial = false) {
	if (command.length > 8192) return;

	const match = wrapper.exec(command);
	const groups = match?.groups;
	if (partial && groups && !acceptsScript(groups.name!, groups.options!.match(/\S+/g) ?? [], groups.flag!)) return;
	let script = match?.groups?.script ?? command;
	if (match && /^["']/.test(script)) {
		const quoted = steps(script);
		if (quoted?.length !== 1 || quoted[0]!.words.length !== 1) return;
		script = quoted[0]!.words[0]!;
	}
	const offset = command.lastIndexOf(script);
	if (offset < 0) return;
	const parts = partial ? stepsWithTail(script) : steps(script);
	return parts?.map(part => ({ ...part, start: part.start + offset, end: part.end + offset }));
}

/**
 * 限制列表中各个文本参数的长度，保留完整参数完成解析后才截短
 * @param action 已识别的动作及参数
 */
function compact(action: TAction): TAction {
	return Object.fromEntries(Object.entries(action).map(([key, value]) =>
		[key, typeof value === "string" ? shorten(value, 200) : value])) as TAction;
}

/**
 * 为标题保留可确认的动作、连接关系和未知步骤，全部未知时交给调用方提供通用说明
 * @param commands 依次执行的命令和管道
 * @returns 供列表渲染的步骤，部分识别时允许并列展示同次调用的 Agent 自述
 */
export function summarize(commands: IStep[]) {
	const result: ICommandStep[] = [];
	let partial = false;
	for (const { operator, words } of commands) {
		// 无法可靠切分的尾段可能包含多条语句，不能当成单条未知命令
		if (!words.length) {
			partial = true;
			result.push({ operator, action: { kind: "unparsed" } });
			continue;
		}
		const program = basename(words[0]!).toLowerCase().replace(/\.exe$/, "");
		const args = words.slice(1);
		const pipe = operator === "|";

		// 将紧随文件读取的截取操作合并为一次范围读取，保留该次读取原有的前置条件
		const previous = result.at(-1);
		const file = previous?.action.kind === "read" ? previous.action.file : undefined;
		const selected = pipe && selection(program, args, file);
		if (selected && previous && file) {
			previous.action = selected;
		} else {
			// 管道右侧只解释明确消费前一步输出的操作
			const searching = ["rg", "grep", "select-string"].includes(program);
			const known = selected || (searching ? search(program, args, pipe) : !pipe && action(program, args));

			// 标题可以概括部分用途，原始 Agent 说明仍有助于核对没有解释的参数
			if (!known) partial = true;
			const parsed = known || searching && search(program, args, pipe, true) || !pipe && displayAction(program, args);
			result.push({ operator, action: parsed ? compact(parsed) : { kind: "unknown" } });
		}
	}
	if (result.some(step => step.action.kind !== "unknown" && step.action.kind !== "unparsed")) return { steps: result, partial };
}


/** 一条静态命令的已知部分，范围对应输入命令的 UTF-16 码元 */
export interface IStaticStep {
	/** 与前一个步骤之间的条件或管道 */
	operator: TOperator;

	/** 起始下标，从 0 起算 */
	start: number;

	/** 最后一个非空白码元的下一下标 */
	end: number;

	/** 通用意图，无法确定时留空 */
	kind?: TKind;

	/** 稳定的步骤名称，如 `gitLog` 或 `test` */
	operation?: string;

	/** 已确定的资源，按命令中的顺序保留 */
	targets: IResourceTarget[];

	/** 搜索内容，保留引号内的空白 */
	pattern?: string;

	/** 文件名过滤表达式 */
	glob?: string;

	/** 是否递归枚举 */
	recursive?: boolean;

	/** 是否将输入读取为整段原始文本 */
	rawText?: boolean;

	/** 返回条数或读取行数上限，不能作为实际返回量 */
	limit?: number;

	/** 未能解释的原因，原文可由所在步骤的范围取得 */
	unresolved?: "unsupported" | "dynamicValue" | "syntax" | "size";
}

/** 输入命令的静态解释，不表示已执行或产生了修改 */
export interface ICommandAnalysis {
	/** 整条命令的可解释程度 */
	coverage: "complete" | "partial" | "opaque";

	/** 依次保留已知和未知的步骤 */
	steps: IStaticStep[];
}

/**
 * 区分路径、读取模式和数量上限，未知开关不得被解释为文件名
 * @param args Get-Content 的参数
 */
function content(args: string[]) {
	let path: string | undefined, rawText = false, limit: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const value = args[i]!;
		if (/^-raw$/i.test(value)) rawText = true;
		else if (/^-encoding$/i.test(value) && args[i + 1] && !args[i + 1]!.startsWith("-")) i++;
		else if (/^-(totalcount|first|head)$/i.test(value) && limit === undefined && /^\d{1,9}$/.test(args[i + 1] ?? "")) limit = Number(args[++i]);
		else if (/^-(path|literalpath)$/i.test(value) && !path && !args[i + 1]?.startsWith("-")) path = args[++i];
		else if (!value.startsWith("-") && !path) path = value;
		else return;
	}
	if (path && !(rawText && limit !== undefined)) return { path, rawText, limit };
}

/**
 * 分离目录、过滤器和遍历选项
 * @param args Get-ChildItem 或其别名的参数
 */
function directory(args: string[]) {
	let path = "", glob = "", recursive = false;
	for (let i = 0; i < args.length; i++) {
		const value = args[i]!;
		if (/^-recurse$/i.test(value)) recursive = true;
		else if (/^-(force|file|directory|name)$/i.test(value)) continue;
		else if (/^-filter$/i.test(value) && !glob && args[i + 1] && !args[i + 1]!.startsWith("-")) glob = args[++i]!;
		else if (/^-(path|literalpath)$/i.test(value) && !path && args[i + 1] && !args[i + 1]!.startsWith("-")) path = args[++i]!;
		else if (!value.startsWith("-") && !path) path = value;
		else return;
	}
	return { path, glob, recursive };
}

/**
 * 只有路径分隔符后的参数可以直接视为历史查询的路径
 * @param args 含 log 子命令的 Git 参数
 * @param display 是否允许在标题中呈现提交引用，索引仍只收录显式路径
 */
function logOptions(args: string[], display = false) {
	const refs: string[] = [];
	let limit: number | undefined;
	for (let i = 1; i < args.length; i++) {
		const flag = args[i]!;
		if (flag === "--") return { paths: [...refs, ...args.slice(i + 1)], limit };
		if (["--oneline", "--stat", "--all", "--graph", "--decorate"].includes(flag)) continue;
		if (display && !flag.startsWith("-")) {
			refs.push(flag);
			continue;
		}
		if (flag === "-n" || flag === "--max-count") {
			if (!/^\d{1,9}$/.test(args[i + 1] ?? "")) return;
			limit = Number(args[++i]);
		} else if (/^(?:-n?|--max-count=)\d{1,9}$/.test(flag)) limit = Number(flag.match(/\d+$/)![0]);
		else return;
	}
	return { paths: refs, limit };
}

/**
 * 从静态词法单元提取可验证的参数，不访问目录、不展开变量
 * @param part 当前命令及其原文范围
 * @param cwd 该次调用明确给出的工作目录
 */
function staticStep(part: IStep, cwd?: string): IStaticStep {
	const { words, ...range } = part;
	if (!words.length) return { ...range, targets: [], unresolved: "syntax" };
	const program = basename(words[0]!).toLowerCase().replace(/\.exe$/, "");
	const args = words.slice(1);
	const targets: IResourceTarget[] = [];
	const step: IStaticStep = { ...range, targets };
	const unknown: IStaticStep = { ...range, targets: [], unresolved: "unsupported" };

	/**
	 * 保留静态路径和可选工作目录，不解析为查看者机器上的绝对路径
	 * @param value 参数原文
	 * @param kind 可确认的资源类型
	 */
	function target(value: string, kind: IResourceTarget["kind"] = "file") {
		const item: IResourceTarget = { kind, basis: "static", value, ...(cwd && { base: cwd }) };
		targets.push(item);
		return item;
	}

	// 管道右侧的输入不能冒充独立的文件读取
	const pipe = part.operator === "|";
	if (["rg", "grep", "select-string"].includes(program)) {
		const parsed = search(program, args, pipe);
		if (!parsed || !("path" in parsed)) return unknown;
		if (parsed.path) target(parsed.path, "other");
		if (parsed.kind === "search") {
			step.kind = "text.search";
			step.pattern = parsed.pattern;
			if (parsed.glob) step.glob = parsed.glob;
		} else {
			step.kind = "file.search";
			if ("pattern" in parsed && parsed.pattern) step.glob = parsed.kind === "contains" ? "*" + parsed.pattern + "*" : parsed.pattern;
		}
		step.operation = parsed.kind;
		return step;
	}
	if (pipe) {
		const selected = selection(program, args);
		if (!selected) return unknown;
		step.operation = selected.kind;
		step.kind = "command.run";
		return step;
	}
	if (program === "get-content") {
		const read = content(args);
		if (!read) return unknown;
		const file = target(read.path);
		if (read.limit !== undefined) {
			step.limit = read.limit;
			file.range = { firstLine: 1, lineCount: read.limit };
		}
		if (read.rawText) step.rawText = true;
		return { ...step, kind: "file.read", operation: "read" };
	}
	if (program === "set-content") {
		if (args.length !== 4 || !/^-(literalpath|path)$/i.test(args[0]!) || args[1]!.startsWith("-")
			|| !/^-value$/i.test(args[2]!) || args[3]!.startsWith("-")) return unknown;
		target(args[1]!);
		if (args[3]!.includes("$")) step.unresolved = "dynamicValue";
		return { ...step, kind: "file.write", operation: "write" };
	}
	if (program === "get-childitem" || program === "dir") {
		const listing = directory(args);
		if (!listing) return unknown;
		if (listing.path) target(listing.path, "directory");
		if (listing.glob) step.glob = listing.glob;
		if (listing.recursive) step.recursive = true;
		return { ...step, kind: "file.list", operation: "list" };
	}
	if (program === "git" && args[0] === "log") {
		const history = logOptions(args);
		if (!history) return unknown;
		for (const path of history.paths) target(path, "other");
		if (history.limit !== undefined) step.limit = history.limit;
		return { ...step, kind: "command.run", operation: "gitLog" };
	}

	// 其他常见命令共用摘要语法，文件身份使用完整参数而非展示用的末段
	const parsed = action(program, args);
	if (!parsed) return unknown;
	step.operation = parsed.kind === "script" ? parsed.task : parsed.kind;
	step.kind = "command.run";
	if ("file" in parsed) {
		step.kind = "file.read";
		const file = target(args.at(-1)!);
		if (parsed.kind === "head") file.range = { firstLine: 1, lineCount: parsed.count };
		if (parsed.kind === "readRange") file.range = { firstLine: parsed.start, lineCount: parsed.end - parsed.start + 1 };
	} else if (parsed.kind === "list" || parsed.kind === "find") {
		step.kind = parsed.kind === "list" ? "file.list" : "file.search";
		if (parsed.path) target(parsed.path, "directory");
		if (parsed.kind === "find") step.glob = parsed.pattern;
	} else if (["remove", "copy", "move", "mkdir"].includes(parsed.kind)) {
		if (args.some(arg => arg.startsWith("-") && !/^-(?:[frRp]+|force|recurse)$/i.test(arg))) return unknown;
		step.kind = parsed.kind === "remove" ? "file.delete" : parsed.kind === "move" ? "file.move" : "file.write";
		for (const path of args) if (!path.startsWith("-")) target(path, parsed.kind === "mkdir" ? "directory" : "other");
	}
	return step;
}

/**
 * 区分原生参数和脚本字符串，按协议识别简单的解释器包装
 * @param raw 未截断的命令
 * @param argv 原生参数数组，只有明确调用解释器的单一脚本参数可再次分词
 * @param display 是否为列表摘要保留解释器内未能解析的尾段
 */
export function commandParts(raw: string, argv?: string[], display = false): IStep[] | undefined {
	if (raw.length > 8192 || raw.includes("〔内容已遮盖〕")) return;
	if (!argv) return display ? scriptSteps(raw, true) : scriptSteps(raw) ?? stepsWithTail(raw, true);
	if (!argv[0] || !argv.every(word => word && !word.includes("〔内容已遮盖〕"))) return;

	// 直接传给进程的每个参数都是单个字面值，即使含有空格、分号或条件连接符
	const wrapped = argv.length >= 3 && acceptsScript(basename(argv[0]), argv.slice(1, -2), argv.at(-2)!);
	if (!wrapped) return [{ words: argv, start: 0, end: raw.length, operator: "" }];

	// 只有脚本参数能逐字映回原文时，才将子步骤的范围平移回原始命令
	const script = argv.at(-1)!;
	const offset = raw.lastIndexOf(script);
	if (offset < 0) return;
	const parts = display ? stepsWithTail(script) : steps(script);
	return parts?.map(part => ({ ...part, start: part.start + offset, end: part.end + offset }));
}

/**
 * 提取命令输入的部分或完整意图，未知片段仅提供范围
 * @param raw 未截断的命令
 * @param cwd 已知工作目录
 * @param argv 原生进程参数
 */
export function analyzeCommand(raw: string, cwd?: string, argv?: string[]): ICommandAnalysis {
	const parts = commandParts(raw, argv);
	if (!parts) return { coverage: "opaque", steps: [{ operator: "", start: 0, end: raw.length, targets: [],
		unresolved: raw.length > 8192 ? "size" : "syntax" }] };
	const parsed = parts.map(part => staticStep(part, cwd));
	const coverage = parsed.every(item => !item.unresolved) ? "complete" : parsed.some(item => item.kind) ? "partial" : "opaque";
	return { coverage, steps: parsed };
}
