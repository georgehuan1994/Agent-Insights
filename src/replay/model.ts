import type { TProvider } from "../shared/provider.js";
import { protectLine } from "../shared/privacy.js";
import { isCall, localStart } from "../codex/reconstruct.js";
import { relate, type IRelation } from "../codex/relations.js";
import type { IEvidence } from "../codex/rollout.js";
import type { ISourceFile } from "../codex/source.js";

/** 回放条目关联的单条记录及其在来源中的位置 */
export interface IRecordLine {
	/** 记录实际来源的短名，如 `W1`，省略时沿用当前分组的来源 */
	source?: string;

	/** 结构化文件中的记录位置，如 `data.files[2].batches[0]`，此时 `line` 表示快照内序号 */
	location?: string;

	/** 是否为日志封装或结构化数据生成的展示记录 */
	projected?: boolean;

	/** 从 1 开始的物理行号或快照内序号 */
	line: number;

	/** `message.content` 的块下标，从 0 开始，如 `A:12[1]` 指向第 12 行的第二个块 */
	block?: number;

	/** Codex 来源记录自带的 `ordinal` 序号 */
	ordinal?: number;

	/** 行首在解压后字节流中的偏移量，结构化记录使用 0 */
	offset: number;

	/** 切换关联记录时显示的页签名称，如 `调用`、`返回` */
	label: string;

	/** 单行原文或遮盖后的 JSON，按需读取时初始为空字符串 */
	raw: string;

	/** 是否有内容已被遮盖 */
	masked: boolean;
}

/** 回放时间线中的单个事件及其关联记录 */
export interface IEntry {
	/** 关联依据、冲突或证据缺口 */
	note?: string;

	/** 指向其他证据视图的应用内链接 */
	links?: {
		/** 链接的显示文字 */
		label: string;

		/** 应用内的会话或窗口路由，如 `#/ued/sessions/claude~demo01` */
		href: string;
	}[];

	/** 当前回放内唯一的条目定位键，整行如 `A-12`，内容块如 `A-12-1` */
	key: string;

	/** 回放使用的事件分类，原生工具调用如 `function_call`，宿主工具观察如 `ued_tool` */
	kind: string;

	/** 列表中的动作或角色 */
	title: string;

	/** 可见消息全文或执行摘要 */
	text: string;

	/** 主记录的时间戳，单位为毫秒 */
	time?: number;

	/** 宿主日志中不含日期的观察时间，如 `03:04:05` */
	clock?: string;

	/** 事件的执行时长，单位为毫秒 */
	duration?: number;

	/** 执行状态或工具返回的可用性，如 `exit 0`、`未见返回` */
	status?: string;

	/** 关联的代理标识，Codex 取线程 ID，如 `123e4567-e89b-12d3-a456-426614174002`，Claude Code 取代理 ID，如 `demo01` */
	peer?: string;

	/** 该条目可供切换查看的来源记录 */
	lines: IRecordLine[];
}

/** 一次对话轮次或一组宿主事件的回放条目 */
export interface IRound {
	/** 宿主按请求区间或文件分组时的标题 */
	title?: string;

	/** 宿主事件的分组类型，省略时表示原生对话轮次 */
	kind?: "load" | "resume" | "prompt" | "session" | "files" | "window";

	/**
	 * 轮次或事件分组的定位标识
	 * Codex 取轮次 ID，如 `turn_demo01`，Claude Code 取首个条目的键，如 `A-12-1`
	 * UED 窗口内的请求分组用来源短名和起始行号标识，如 `W1-12`
	 */
	id: string;

	/** 分组的默认来源短名，主分支如 `A`，窗口日志如 `W1` */
	source: string;

	/** 按展示顺序排列的事件条目 */
	entries: IEntry[];
}

/** 回放来源文件的身份和可查看的记录范围 */
export interface IOrigin {
	/**
	 * 当前页面内的来源文件短名
	 * 原生主分支如 `A`，附属子代理如 `S1`
	 * UED 窗口日志如 `W1`，结构化文件如 `F1`，宿主回放附加的原生文件如 `N2`
	 */
	label: string;

