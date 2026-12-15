import { isCall, localStart } from "../codex/reconstruct.js";
import { relate, type Relation } from "../codex/relations.js";
import type { Evidence } from "../codex/rollout.js";
import type { SourceFile } from "../codex/source.js";

export interface RecordLine {
	/** 在未压缩文件中的物理行号 */
	line: number;
	/** 记录序号，不能单独作为跨文件定位键 */
	ordinal?: number;
	/** 行首在解压后原始字节流中的位置 */
	offset: number;
	/** 记录切换标签 */
	label: string;
	/** 单行原文或已遮盖的等结构 JSON */
	raw: string;
	/** 有被遮盖的字段，禁止标为逐字原文 */
	masked: boolean;
}

export interface Entry {
	/** 由来源和主记录行号生成的页面定位键 */
	key: string;
	/** Stage 1 的事件分类 */
	kind: string;
	/** 列表中的动作或角色 */
	title: string;
	/** 可见消息全文或执行摘要 */
	text: string;
	/** 主记录在源文件中的时间 */
	time?: number;
	/** 原始条目提供的执行时长，单位毫秒 */
	duration?: number;
	/** 执行状态或工具返回的可用性 */
	status?: string;
	/** 子代理线程 ID，只有文件存在时可进入 */
	peer?: string;
	/** 选中项对应的来源行 */
	lines: RecordLine[];
}

export interface Round {
	/** 原始 turn_id */
	id: string;
	/** 来源文件的页面短名 */
	source: string;
	/** 按主记录行号排列的事件 */
	entries: Entry[];
}

export interface Origin {
	/** 当前页面内的文件短名 */
	label: string;
	/** 绝对路径 */
	path: string;
	/** 首行确定的线程 */
	thread: string;
	/** 子代理路径，主分支为空 */
	agent?: string;
	/** 排除继承前缀后的首行 */
	first: number;
	/** 当前分支采纳的最后一行 */
	last: number;
}

export interface Replay {
	/** 主线程及直接子代理的文件目录 */
	files: Origin[];
	/** 只包含可查看的消息与执行记录 */
	rounds: Round[];
	/** 生成时间，毫秒 */
	created: number;
	/** 选取的客户端版本 */
	version: string;
}

const restricted = /^(?:encrypted_content|raw_content|base_instructions|developer_instructions|creator_(?:user|account)_id|authorization|api[_-]?key|access_token|refresh_token|cookie|password)$/i;
const embedded = /(?:<\|(?:im_start|channel)\|>|<system-reminder>|"role"\s*:\s*"(?:system|developer)"|-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk|ghp|gho|github_pat)[-_][\w-]{24,}|Bearer\s+[\w.-]{20,}|(?:api[_-]?key|password|access_token)\s*[:=]\s*["']?[a-z0-9._-]{16,})/i;
const hidden = "〔内容已遮盖〕";

/**
 * 工具返回也可能包含转义过的嵌套记录，避免再次暴露内部上下文或凭据
 * @param text 需要检查的字符串
 */
function privateText(text: string): boolean {
	const normalized = text.replaceAll("\\\"", "\"");
	return embedded.test(normalized)
		|| /"(?:base_instructions|developer_instructions|creator_user_id|raw_content|encrypted_content)"\s*:\s*(?:"|\[|\{)/i.test(normalized)
		|| /data:image\/[\w+.-]+;base64,/i.test(text);
}

/**
 * 仅在需要遮盖时改写记录，保留其余行的空白、键顺序、转义和原始数字精度
 * @param source 已校验的单文件快照
 * @param row 物理来源行
 * @param label 对照标签
 */
function lineOf(source: SourceFile, row: Evidence, label: string): RecordLine {
	const raw = source.raw[row.line - 1];
	if (!raw) throw new Error("来源行缺失");
	const record = JSON.parse(raw);
	let masked = false;
	// 压缩包内可能嵌入整个上下文，不能把这段历史复制到页面
	if (row.kind === "compacted") {
		const data = record.payload;
		record.payload = { window_number: data.window_number, compaction_response_id: data.compaction_response_id,
			replacement_history: hidden };
		masked = true;
	}
	/**
	 * 在序列化之前移除受保护的值，包括工具输出中嵌入的凭据
	 * @param key 当前字段名
	 * @param value 当前字段值
	 */
	function redact(key: string, value: unknown): unknown {
		if (value != null && (restricted.test(key) || (typeof value === "string" && privateText(value)))) {
			masked = true;
			return hidden;
		}
		return value;
	}
	const cleaned = JSON.stringify(record, redact);
	return { line: row.line, ordinal: row.ordinal, offset: source.file.rows[row.line - 2]?.end ?? 0,
		label, raw: masked ? cleaned : raw, masked };
}

/**
 * 只展示可见的文本分段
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
 * 从工具入参提取简短提示，完整入参留给右侧检查器
 * @param value 已通过遮盖处理的参数或脚本
 */
function preview(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.trim();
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
	return text.replace(/^\/\/ @exec:.*\n/, "").replace(/\s+/g, " ").slice(0, 230);
}

/**
 * 汇集可切换证据，不把物理相邻的命令当作调用结果
 * @param source 当前来源
 * @param relation 已校验的同轮关系
 */
function entriesFor(source: SourceFile, relation: Relation): Entry {
	const { primary: row, links } = relation;
	const kind = row.kind;
	const message = kind === "UserMessage" || kind === "AgentMessage";
	const linked = isCall(row);
	const label = message ? "事件" : linked ? "调用" : kind.endsWith("_output") ? "返回" : "事件";
	const primary = lineOf(source, row, label);
	const lines = [primary];
	for (const link of links) {
		const tab = message ? "消息" : linked ? (links.length > 1 ? "候选返回" : "返回") : "压缩记录";
		lines.push(lineOf(source, link, tab));
	}
	if (message && lines.length === 2) lines.reverse();
	const p = JSON.parse(primary.raw).payload;
	const it = p.item ?? {};
	const duration = row.duration ?? (row.finish && row.start && row.finish >= row.start ? row.finish - row.start : undefined);
	const entry: Entry = { key: source.label + "-" + row.line, kind, title: kind, text: "", lines,
		time: row.time, duration, peer: row.peer };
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
 * 建立只供本地使用的快照，禁止把完整文件缓存带入页面
 * @param sources 按分支顺序加载的文件
 */
export function buildReplay(sources: Iterable<SourceFile>): Replay {
	const files: Origin[] = [];
	const rounds: Round[] = [];
	const agents = new Map<string, string>();
	let version = "";
	for (const source of sources) {
		const { file, label, path } = source;
		const group = new Map<string, Round>();
		const child = /^S\d+$/.test(label);
		if (!child && source.raw[0]) version = JSON.parse(source.raw[0]).payload.cli_version ?? "";
		files.push({ label, path, thread: file.thread, first: localStart(file) + 1, last: file.rows.length,
			agent: child ? agents.get(file.thread) ?? label : undefined });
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
