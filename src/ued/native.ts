import { basename } from "node:path";
import { buildClaudeReplay } from "../claude/replay.js";
import { scanClaude } from "../claude/source.js";
import type { TBackend } from "../shared/provider.js";
import { ReadFailure } from "../shared/node/errors.js";
import { iterateLocalSession, scanRollouts, type ISourceFile } from "../codex/source.js";
import { buildReplay } from "../codex/replay.js";
import type { TNativeEntry, TNativeOrigin, TNativeReplay, TRecordLine } from "../shared/replay.js";

/** 按事件类别和 ID 分组的原生匹配候选表，键如 `tool:call_demo01`、`message:msg_demo01` */
type TMatches = Map<string, TNativeMatch[]>;

/** 用于核对宿主事件的一条原生回放记录及其关联信息 */
interface IMatchBase {
	/** 原生记录中未加类别前缀的标识，消息如 `msg_demo01`，工具调用如 `call_demo01` */
	id: string;

	/** 已过滤敏感内容的原生回放条目 */
	item: TNativeEntry;

	/** 条目所在的原生文件及行号范围 */
	source: TNativeOrigin;
}

/** Claude Code 工具声明及能唯一分配给当前调用的返回信息 */
interface IClaudeMatch extends IMatchBase {
	/** 原生工具来自 Claude Code 的消息内容块 */
	backend: "claude";

	/** 仅索引工具调用 */
	kind: "tool";

	/** Claude Code 工具声明中的名称，如 `Edit` */
	name?: string;

	/** 仅用于比对的文件路径列表，单个路径如 `D:\Projects\demo\app.ts` */
	paths: [] | [string];

	/** 可唯一归属于本次工具返回的结构化补丁 */
	patch?: unknown[];
}

/** Codex 完成事件与响应项按对象类型分别建立索引 */
type TCodexMatch = IMatchBase & {
	/** 原生事件来自 Codex 的会话记录 */
	backend: "codex";
} & ({
	/** 模型工具调用、命令执行或助手消息 */
	kind: "tool" | "message";

	/** 这两类事件仅按标识和内容匹配 */
	paths: [];
} | {
	/** 可关联多个宿主变更批次的文件变更 */
	kind: "change";

	/** 当前变更涉及的全部文件路径，如 `D:\Projects\demo\app.ts` */
	paths: string[];
});

/** 原生候选按后端和事件类型限定可用的核对依据 */
export type TNativeMatch = IClaudeMatch | TCodexMatch;

/**
 * 选出唯一且与历史文件名提示一致的原生文件路径
 * @param paths 从可信目录按会话 ID 枚举出的文件路径
 * @param transcripts UED 的历史路径提示
 * @returns 枚举出的原生文件路径，无候选时返回 undefined，来源冲突时抛出异常
 */
function unique(paths: string[], transcripts: string[]): string | undefined {
	const path = paths[0];
	if (!path) return;

	// 同一会话枚举到多个文件时无法唯一确定来源
	if (paths.length !== 1) throw new ReadFailure("identity-conflict");

	// 历史路径只用于核对文件名，忽略压缩扩展名，绝不据此打开文件
	for (const hint of transcripts) {
		if (basename(hint.replaceAll("\\", "/"), ".zst") !== basename(path, ".zst")) {
			throw new ReadFailure("identity-conflict");
		}
	}
	return path;
}

/**
 * 按后端和会话 ID 读取原生回放
 * @param backend 宿主连接的原生后端
 * @param session 原生主会话或逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @param sessions 本地 Codex 会话目录，如 `D:\.codex\sessions`
 * @param claudeHome 可选的 Claude Code 根目录，如 `D:\.claude`
 * @param transcripts 同后端、同会话的历史路径提示，仅核对去掉 `.zst` 后的文件名
 * @param stamps 参与本次快照的原生文件版本
 * @returns 通过身份校验的回放，未配置后端或未找到文件时返回 undefined
 */