	/** 来源文件的绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;

	/**
	 * 来源所属的线程、子代理或宿主记录标识
	 * 原生线程如 `123e4567-e89b-12d3-a456-426614174000`，Claude Code 子代理如 `demo01`
	 * UED 历史记录取目录键，如 `claude~demo01`，文件变更取外层会话 ID，如 `demo01`
	 * 窗口日志取窗口标识，如 `window~20260102T030405~window-3`
	 */
	thread: string;

	/** 附属子代理的显示名称或代理路径，Claude Code 如 `Explore · demo01` */
	agent?: string;

	/** 本次回放采纳的首行行号 */
	first: number;

	/** 本次回放采纳的末行行号 */
	last: number;
}

/** 包含来源目录和事件分组的会话回放快照 */
export interface IReplay {
	/** 是否单独打开了子代理会话 */
	standaloneAgent?: boolean;

	/** 解析来源，Codex 的在线和离线快照均可省略 */
	provider?: TProvider;

	/** 本次回放涉及的来源文件列表 */
	files: IOrigin[];

	/** 按展示顺序排列的对话轮次或宿主事件分组 */
	rounds: IRound[];

	/** 快照生成时间戳，单位为毫秒 */
	created: number;

	/** 来源客户端的版本号或协议标识，Claude Code 如 `2.1.287`，UED 使用 `ACP` */
	version: string;
}

/**
 * 从 Codex 文件快照读取指定行并生成带定位信息的可展示记录
 * @param source 已校验的单文件快照
 * @param row 物理来源行
 * @param label 来源记录的页签名称，如 `候选返回`
 */
function lineOf(source: ISourceFile, row: IEvidence, label: string): IRecordLine {
	const raw = source.raw[row.line - 1];
	if (!raw) throw new Error("来源行缺失");

	// 上一行的结束位置即当前行的起始偏移，文件首行从字节 0 开始
	return { line: row.line, ordinal: row.ordinal, offset: source.file.rows[row.line - 2]?.end ?? 0,
		label, ...protectLine(raw) };
}

/**
 * 按原始顺序合并消息内容中的文本分段
 * @param value 事件条目的 content
 */
function content(value: unknown): string {
	const parts: string[] = [];
	if (Array.isArray(value)) for (const part of value) {
		if (typeof part?.text === "string") parts.push(part.text);
	}
	return parts.join("\n").trim();
}

/**
 * 从已遮盖的工具参数或脚本中提取简短预览
 * @param value 已通过遮盖处理的参数字符串或脚本，如 `{"cmd":"git status"}`
 */
function preview(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.trim();

	// 结构化参数优先展示标题、命令或查询等可读字段
	if (text.startsWith("{")) {
		try {
			const input = JSON.parse(text);
			for (const field of ["title", "task_name", "cmd", "target", "query", "message"]) {
				if (typeof input?.[field] === "string") return input[field].slice(0, 230);
			}
		} catch {
			// 以花括号开头的脚本未必是 JSON
		}
	}

	// 其他输入移除开头的执行标记，折叠空白并限制预览长度
	return text.replace(/^\/\/ @exec:.*\n/, "").replace(/\s+/g, " ").slice(0, 230);
}

/**
 * 将 Codex 主事件和已关联的来源行组装为一条时间线记录
 * @param source 当前来源
 * @param relation 已校验的同轮关系
 */
