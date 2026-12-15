import { isCall, reconstruct } from "./reconstruct.js";
import type { IEvidence } from "./rollout.js";
import type { ISourceFile } from "./source.js";

export interface IRelation {
	/** 在本文件中有唯一开始记录的轮次 ID */
	turn: string;
	/** 决定左栏位置的用户可见条目或调用 */
	primary: IEvidence;
	/** 同一来源内的对应消息、返回候选或压缩记录，保留物理行号 */
	links: IEvidence[];
}

const visible = new Set([
	"UserMessage", "AgentMessage", "CommandExecution", "FileChange", "McpToolCall", "Extension",
	"CollabAgentToolCall", "ImageView", "Plan", "ContextCompaction",
	"agent_started", "agent_interacted", "agent_completed", "agent_other",
	"function_call_output", "custom_tool_call_output",
]);

/**
 * 仅在消息配对时读取原行中的正文与来源标记
 * @param source 经校验的同一份快照
 * @param event 保留物理行号的记录
 */
function payload(source: ISourceFile, event: IEvidence): Record<string, unknown> {
	const raw = source.raw[event.line - 1];
	return raw ? JSON.parse(raw).payload : {};
}

/**
 * 提取可选对象字段，忽略不符合结构的元数据
 * @param value 原始字段
 */
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 用户侧两种记录没有共同消息 ID，只接受紧邻且逐段文本相等的纯用户输入
 * @param source 原始行所在文件
 * @param response 候选的 response_item.message
 * @param kinds 每段输入的来源标记
 * @param event 紧随其后的候选条目
 */
function matchesUser(source: ISourceFile, response: Record<string, unknown>, kinds: unknown, event: IEvidence): boolean {
	const input = response.content;
	const content = object(payload(source, event).item).content;
	if (!Array.isArray(input) || !input.length || !Array.isArray(content) || !Array.isArray(kinds)
		|| content.length !== input.length || kinds.length !== input.length) return false;
	for (const [i, value] of input.entries()) {
		const part = object(value);
		const text = object(content[i]);
		if (kinds[i] !== "user.text" || part.type !== "input_text" || text.type !== "text"
			|| typeof part.text !== "string" || part.text !== text.text) return false;
	}
	return true;
}

/**
 * 重复 ID 会使同一轮中的消息失去一一对应关系
 * @param index 一种角色下的候选记录
 * @param id 消息或界面条目 ID
 * @param row 本次遇到的候选
 */
function remember(index: Map<string, IEvidence | null>, id: string, row: IEvidence): void {
	index.set(id, index.has(id) ? null : row);
}

/**
 * 用不同的证据分别匹配用户输入、助手消息和上下文压缩
 * @param source 原始文件快照
 * @param turn 当前轮次 ID
 * @param events 已排除子代理继承前缀的轮内事件
 */
function counterparts(source: ISourceFile, turn: string, events: IEvidence[]): Map<number, IEvidence> {
	const links = new Map<number, IEvidence>();
	const assistants = new Map<string, IEvidence | null>();
	const messages = new Map<string, IEvidence | null>();
	const compacted: IEvidence[] = [];
	const completed: IEvidence[] = [];
	for (const [i, row] of events.entries()) {
		if (row.kind === "compacted") compacted.push(row);
		if (row.kind === "ContextCompaction") completed.push(row);
		if (row.kind === "AgentMessage" && row.ref) remember(assistants, row.ref, row);
		if (row.kind !== "message") continue;
		const response = payload(source, row);
		const metadata = object(response.internal_chat_message_metadata_passthrough);
		if (metadata.turn_id !== undefined && metadata.turn_id !== turn) continue;
		if (response.role === "assistant" && typeof response.id === "string") {
			remember(messages, response.id, row);
		}
		const next = events[i + 1];
		// 同样的 role=user 也用于环境信息，必须核对来源和物理邻接
		if (response.role === "user" && next?.kind === "UserMessage" && next.line === row.line + 1
			&& matchesUser(source, response, metadata.content_item_kinds, next)) links.set(next.line, row);
	}
	for (const [id, item] of assistants) {
		const response = messages.get(id);
		if (item && response) links.set(item.line, response);
	}
	// 压缩前后可穿插 turn_context 等记录，没有唯一对应关系时不猜测
	const start = compacted[0];
	const finish = completed[0];
	if (compacted.length === 1 && completed.length === 1 && start && finish && start.line < finish.line) {
		links.set(finish.line, start);
	}
	return links;
}

/**
 * 恢复交错轮次的文件顺序
 * @param a 第一条关联
 * @param b 第二条关联
 */
function byLine(a: IRelation, b: IRelation): number {
	return a.primary.line - b.primary.line;
}

/**
 * 以可见事件和模型调用为入口，返回同一物理文件内的关联证据
 * @param source 主分支有效前缀或含继承边界的子代理文件
 */
export function relate(source: ISourceFile): IRelation[] {
	const run = reconstruct(source.file);
	const items: IRelation[] = [];
	for (const [turn, { start, stop, events }] of run.turns) {
		items.push({ turn, primary: start, links: [] });
		const linked = counterparts(source, turn, events);
		const returned = new Set<IEvidence>();
		for (const primary of events) {
			if (isCall(primary)) {
				const links = run.outputs.get(primary.line) ?? [];
				for (const result of links) returned.add(result);
				items.push({ turn, primary, links });
			} else if (visible.has(primary.kind) && !returned.has(primary)) {
				// 系统命令与文件变更各自保留一项，不能按位置并入附近的模型调用
				const paired = linked.get(primary.line);
				items.push({ turn, primary, links: paired ? [paired] : [] });
			}
		}
		if (stop) items.push({ turn, primary: stop, links: [] });
	}
	return items.sort(byLine);
}
