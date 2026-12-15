import { basename } from "node:path";
import { buildClaudeReplay } from "../claude/replay.js";
import { scanClaude } from "../claude/source.js";
import { ReadFailure } from "../codex/rollout.js";
import { iterateLocalSession, scanRollouts, type ISourceFile } from "../codex/source.js";
import { buildReplay, type IEntry, type IOrigin, type IRecordLine, type IReplay } from "../replay/model.js";

type TBackend = "claude" | "codex";
type TMatches = Map<string, INativeMatch[]>;

export interface INativeMatch {
	/** 原生标识，仅在已验证的会话范围内比较 */
	id: string;
	/** 区分工具、助手消息和文件变更的键空间 */
	kind: "tool" | "message" | "change";
	/** 已配对并完成脱敏的原生回放条目 */
	item: IEntry;
	/** 该条目所在的原生文件 */
	source: IOrigin;
	/** 原生声明的工具名称 */
	name?: string;
	/** 仅供对照的文件路径，永不打开 */
	paths: string[];
	/** 仅在单一工具返回明确提供时保留结构化补丁 */
	patch?: unknown[];
}

/**
 * 历史指针只作为文件名校验，绝不用于拼接或读取文件
 * @param paths 可信目录按会话 ID 枚举的文件
 * @param transcripts UED 的历史路径提示
 */
function unique(paths: string[], transcripts: string[]): string | undefined {
	const path = paths[0];
	if (!path) return;
	if (paths.length !== 1) throw new ReadFailure("identity-conflict");
	for (const hint of transcripts) {
		if (basename(hint.replaceAll("\\", "/"), ".zst") !== basename(path, ".zst")) {
			throw new ReadFailure("identity-conflict");
		}
	}
	return path;
}

/**
 * 由原生目录和记录身份确认来源，不能按 UED 记录中的任意路径跳转
 * @param backend 宿主连接的原生后端
 * @param session 当前证据明确指向的会话 ID
 * @param sessions 本地 Codex 会话目录
 * @param claudeHome 已配置的 Claude Code 根目录
 * @param transcripts 同后端、同会话的历史路径提示
 * @param stamps 参与本次快照的原生文件版本
 */
export function readNative(backend: TBackend, session: string, sessions: string, claudeHome: string | undefined,
	transcripts: string[], stamps: Map<string, string>): IReplay | undefined {
	if (backend === "claude") {
		if (!claudeHome) return;
		const paths: string[] = [];
		for (const file of scanClaude(claudeHome)) if (!file.agentId && file.id === session) paths.push(file.path);
		const path = unique(paths, transcripts);
		return path ? buildClaudeReplay(claudeHome, session, path, stamps) : undefined;
	}
	const path = unique(scanRollouts(sessions).threads.get(session) ?? [], transcripts);
	if (!path) return;
	/** 原生层已验证历史引用，只读到目标文件为止，避免带入其他线程的子代理 */
	function* sources(): Generator<ISourceFile> {
		for (const source of iterateLocalSession(path!, sessions)) {
			const { file } = source;
			if (source.path === path && (file.thread !== session || file.session && file.session !== session)) {
				throw new ReadFailure("identity-conflict");
			}
			if (!source.stamp) throw new ReadFailure("changed");
			stamps.set(source.path, source.stamp);
			yield source;
			source.raw.length = 0;
			if (source.path === path) break;
		}
	}
	try {
		return buildReplay(sources());
	} catch (error) {
		// 同一个物理文件 ID 也可能出现在不同逻辑线程的文件名中
		if (error instanceof ReadFailure && error.message === "duplicate-rollout") throw new ReadFailure("identity-conflict");
		throw error;
	}
}

/**
 * 只解析当前条目所属的原生行，不把补充的宿主投影当作原生事件
 * @param line 原生回放引用
 * @param source 当前轮次的文件
 */
function record(line: IRecordLine, source: IOrigin): Record<string, unknown> {
	if (!line.raw || line.projected || (line.source && line.source !== source.label)
		|| line.line < source.first || line.line > source.last) return {};
	return JSON.parse(line.raw);
}

/**
 * 读取已脱敏记录的预期对象字段
 * @param value 待检查的字段
 */
function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 仅在协议标识完整且未被遮盖时建立索引
 * @param value 原生消息、调用或执行 ID
 */
function identifier(value: unknown): string | undefined {
	return typeof value === "string" && /^[\w.:~-]{1,256}$/.test(value) ? value : undefined;
}

/**
 * 使用原生层校验的分块和关联回执，子流必须同时符合外层和子代理身份
 * @param item 已验证的原生工具条目
 * @param source 分块所在文件
 * @param session 目标主会话 ID
 * @param standalone 是否通过子代理入口单独打开
 */
