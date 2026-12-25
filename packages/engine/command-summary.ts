import type { IEntity } from "@agent-insights/sdk";

/** 引号外的连接关系，空串代表首条命令，换行归为顺序执行 */
type TOperator = "" | ";" | "&&" | "||" | "|";

/** 一条命令的可确认语义，字段只包含请求参数和枚举，不依赖显示语言 */
type TAction = {
	/** 无额外参数的操作，partial 表示无法完整解释脚本 */
	kind: "run" | "partial" | "pwd" | "test" | "build";
} | {
	/** 按名称查找文件，contains 只用于普通的两端星号匹配 */
	kind: "find" | "contains";

	/** 搜索路径，未指定时使用当前目录 */
	path?: string;

	/** 文件名模式或从两端星号中提取的字面量，如 `*.ts` 或 `Recall` */
	pattern: string;
} | {
	/** 列出符合筛选条件的文件 */
	kind: "files";

	/** 搜索路径，未指定时使用当前目录 */
	path?: string;

	/** 可选的文件匹配模式，如 `*.ts` */
	pattern?: string;
} | {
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
	kind: "read" | "powershell";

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

/** 一个解析成功的命令步骤及其前置条件 */
export interface ICommandStep {
	/** 与上一步的关系，空串代表第一步 */
	operator: TOperator;

	/** 已提取的动作及参数 */
	action: TAction;
}

/** 对话和事件共用的命令语义，执行状态仍由活动及回执给出 */
export interface ICommandSummary {
	/** 按请求顺序排列的动作，使用 Agent 自述时为空 */
	steps: ICommandStep[];

	/** 同次调用附带的用途说明，原文不参与翻译 */
	description?: string;

	/** 是否需要标注「Agent 说明」 */
	agent?: true;

	/** 已脱敏的单行命令预览，最多 240 个 UTF-16 码元 */
	preview: string;

	/** 是否可按需读取长命令或多行命令 */
	expandable?: boolean;

	/** 来源是否明确报告命令原文已被截断 */
	incomplete?: boolean;
}

/** 主机遮盖后的命令活动，生成列表摘要时无需加载证据 */
type TCommandRow = Pick<IEntity, "kind" | "title" | "attributes">;

/** 一条简单命令及其与前一步的关系 */
interface IStep {
	/** 前置连接符，首条为空，换行按顺序执行处理 */
	operator: TOperator;

	/** 已去除外围引号的程序名和参数 */
	words: string[];
}

/**
 * 只读取本次调用提供的结构化参数
 * @param row 已脱敏的活动
 */
function parameters(row: TCommandRow) {
	const value = row.attributes?.input ?? row.attributes?.arguments;
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 从命令执行项或已知终端工具的请求中读取脱敏原文
 * @param row 已经宿主遮盖的活动，展开原文时应传入详情中的实体
 * @returns 保留换行的命令，没有可确认的命令字段则省略
 */
export function commandText(row: TCommandRow): string | undefined {
	const a = row.attributes;
	if (!a || a.masked === true) return;

	// 回执可沿用调用的轨道，权限项也可能携带命令，均不代表发起了新的执行请求
	if (row.kind !== "command") {
		if (row.kind !== "tool" && row.kind !== "copilot.toolCall") return;
		const tool = a.toolId ?? a.toolName ?? row.title;
		if (a.track !== "command" && (typeof tool !== "string" ||
			!/^(?:functions\.)?(?:bash|powershell|shell|shell_command|exec|exec_command|run_in_terminal|execute_command)$/i.test(tool))) return;
	}

	// Copilot SDK 的顶层命令可能是展示版本，优先读取同次请求的 arguments
	// Codex 调用在 input.cmd 中记录脚本，工作台终端卡片则以原始命令为准
	const args = parameters(row);
	const value = a.arguments != null && a.input == null ? args?.command ?? args?.cmd ?? a.command :
		a.command ?? args?.cmd ?? args?.command;
	return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * 将列表文本压成单行，截短时保留完整的代理对
 * @param text 已脱敏的原文或说明
 * @param limit 允许展示的 UTF-16 码元数
 */
function shorten(text: string, limit: number) {
	// 只清理不可见的控制字符，保留引号内连续的空格
	const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim();
	return line.length > limit ? line.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…" : line;
}

/**
 * 识别引号外的简单连接符，不展开变量、替换或执行脚本
 * @param script 待概括的脚本
 * @returns 按原顺序排列的步骤，语法超出支持范围时放弃整段解析
 */
function steps(script: string): IStep[] | undefined {
	const result: IStep[] = [];
	let words: string[] = [], word = "", quote = "", operator: TOperator = "";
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
		result.push({ operator, words });
		words = [];
		operator = ch === "&" ? "&&" : ch === "|" ? next === "|" ? "||" : "|" : ";";
		if (operator.length === 2) i++;
	}
	return !quote && result.length ? result : undefined;
}

/**
 * 从 Windows 或 POSIX 路径中取出最后一个组件
 * @param value 路径或可执行程序名
 */
function basename(value: string) {
	return value.split(/[\\/]/).at(-1) || value;
}

/**
 * 区分按名称列文件与按内容搜索，保留查找目录、模式和可确认的筛选条件
 * @param program 搜索工具名
 * @param args 不含程序名的参数
 * @param pipe 是否在上一步的输出里搜索
 */
function search(program: string, args: string[], pipe: boolean): TAction | undefined {
	let files = false, lines = false, glob = "", pattern = "", path = "", end = false;
	const powershell = program === "select-string";

	// rg 的 -r 和 -E 后接替换文本和编码，不能按 grep 的递归及正则开关跳过
	for (let i = 0; i < args.length; i++) {
		const value = args[i]!;
		const flag = powershell ? value.toLowerCase() : value;
		if (!end && flag.startsWith("-")) {
			if (flag === "--") end = true;
			else if (program === "rg" && flag === "--files") files = true;
			else if (program === "rg" && (flag === "-g" || flag === "--glob") && !glob && args[i + 1]) glob = args[++i]!;
			else if (powershell && (flag === "-path" || flag === "-literalpath") && !path && args[i + 1]) path = args[++i]!;
			else if (flag === (powershell ? "-pattern" : "-e") && !pattern && args[i + 1]) pattern = args[++i]!;
			else if (!powershell && flag === "--line-number") lines = true;
			else if (program === "rg" && /^-[nFiS]+$/.test(flag) || program === "grep" && /^-[nrRFiE]+$/.test(flag)) lines ||= flag.includes("n");
			else if (powershell || !["--hidden", "--no-heading", "--fixed-strings", "--ignore-case", "--smart-case"].includes(flag)) return;
		} else if (!files && !pattern) pattern = value;
		else if (!path) path = value;
		else return;
	}

	// 文件名包含匹配仅适用于两端为星号的普通字面量，其余保留原始 glob
	if (pipe && (files || path)) return;
	if (files && !pattern) {
		const contains = /^\*([^*?{}[\]\\/]+)\*$/.exec(glob)?.[1];
		if (contains) return { kind: "contains", path: path || undefined, pattern: contains };
		return { kind: "files", path: path || undefined, pattern: glob || undefined };
	}
	if (files || !pattern) return;
	return { kind: "search", pattern, path: path || undefined, pipe, glob: glob || undefined, lines };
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
	if (sub === "status") return { kind: "gitStatus", target };
	if (sub === "log") return { kind: "gitLog", target };
	if (sub === "show") return { kind: "gitShow", target };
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
 * 提取常见读取工具的单个文件参数
 * @param program 小写程序名
 * @param args 文件参数和读取选项
 */
function readTarget(program: string, args: string[]) {
	if (program === "cat" && args.length === 1 && !args[0]!.startsWith("-")) return args[0];
	if (program !== "get-content") return;
	let path: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const value = args[i]!;
		if (/^-(?:literalpath|path)$/i.test(value) && args[i + 1] && !path) continue;
		if (/^-encoding$/i.test(value) && args[i + 1]) i++;
		else if (path || value.startsWith("-")) return;
		else path = value;
	}
	return path;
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
	if (file) return { kind: "readFrom", file, start: skip + 1, count: first };
	return { kind: "select", skip, count: first };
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
	if (file) return { kind: "read", file: basename(file) };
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
		const options = args.filter(arg => /^-[a-z]+$/i.test(arg)).join("");
		const hidden = program === "ls" ? /[aA]/.test(options) || args.includes("--all") : args.some(arg => /^-Force$/i.test(arg));
		const detail = program === "ls" && options.includes("l");
		return { kind: "list", path: target, hidden, detail };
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

/**
 * 识别终端外壳后拆分命令，超长脚本只提供原文，避免索引时处理无界输入
 * @param command 经过遮盖的完整执行请求
 */
function scriptSteps(command: string) {
	if (command.length > 8192) return;

	// Codex 将启动参数连成一行，Windows 的程序路径可含未加引号的空格，只解开一层脚本外壳
	const wrapper = /^(?:"[^"]*[\\/]|[a-z]:\\(?:[\w .-]+\\)+|[^\s"]*[\\/])?(?:pwsh|powershell|bash|sh)(?:\.exe)?"?\s+(?:-(?:noprofile|nologo|noninteractive)\s+)*-(?:command|lc|c)\s+([\s\S]+)$/i.exec(command);
	let script = wrapper?.[1] ?? command;
	if (wrapper && /^["']/.test(script)) {
		const quoted = steps(script);
		if (quoted?.length !== 1 || quoted[0]!.words.length !== 1) return;
		script = quoted[0]!.words[0]!;
	}
	return steps(script);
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
 * 按执行条件记录已识别的动作，任何必要步骤无法解释时放弃整条语义推断
 * @param commands 依次执行的命令和管道
 */
function summarize(commands: IStep[]): ICommandStep[] | undefined {
	const result: ICommandStep[] = [];
	for (const { operator, words } of commands) {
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
			const parsed = selected || (["rg", "grep", "select-string"].includes(program) ? search(program, args, pipe) : !pipe && action(program, args));
			if (!parsed) return;
			result.push({ operator, action: compact(parsed) });
		}
	}
	return result;
}

/**
 * 在宿主完成字段遮盖、尚未截短列表属性时生成命令摘要
 * @param row 已脱敏的命令活动
 * @returns 请求用途与原文预览，非命令活动或缺少请求原文时省略
 */
export function commandSummary(row: TCommandRow): ICommandSummary | undefined {
	const raw = commandText(row);
	if (!raw) return;
	const command = raw.trim();
	const input = parameters(row);
	const preview = shorten(raw, 240);
	const expandable = raw.length > 240 || /[\r\n]/.test(raw);
	const incomplete = row.attributes?.commandTruncated === true || input?.commandTruncated === true;
	const fields = { preview, expandable: expandable || undefined, incomplete: incomplete || undefined };

	// 界面省略不影响解析，来源命令已截断或内容被遮盖时不可猜测后续操作
	if (incomplete || command.includes("〔内容已遮盖〕")) return { ...fields, steps: [{ operator: "", action: { kind: "run" } }] };
	const parts = scriptSteps(command);
	const parsed = parts && summarize(parts);
	if (parsed) return { ...fields, steps: parsed };

	// 只信任同一请求参数里的说明，权限摘要、终端卡片文案及编辑版本都不能替代 Agent 的原意
	const description = input?.description;
	if (row.attributes?.inputSource !== "工作台卡片" && (input?.cmd ?? input?.command) === raw &&
		typeof description === "string" && description.trim() && !description.includes("〔内容已遮盖〕")) {
		return { ...fields, steps: [], description: shorten(description, 200), agent: true };
	}

	// 脚本内容未知时只描述启动动作，组合命令不省略未能解释的步骤
	if (parts?.length === 1) {
		const [name, option, path] = parts[0]!.words;
		if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(basename(name!)) && option?.toLowerCase() === "-file" && path) {
			const file = shorten(basename(path), 120);
			return { ...fields, steps: [{ operator: "", action: { kind: "powershell", file } }] };
		}
	}
	const kind = !parts || parts.length > 1 ? "partial" : "run";
	return { ...fields, steps: [{ operator: "", action: { kind } }] };
}
