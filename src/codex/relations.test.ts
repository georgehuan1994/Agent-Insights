import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { relate, type IRelation } from "./relations.js";
import { readSnapshot } from "./rollout.js";

const thread = "00000000-0000-0000-0000-000000000001";

/**
 * 合成一个轮次事件
 * @param type 轮次或条目事件的类型，如 `task_started`、`item_completed`
 * @param turn 所属轮次
 * @param item 可选的可见条目
 */
function event(type: string, turn = "T", item?: object): object {
	return { type: "event_msg", payload: { type, turn_id: turn, item } };
}

/**
 * 构造带有输入来源标记的候选用户消息
 * @param text 输入文本
 * @param kind 内容来源标记，用户输入如 `user.text`，环境信息如 `environments.environment_context`
 * @param turn 来源轮次
 */
function input(text: string, kind = "user.text", turn = "T"): object {
	return { type: "response_item", payload: {
		type: "message", role: "user", content: [{ type: "input_text", text }],
		internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: [kind] },
	} };
}

/**
 * 构造带有调用 ID 的工具调用或返回记录
 * @param type 工具调用或返回的类型，如 `custom_tool_call`、`custom_tool_call_output`
 * @param key 调用与返回共用的 ID，如 `call_demo01`
 */
function tool(type: string, key: string): object {
	return { type: "response_item", payload: { type, call_id: key } };
}

/**
 * 写入合成会话并返回解析得到的回放关联记录
 * @param t 测试上下文
 * @param records 会话首行之后的记录
 * @param boundary 子线程本地记录的起始序号，如 `5` 表示从第 6 行开始
 */
function replay(t: TestContext, records: object[], boundary?: number): IRelation[] {
	const dir = mkdtempSync(join(tmpdir(), "insights-relations-"));

	/** 清理当前测试创建的临时目录 */
	function cleanup(): void {
		rmSync(dir, { force: true, recursive: true });
	}

	t.after(cleanup);
	const path = join(dir, "rollout-2026-01-01T00-00-00-" + thread + ".jsonl");

	// 为首行和事件连续编号，使继承起点与物理行号可以相互核对
	const header = { type: "session_meta", payload: { id: thread, subagent_history_start_ordinal: boundary } };
	const raw: string[] = [];
	for (const record of [header, ...records]) raw.push(JSON.stringify({ ordinal: raw.length, ...record }));
	writeFileSync(path, raw.join("\n") + "\n");
	return relate({ role: "main", label: "A", path, file: readSnapshot(path).file, raw });
}

/**
 * 提取各回放条目的主行号和关联行号
 * @param relations 同文件回放条目
 */
function lines(relations: IRelation[]): number[][] {
	const positions: number[][] = [];
	for (const { primary, links } of relations) {
		const group = [primary.line];
		for (const link of links) group.push(link.line);
		positions.push(group);
	}
	return positions;
}

const start = event("task_started");
const finish = event("task_complete");
const user = event("item_completed", "T", { type: "UserMessage", content: [{ type: "text", text: "示例" }] });
const agent = event("item_completed", "T", { type: "AgentMessage", id: "answer" });
const answer = { type: "response_item", payload: { type: "message", role: "assistant", id: "answer" } };
const compact = { type: "compacted", payload: {} };
const completed = event("item_completed", "T", { type: "ContextCompaction" });

/**
 * 验证用户输入与助手消息各自的配对条件
 * @param t 测试上下文
 */
function messages(t: TestContext): void {
	// 用户输入紧邻界面记录，助手消息与界面记录之间则插入用量统计
	const relations = replay(t, [start, input("示例"), user, agent, { type: "token_usage_record", payload: {} },
		answer, event("item_completed", "T", { type: "Reasoning" }), finish]);
	assert.deepEqual(lines(relations), [[2], [4, 3], [5, 7], [9]]);
	assert.doesNotMatch(JSON.stringify(relations), /示例/);

	// 依次引入环境文本、内容不符、轮次不符、物理行不相邻和重复消息 ID
	const ambiguous = replay(t, [start, input("示例", "environments.environment_context"), user,
		input("其他"), user, input("示例", "user.text", "elsewhere"), user,
		input("示例"), { type: "world_state", payload: {} }, user, agent, answer, answer]);
	assert.deepEqual(lines(ambiguous), [[2], [4], [6], [8], [11], [12]]);
}

/**
 * 验证并发工具调用、独立命令和未配对返回的行号归属
 * @param t 测试上下文
 */
function tools(t: TestContext): void {
	// 交错写入两个协议的调用、独立命令和多条返回，再把最后一条返回放到下一轮
	const relations = replay(t, [start, tool("custom_tool_call", "a"), tool("function_call", "b"),
		event("item_completed", "T", { type: "CommandExecution" }), tool("function_call_output", "b"),
		tool("custom_tool_call_output", "a"), tool("custom_tool_call_output", "a"),
		tool("function_call_output", "absent"), tool("function_call", "other"), finish,
		event("task_started", "next"), tool("function_call_output", "other"), event("turn_aborted", "next")]);
	assert.deepEqual(lines(relations), [[2], [3, 7, 8], [4, 6], [5], [9], [10], [11], [12], [13], [14]]);
	assert.equal(relations.at(-2)?.turn, "next");
}

/**
 * 验证有歧义的调用和返回各自保留为独立条目
 * @param t 测试上下文
 */
function ambiguousTools(t: TestContext): void {
	const call = tool("function_call", "same");
	const result = tool("function_call_output", "same");
	const next = event("task_started", "next");

	// 分别覆盖跨轮返回、调用前已有同键返回和同键调用重复三种歧义
	assert.deepEqual(lines(replay(t, [start, call, result, finish, next, result])), [[2], [3], [4], [5], [6], [7]]);
	assert.deepEqual(lines(replay(t, [start, result, call, result])), [[2], [3], [4], [5]]);
	assert.deepEqual(lines(replay(t, [start, call, call, result])), [[2], [3], [4], [5]]);
}

/**
 * 验证继承记录的排除范围和上下文压缩记录的配对条件
 * @param t 测试上下文
 */
function boundaries(t: TestContext): void {
	// 继承边界排除前一轮，同一轮的压缩记录允许被上下文事件隔开
	const local = replay(t, [start, input("示例"), user, finish, start, compact,
		{ type: "turn_context", payload: { turn_id: "T" } }, completed, finish], 5);
	assert.deepEqual(lines(local), [[6], [9, 7], [10]]);

	// 同轮出现两条压缩记录时，完成条目无法确定唯一来源
	assert.deepEqual(lines(replay(t, [start, compact, compact, completed])), [[2], [5]]);
}

void test("relate 配对 user.text 和 assistant 消息，排除环境、跨轮和重复 ID", messages);
void test("relate 支持乱序工具与多输出候选，保留独立 CommandExecution 和孤立返回", tools);
void test("relate 遇到跨轮、逆序返回或重复调用时不截取部分候选配对", ambiguousTools);
void test("relate 排除子代理继承前缀，只关联同轮唯一的 ContextCompaction", boundaries);
