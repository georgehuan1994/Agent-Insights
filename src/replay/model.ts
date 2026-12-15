import type { TCodexReplay, TNativeEntry, TNativeOrigin, TNativeRound, TRecordLine } from "../shared/replay.js";
import { protectLine } from "../shared/privacy.js";
import { isCall, localStart } from "../codex/reconstruct.js";
import { relate, type IRelation } from "../codex/relations.js";
import type { TEvidence } from "../codex/rollout.js";
import type { ISourceFile } from "../codex/source.js";

/**
 * 从 Codex 文件快照读取指定行并生成带定位信息的可展示记录
 * @param source 已校验的单文件快照
 * @param row 物理来源行
 * @param label 来源记录的页签名称，如 `候选返回`
 */
function lineOf(source: ISourceFile, row: TEvidence, label: string): TRecordLine {
	const raw = source.raw[row.line - 1];
	if (!raw) throw new Error("来源行缺失");

	// 上一行的结束位置即当前行的起始偏移，文件首行从字节 0 开始
	return { sourceKind: "codex", line: row.line, ordinal: row.ordinal, offset: source.file.rows[row.line - 2]?.end ?? 0,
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
function entriesFor(source: ISourceFile, relation: IRelation): TNativeEntry {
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

	// 轮次完成记录使用总耗时，条目只有在起止时间有效时才能估算耗时
	const duration = kind === "task_complete" ? row.duration
		: row.type === "item_completed" && row.finish && row.start && row.finish >= row.start ? row.finish - row.start : undefined;
	const peer = "peer" in row ? row.peer : undefined;
	const entry: TNativeEntry = { origin: "native", key: source.label + "-" + row.line, kind, title: kind, text: "", lines,
		time: row.time, duration, peer };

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
	} else if (peer) {
		entry.title = kind === "agent_started" ? "启动子代理" : kind === "agent_completed" ? "子代理完成" : "子代理交互";
		entry.text = it.agent_path || peer;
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
export function buildReplay(sources: Iterable<ISourceFile>): TCodexReplay {
	const files: TNativeOrigin[] = [];
	const rounds: TNativeRound[] = [];
	const agents = new Map<string, string>();
	let version = "";
	for (const source of sources) {
		const { file, label, path } = source;

		// 每个来源独立分组，避免相同的轮次 ID 将不同文件的事件合并
		const group = new Map<string, TNativeRound>();

		// 加载来源时已确定主链和子代理身份，来源短名只用于展示和定位
		const origin = { label, path, thread: file.thread, first: localStart(file) + 1, last: file.rows.length };
		if (source.role === "agent") {
			files.push({ ...origin, role: "agent", agent: agents.get(file.thread) ?? label });
		} else {
			if (source.raw[0]) version = JSON.parse(source.raw[0]).payload.cli_version ?? "";
			files.push({ ...origin, role: "main" });
		}

		// 只将回放所需的条目和关联行写入快照，同时记录后续子代理文件的显示名称
		for (const relation of relate(source)) {
			const entry = entriesFor(source, relation);
			if (entry.peer && entry.text) agents.set(entry.peer, entry.text);
			let round = group.get(relation.turn);
			if (!round) {
				round = { role: "native", id: relation.turn, source: label, entries: [] };
				group.set(relation.turn, round);
				rounds.push(round);
			}
			round.entries.push(entry);
		}
	}
	return { provider: "codex", files, rounds, created: Date.now(), version };
}
