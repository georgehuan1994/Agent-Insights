import type { ICommandAnalysis } from "./commands.js";

/** 可以跨产品查询的动作与插件专用扩展动作 */
export type TAction = "file.read" | "file.write" | "file.edit" | "file.delete" | "file.move" | "file.list" | "file.search"
	| "text.search" | "command.run" | "agent.delegate" | "web.search" | "web.fetch" | "tool.call" | `plugin.${string}.${string}`;

/** 动作引用的资源，区分目标线索与观察到的访问 */
export interface IResourceTarget {
	/** 资源类别 */
	kind: "file" | "directory" | "uri" | "pattern" | "other";

	/** 日志原始值，不按查看者机器解析相对路径 */
	value: string;

	/** 来源确认的相对路径基准 */
	base?: string;

	/** 目标来自参数、静态解析、提示或实际观察 */
	basis: "argument" | "static" | "hint" | "observed";

	/** 已确认关联的资源 ID */
	artifact?: string;

	/** 请求或返回的范围，具体含义由所属事实决定 */
	range?: {
		/** 起始行号，从 1 开始 */
		firstLine: number;

		/** 行数或所请求的行数上限 */
		lineCount?: number;
	};
}

/** 单个事实上的业务动作，各阶段独立保存原始输入 */
export interface IAction {
	/** 标准动作或带有插件命名空间的扩展动作 */
	kind: TAction;

	/** 来源工具原名 */
	nativeName?: string;

	/** 按原顺序保存的目标 */
	targets?: IResourceTarget[];

	/** 搜索表达式 */
	pattern?: string;

	/** 文件范围过滤器 */
	glob?: string;

	/** 可独立检索的原始输入 */
	input?: string;

	/** 明确取得的命令参数 */
	command?: {
		/** 原始命令的静态解释，范围以 raw 的 UTF-16 下标表示 */
		analysis?: ICommandAnalysis;

		/** 命令原文 */
		raw: string;

		/** 是否已被原始记录截断，截断片段不可视为完整命令 */
		truncated?: boolean;

		/** 已知的命令解释器名称 */
		shell?: string;

		/** 来源工作目录 */
		cwd?: string;

		/** 原生参数数组 */
		argv?: string[];
	};

	/** 封装脚本，不能据此断言内部命令已经执行 */
	script?: {
		/** 脚本原文 */
		raw: string;

		/** 来源声明的语言 */
		language?: string;
	};

	/** 独立保留各方给出的用途说明 */
	purposes?: {
		/** 原话来源 */
		source: "agent" | "user" | "host" | "runtime";

		/** 用途描述、目标、权限理由或展示说明 */
		role: "description" | "goal" | "justification" | "display";

		/** 未翻译的原始说明 */
		text: string;
	}[];
}
