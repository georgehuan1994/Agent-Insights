import { isCall, reconstruct } from "./reconstruct.js";
import type { TEvidence } from "./rollout.js";
import type { ISourceFile } from "./source.js";

/** 回放条目与同一文件中相关记录的对应关系 */
export interface IRelation {
	/** 条目所属的轮次 ID，如 `turn_demo01` */
	turn: string;

	/** 决定条目在时间线中位置的主记录 */
	primary: TEvidence;

	/** 与主记录关联的消息、工具返回或上下文压缩记录 */
	links: TEvidence[];
}

const visible = new Set<TEvidence["kind"]>([
	"UserMessage", "AgentMessage", "CommandExecution", "FileChange", "McpToolCall", "Extension",
	"CollabAgentToolCall", "ImageView", "Plan", "ContextCompaction",
	"agent_started", "agent_interacted", "agent_completed", "agent_other",
	"function_call_output", "custom_tool_call_output",
]);

/**
 * 按事件行号读取原始记录的 payload 字段
 * @param source 经校验的同一份快照
 * @param event 保留物理行号的记录
 */
function payload(source: ISourceFile, event: TEvidence): Record<string, unknown> {
	const raw = source.raw[event.line - 1];
	return raw ? JSON.parse(raw).payload : {};
}

/**
 * 读取可选的 JSON 对象字段
 * @param value 原始字段
 * @returns 原对象，字段缺失、为数组或不是对象时返回空对象
 */
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 判断用户消息和界面条目是否表示同一次纯文本输入
 * @param source 原始行所在文件
 * @param response 候选的 response_item.message
 * @param kinds 与输入分段一一对应的来源标记列表，如 `["user.text"]`
 * @param event 紧随其后的候选条目
 */
function matchesUser(source: ISourceFile, response: Record<string, unknown>, kinds: unknown, event: TEvidence): boolean {
	const input = response.content;
	const content = object(payload(source, event).item).content;

	// 输入分段、界面文本和来源标记必须逐一对应
	if (!Array.isArray(input) || !input.length || !Array.isArray(content) || !Array.isArray(kinds)
		|| content.length !== input.length || kinds.length !== input.length) return false;

	// 两种用户记录没有共同的消息 ID，按原顺序逐段核对来源和文本
	for (const [i, value] of input.entries()) {
		const part = object(value);
		const text = object(content[i]);
		if (kinds[i] !== "user.text" || part.type !== "input_text" || text.type !== "text"
			|| typeof part.text !== "string" || part.text !== text.text) return false;
	}
	return true;
}

/**
 * 按消息 ID 登记助手消息或对应的界面条目
 * @param index 一种角色下的候选记录
 * @param id 助手消息或对应界面条目的 ID，如 `msg_demo01`
 * @param row 本次遇到的候选
 */
function remember(index: Map<string, TEvidence | null>, id: string, row: TEvidence): void {
	// 同一轮次内同类 ID 重复时标为冲突，避免关联到任意一条记录
	index.set(id, index.has(id) ? null : row);
}

/**
 * 为轮内的可见消息和上下文压缩条目查找对应的原始记录
 * @param source 原始文件快照
 * @param turn 当前轮次 ID
 * @param events 已排除子代理继承前缀的轮内事件
 * @returns 从可见条目行号到对应原始记录的映射
 */
function counterparts(source: ISourceFile, turn: string, events: TEvidence[]): Map<number, TEvidence> {
	const links = new Map<number, TEvidence>();
	const assistants = new Map<string, TEvidence | null>();
	const messages = new Map<string, TEvidence | null>();
	const compacted: TEvidence[] = [];
	const completed: TEvidence[] = [];
	for (const [i, row] of events.entries()) {
		if (row.kind === "compacted") compacted.push(row);
		if (row.kind === "ContextCompaction") completed.push(row);
		if (row.kind === "AgentMessage" && row.ref) remember(assistants, row.ref, row);
		if (row.kind !== "message") continue;

		// 消息元数据若指定了其他轮次，就不能与当前条目配对
		const response = payload(source, row);
		const metadata = object(response.internal_chat_message_metadata_passthrough);
		if (metadata.turn_id !== undefined && metadata.turn_id !== turn) continue;
		if (response.role === "assistant" && typeof response.id === "string") {
			remember(messages, response.id, row);
		}
		const next = events[i + 1];

		// 环境信息也可能使用 role=user，需核对输入来源和原始行是否相邻
		if (response.role === "user" && next?.kind === "UserMessage" && next.line === row.line + 1
			&& matchesUser(source, response, metadata.content_item_kinds, next)) links.set(next.line, row);
	}

	// 助手消息与界面条目通过双方各自唯一的消息 ID 对应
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
 * 按主记录在文件中的行号比较两条关联
 * @param a 第一条关联
 * @param b 第二条关联
 */
function byLine(a: IRelation, b: IRelation): number {
	return a.primary.line - b.primary.line;
}

/**
 * 生成单个来源文件中按行号排序的回放条目及其关联记录
 * @param source 主分支有效前缀或含继承边界的子代理文件
 */
export function relate(source: ISourceFile): IRelation[] {
	const run = reconstruct(source.file);
	const items: IRelation[] = [];
	for (const [turn, { start, stop, events }] of run.turns) {
		items.push({ turn, primary: start, links: [] });
		const linked = counterparts(source, turn, events);
		const returned = new Set<TEvidence>();
		for (const primary of events) {
			if (isCall(primary)) {
				// 将已配对的返回收进调用条目，避免在时间线上重复展示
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

	// 轮次可能交错出现，合并后按主记录行号恢复原始顺序
	return items.sort(byLine);
}