export function readNative(backend: TBackend, session: string, sessions: string, claudeHome: string | undefined,
	transcripts: string[], stamps: Map<string, string>): TNativeReplay | undefined {
	// Claude Code 从已配置的目录枚举主会话，排除独立子代理文件
	if (backend === "claude") {
		if (!claudeHome) return;
		const paths: string[] = [];
		for (const file of scanClaude(claudeHome)) if (file.kind === "main" && file.id === session) paths.push(file.path);
		const path = unique(paths, transcripts);
		return path ? buildClaudeReplay(claudeHome, session, path, stamps) : undefined;
	}

	// Codex 按逻辑线程查找候选文件，再用历史中的文件名复核
	const path = unique(scanRollouts(sessions).threads.get(session) ?? [], transcripts);
	if (!path) return;

	/** 依次提供生成目标 Codex 会话回放所需的来源文件 */
	function* sources(): Generator<ISourceFile> {
		for (const source of iterateLocalSession(path!, sessions)) {
			const { file } = source;

			// 目标文件的线程和已声明的会话标识都要与所选会话一致
			if (source.path === path && (file.thread !== session || file.session && file.session !== session)) {
				throw new ReadFailure("identity-conflict");
			}

			// 登记每个来源的版本，缺少版本时终止快照构建
			if (!source.stamp) throw new ReadFailure("changed");
			stamps.set(source.path, source.stamp);
			yield source;

			// 消费后释放原文，读到目标文件即停止，避免引入其他线程的子代理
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
 * 解析指定来源中的一行原生记录，无可用原文时返回空对象
 * @param line 原生回放引用
 * @param source 当前轮次的文件
 */
function record(line: TRecordLine, source: TNativeOrigin): Record<string, unknown> {
	// 排除宿主附加的记录以及超出当前文件或行号范围的引用
	if (!line.raw || line.projected || (line.source && line.source !== source.label)
		|| line.line < source.first || line.line > source.last) return {};
	return JSON.parse(line.raw);
}

/**
 * 将记录字段读取为对象，非对象或数组返回空对象
 * @param value 待检查的字段
 */
function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 提取格式有效的原生关联标识，无效时返回 undefined
 * @param value 原生消息、调用或执行 ID
 */
function identifier(value: unknown): string | undefined {
	return typeof value === "string" && /^[\w.:~-]{1,256}$/.test(value) ? value : undefined;
}

/**
 * 从 Claude Code 工具调用及其返回中提取关联信息
 * @param item 已验证的原生工具条目
 * @param source 分块所在文件
 * @param session 目标主会话 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @param standalone 是否通过子代理入口单独打开
 * @returns 通过会话和内容块校验的调用信息，无法确认调用身份时返回 undefined
 */
function claude(item: TNativeEntry, source: TNativeOrigin, session: string, standalone = false): IClaudeMatch | undefined {
	const [line, result] = item.lines;

	// 只有记录了原始内容块位置的工具调用可用于匹配
	if (item.kind !== "function_call" || line?.block === undefined) return;
	const row = record(line, source);

	// 直接打开子流时原生页不会显示子代理标签，仍需校验该文件中的 agentId
	const agent = source.agent || standalone ? source.thread : undefined;
	if (row.type !== "assistant" || row.sessionId !== session || row.agentId !== agent
		|| !agent && source.thread !== session) return;

	// 按原始块下标找到工具声明，避免把同一行的多个调用混在一起
	const blocks = fields(row.message).content;
	if (!Array.isArray(blocks)) return;
	const use = blocks[line.block];
	const id = identifier(use?.id);
	if (!id || use.type !== "tool_use") return;

	// 仅记录明确提供且未被遮盖的文件路径
	const path = use.input?.file_path;
	const match: IClaudeMatch = { backend: "claude", kind: "tool", id, source, item, name: typeof use.name === "string" ? use.name : undefined,
		paths: typeof path === "string" && path !== "〔内容已遮盖〕" ? [path] : [] };

	// 没有可核对的路径或返回块时，仅保留调用信息
	if (!result || result.block === undefined || !match.paths.length) return match;

	// 核对返回的会话、子代理和调用 ID，再读取补丁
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
 * 从 Codex 事件中提取工具、消息或文件变更的关联信息
 * @param item Codex 原生回放条目
 * @param source 原生轮次的来源
 * @returns 可用于关联的原生记录，没有有效标识或事件类型不匹配时返回 undefined
 */
function codex(item: TNativeEntry, source: TNativeOrigin): TCodexMatch | undefined {
	// 只索引能与宿主事件对应的模型调用和执行条目
	const call = item.kind === "function_call" || item.kind === "custom_tool_call";
	if (!call && !["AgentMessage", "CommandExecution", "McpToolCall", "FileChange"].includes(item.kind)) return;
	for (const line of item.lines) {
		const row = record(line, source);
		const data = fields(row.payload);

		// 排除其他线程的记录，模型调用直接使用 call_id
		if (data.thread_id && data.thread_id !== source.thread) continue;
		if (call && row.type === "response_item" && data.type === item.kind) {
			const id = identifier(data.call_id);
			if (id) return { backend: "codex", kind: "tool", id, source, item, paths: [] };
		}

		// 执行条目以完成事件中的对象 ID 为准
		const event = fields(data.item);
		const id = identifier(event.id);
		if (!id || row.type !== "event_msg" || data.type !== "item_completed" || event.type !== item.kind) continue;

		// 文件变更保留所有涉及的路径，供宿主逐个批次核对
		if (item.kind === "FileChange") {
			return { backend: "codex", kind: "change", id, source, item, paths: Object.keys(fields(event.changes)) };
		}
		return { backend: "codex", kind: item.kind === "AgentMessage" ? "message" : "tool", id, source, item, paths: [] };
	}
}

/**
 * 把一条原生匹配候选加入关联索引
 * @param index 当前索引
 * @param match 待添加的单条原生证据
 */
function append(index: TMatches, match: TNativeMatch): void {
	// 同一类别和标识下保留全部候选，避免后来的记录覆盖先前的记录
	const key = match.kind + ":" + match.id;
	const entries = index.get(key) ?? [];
	entries.push(match);
	index.set(key, entries);
}

/**
 * 为指定会话建立可与宿主事件比对的原生记录索引
 * @param replay 原生快照，尚未清除行原文
 * @param session 原生主会话或逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @returns 按类别与标识查找全部候选的索引，工具调用的键如 `tool:call_demo01`
 */
export function nativeIndex(replay: TNativeReplay, session: string): TMatches {
	const backend = replay.provider;
	const index: TMatches = new Map();
	const sources = new Map<string, TNativeOrigin>();

	// 通过轮次的来源简称找回原生文件
	for (const source of replay.files) {
		if (source.role === "main" || source.role === "agent" || source.role === "standalone") sources.set(source.label, source);
	}
	for (const round of replay.rounds) {
		const source = sources.get(round.source);

		// Codex 仅匹配目标线程，Claude Code 在解析条目时另行核对子代理身份
		if (!source || backend === "codex" && source.thread !== session) continue;

		// 先按轮次建立局部索引，防止跨轮合并相同 ID 的事件
		const local: TMatches = new Map();
		for (const item of round.entries) {
			if (item.origin !== "native") continue;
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

			// 其余同键记录保留为独立候选，交给后续唯一性检查
			for (const match of entries) append(index, match);
		}
	}
	return index;
}