function entriesFor(source: ISourceFile, relation: IRelation): IEntry {
	const { primary: row, links } = relation;
	const kind = row.kind;
	const message = kind === "UserMessage" || kind === "AgentMessage";
	const linked = isCall(row);
	const label = message ? "事件" : linked ? "调用" : kind.endsWith("_output") ? "返回" : "事件";
	const primary = lineOf(source, row, label);
	const lines = [primary];

	// 只展示通过关联校验的记录，多条候选返回分别保留供核对
	for (const link of links) {
		const tab = message ? "消息" : linked ? (links.length > 1 ? "候选返回" : "返回") : "压缩记录";
		lines.push(lineOf(source, link, tab));
	}

	// 消息与事件一一对应时默认展示消息原文
	if (message && lines.length === 2) lines.reverse();
	const p = JSON.parse(primary.raw).payload;
	const it = p.item ?? {};

	// 优先使用记录给出的耗时，缺失时仅用顺序有效的起止时间估算
	const duration = row.duration ?? (row.finish && row.start && row.finish >= row.start ? row.finish - row.start : undefined);
	const entry: IEntry = { key: source.label + "-" + row.line, kind, title: kind, text: "", lines,
		time: row.time, duration, peer: row.peer };

	// 根据事件类型选取可见正文、工具摘要或执行状态
	if (message) {
		entry.title = kind === "UserMessage" ? "你" : "Codex";
		entry.text = content(it.content) || "非文本消息";
	} else if (linked) {
		entry.title = p.name || "工具调用";
		entry.text = preview(p.input ?? p.arguments);
		entry.status = links.length === 1 ? "已返回" : links.length ? "多条候选" : "未见返回";
	} else if (kind.endsWith("_output")) {
		entry.title = "独立返回";
		entry.text = p.call_id || "无调用 ID";
	} else if (row.peer) {
		entry.title = kind === "agent_started" ? "启动子代理" : kind === "agent_completed" ? "子代理完成" : "子代理交互";
		entry.text = it.agent_path || row.peer;
	} else if (kind === "task_started") {
		entry.title = "开始执行";
	} else if (kind === "task_complete" || kind === "turn_aborted") {
		entry.title = kind === "task_complete" ? "本轮完成" : "本轮中断";
	} else if (kind === "ContextCompaction" || kind === "compacted") {
		entry.title = "上下文压缩";
	} else {
		if (kind === "CommandExecution") {
			entry.title = "运行命令";
			entry.text = preview(Array.isArray(it.command) ? it.command.at(-1) : it.command);
			if (row.exit !== undefined) entry.status = "exit " + row.exit;
		} else if (kind === "FileChange") {
			entry.title = "文件变更";
			entry.text = Object.keys(it.changes ?? {}).join(" · ");
		} else if (kind === "McpToolCall") {
			entry.title = it.tool || "MCP 工具";
			entry.text = it.arguments?.title ?? it.server ?? "";
		} else if (kind === "Extension") {
			entry.title = it.kind ?? "扩展";
			entry.text = it.query ?? it.action?.url ?? "";
		}
		if (!entry.status && typeof it.status === "string") entry.status = it.status;
	}
	return entry;
}

/**
 * 将 Codex 会话的各分支和子代理文件转换为回放快照
 * @param sources 按分支顺序加载的文件
 */
export function buildReplay(sources: Iterable<ISourceFile>): IReplay {
	const files: IOrigin[] = [];
	const rounds: IRound[] = [];
	const agents = new Map<string, string>();
	let version = "";
	for (const source of sources) {
		const { file, label, path } = source;

		// 每个来源独立分组，避免相同的轮次 ID 将不同文件的事件合并
		const group = new Map<string, IRound>();
		const child = /^S\d+$/.test(label);

		// 版本取自主分支，文件的可见范围从继承历史之后开始
		if (!child && source.raw[0]) version = JSON.parse(source.raw[0]).payload.cli_version ?? "";
		files.push({ label, path, thread: file.thread, first: localStart(file) + 1, last: file.rows.length,
			agent: child ? agents.get(file.thread) ?? label : undefined });

		// 只将回放所需的条目和关联行写入快照，同时记录后续子代理文件的显示名称
		for (const relation of relate(source)) {
			const entry = entriesFor(source, relation);
			if (entry.peer && entry.text) agents.set(entry.peer, entry.text);
			let round = group.get(relation.turn);
			if (!round) {
				round = { id: relation.turn, source: label, entries: [] };
				group.set(relation.turn, round);
				rounds.push(round);
			}
			round.entries.push(entry);
		}
	}
	return { files, rounds, created: Date.now(), version };
}