function claude(item: IEntry, source: IOrigin, session: string, standalone = false): INativeMatch | undefined {
	const [line, result] = item.lines;
	if (item.kind !== "function_call" || line?.block === undefined) return;
	const row = record(line, source);
	// 直接打开子流时原生页不会显示子代理标签，仍需校验该文件中的 agentId
	const agent = source.agent || standalone ? source.thread : undefined;
	if (row.type !== "assistant" || row.sessionId !== session || row.agentId !== agent
		|| !agent && source.thread !== session) return;
	const blocks = fields(row.message).content;
	if (!Array.isArray(blocks)) return;
	const use = blocks[line.block];
	const id = identifier(use?.id);
	if (!id || use.type !== "tool_use") return;
	const path = use.input?.file_path;
	const match: INativeMatch = { kind: "tool", id, source, item, name: typeof use.name === "string" ? use.name : undefined,
		paths: typeof path === "string" && path !== "〔内容已遮盖〕" ? [path] : [] };
	if (!result || result.block === undefined || !match.paths.length) return match;
	const output = record(result, source);
	if (output.type !== "user" || output.sessionId !== session || output.agentId !== agent) return match;
	const parts = fields(output.message).content;
	if (!Array.isArray(parts) || parts[result.block]?.tool_use_id !== id || parts[result.block].type !== "tool_result") return match;
	// 同一物理行出现多个返回时，行级 toolUseResult 无法唯一分配
	let count = 0;
	for (const part of parts) if (part?.type === "tool_result") count++;
	const patch = fields(output.toolUseResult).structuredPatch;
	if (count === 1 && Array.isArray(patch)) match.patch = patch;
	return match;
}

/**
 * 区分模型调用 ID 与具体执行条目，文件变更单独记录所有路径
 * @param item Codex 原生回放条目
 * @param source 原生轮次的来源
 */
function codex(item: IEntry, source: IOrigin): INativeMatch | undefined {
	const call = item.kind === "function_call" || item.kind === "custom_tool_call";
	if (!call && !["AgentMessage", "CommandExecution", "McpToolCall", "FileChange"].includes(item.kind)) return;
	for (const line of item.lines) {
		const row = record(line, source);
		const data = fields(row.payload);
		if (data.thread_id && data.thread_id !== source.thread) continue;
		if (call && row.type === "response_item" && data.type === item.kind) {
			const id = identifier(data.call_id);
			if (id) return { kind: "tool", id, source, item, paths: [] };
		}
		const event = fields(data.item);
		const id = identifier(event.id);
		if (!id || row.type !== "event_msg" || data.type !== "item_completed" || event.type !== item.kind) continue;
		if (item.kind === "FileChange") {
			return { kind: "change", id, source, item, paths: Object.keys(fields(event.changes)) };
		}
		return { kind: item.kind === "AgentMessage" ? "message" : "tool", id, source, item, paths: [] };
	}
}

/**
 * 同键不同轮或不同来源须保留为多项候选
 * @param index 当前索引
 * @param match 待添加的单条原生证据
 */
function append(index: TMatches, match: INativeMatch): void {
	const key = match.kind + ":" + match.id;
	const entries = index.get(key) ?? [];
	entries.push(match);
	index.set(key, entries);
}

/**
 * 为一个已校验会话建立关联索引，仅使用回放已允许公开的原生行
 * @param replay 原生快照，尚未清除行原文
 * @param backend 与原生快照对应的后端
 * @param session 目标会话 ID
 */
export function nativeIndex(replay: IReplay, backend: TBackend, session: string): TMatches {
	const index: TMatches = new Map();
	const sources = new Map<string, IOrigin>();
	for (const source of replay.files) sources.set(source.label, source);
	for (const round of replay.rounds) {
		const source = sources.get(round.source);
		if (!source || backend === "codex" && source.thread !== session) continue;
		const local: TMatches = new Map();
		for (const item of round.entries) {
			const match = backend === "claude" ? claude(item, source, session, replay.standaloneAgent) : codex(item, source);
			if (match) append(local, match);
		}
		for (const entries of local.values()) {
			// 仅合并同轮、同键且一对一的调用和命令，不用时序邻近关系弥补缺失的键
			const [a, b] = entries;
			if (a && b && entries.length === 2 && backend === "codex") {
				const [command, call] = a.item.kind === "CommandExecution" ? [a, b] : [b, a];
				if (command.item.kind === "CommandExecution" && call.item.kind === "function_call") {
					append(index, command);
					continue;
				}
			}
			for (const match of entries) append(index, match);
		}
	}
	return index;
}
