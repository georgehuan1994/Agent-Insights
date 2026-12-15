import assert from "node:assert/strict";
import { test } from "node:test";
import type { IEntry } from "../replay/model.js";
import { reconstructClaude } from "./events.js";
import type { IClaudeSource } from "./source.js";

/**
 * 使用合成的单文件输入，模拟含多字节字符和 CRLF 的原始偏移
 * @param rows 按物理顺序排列的测试记录
 */
function source(...rows: unknown[]): IClaudeSource {
	const raw: string[] = [];
	const offsets: number[] = [];
	let offset = 0;
	for (const row of rows) {
		const line = JSON.stringify(row);
		raw.push(line);
		offsets.push(offset);
		offset += Buffer.byteLength(line) + 2;
	}
	return { label: "A", path: "sample.jsonl", raw, offsets, thread: "sample", version: "test", stamp: "1" };
}

/**
 * 模拟公开的工具调用块
 * @param id 当前文件内的调用 ID
 * @param name 工具名称
 */
function call(id: string, name = "Read"): object {
	return { type: "tool_use", id, name, input: { file_path: "示例.ts" } };
}

/**
 * 生成同一物理行的多个内容块
 * @param uuid 当前助手记录 ID
 * @param content 按顺序写入的内容块
 */
function assistant(uuid: string, ...content: unknown[]): object {
	return { type: "assistant", uuid, message: { content } };
}

/**
 * 生成保留 user 角色的工具返回
 * @param id 结果声明的调用 ID
 * @param toolUseResult 工具实现附加的结果元数据
 */
function result(id: string, toolUseResult?: unknown): object {
	return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] }, toolUseResult };
}

/**
 * 比较顺序并检查页面定位键不会被同一行的其他块覆盖
 * @param entries 回放中的可见条目
 */
function kinds(entries: IEntry[]): string[] {
	const keys = new Set<string>();
	const values: string[] = [];
	for (const item of entries) {
		keys.add(item.key);
		values.push(item.kind);
	}
	assert.equal(keys.size, entries.length);
	return values;
}

/** 重现同一行四个并发调用各自乱序返回的样本 */
function mixedBlocks(): void {
	const sample = source(
		assistant("request", { type: "thinking", thinking: "内部过程", signature: "私密签名" },
			call("one"), call("two"), call("three"), call("four")),
		result("one"), result("three"), result("four"), result("two"),
	);
	const rounds = reconstructClaude(sample, new Map());
	assert.equal(rounds.length, 1);
	const entries = rounds[0]!.entries;
	assert.deepEqual(kinds(entries), Array(4).fill("function_call"));
	const returns = [2, 5, 3, 4];
	for (const [index, item] of entries.entries()) {
		const [request, output] = item.lines;
		assert.equal(request?.line, 1);
		assert.equal(request?.block, index + 1);
		assert.equal(request?.masked, true);
		assert.equal(output?.line, returns[index]);
		assert.equal(output?.block, 0);
		assert.equal(output?.offset, sample.offsets[output!.line - 1]);
		assert.equal(output?.raw, sample.raw[output!.line - 1]);
		assert.equal(item.duration, undefined);
		assert.equal(item.status, "已返回");
	}
	assert.doesNotMatch(JSON.stringify(rounds), /内部过程|私密签名/);
}

/** 正文、标题和右侧记录都必须来自遮盖后的可见块 */
function privacy(): void {
	const sample = source(
		{ type: "user", origin: { kind: "human" }, message: { content: [
			{ type: "image", source: { data: "图片原文" } }, { type: "text", text: "解释这张图" },
		] } },
		assistant("a", { type: "redacted_thinking", data: "隐藏段" }),
		assistant("b", { type: "text", text: "分析结果" }, { type: "tool_use", name: "Bash", id: "tool",
			input: { command: "<system-reminder>内部命令", password: "隐藏值" } }),
		{ type: "user", isMeta: true, message: { content: "隐藏提示" } },
		{ type: "attachment", attachment: { type: "environment", content: "内部环境" } },
		{ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
	);
	const rounds = reconstructClaude(sample, new Map());
	const items = rounds[0]!.entries;
	assert.deepEqual(kinds(items), ["UserMessage", "AgentMessage", "function_call", "turn_aborted"]);
	assert.equal(items[0]?.text, "解释这张图");
	assert.equal(items[0]?.lines[0]?.block, 1);
	assert.equal(items[1]?.title, "Claude Code");
	assert.equal(items[1]?.text, "分析结果");
	assert.equal(items[2]?.lines[0]?.block, 1);
	assert.doesNotMatch(JSON.stringify(rounds), /图片原文|内部|隐藏/);
}

/** 关联键缺失、冲突或重复时，保留每一条独立证据 */
function conflicts(): void {
	const sample = source(
		assistant("first", call("dup", "Agent")), assistant("second", call("dup", "Agent")), result("dup"),
		assistant("third", call("several")), result("several"), result("several"),
		assistant("fourth", call("mismatch")), { ...result("mismatch"), sourceToolAssistantUUID: "other" },
		result("future"), assistant("later", call("future")),
		assistant("missing", call("")), result(""),
	);
	const rounds = reconstructClaude(sample, new Map([["dup", "child"]]));
	const items = rounds[0]!.entries;
	assert.equal(items.length, sample.raw.length);
	for (const [index, item] of items.entries()) {
		assert.equal(item.lines.length, 1);
		assert.equal(item.lines[0]?.line, index + 1);
		assert.equal(item.peer, undefined);
	}
	assert.equal(items[0]?.status, "调用 ID 重复");
	assert.equal(items[1]?.status, "调用 ID 重复");
	assert.equal(items[3]?.status, "多条候选");
	assert.equal(items[6]?.status, "关联冲突");
	assert.equal(items[9]?.status, "关联冲突");
}

/** 只链接已核验的 Agent，区分异步回执、工具完成、错误和缺少返回 */
function agents(): void {
	const sample = source(
		assistant("one", call("a", "Agent")), result("a", { status: "async_launched", agentId: "child" }),
		assistant("two", call("b", "Agent")), result("b", { status: "completed", totalDurationMs: 320, agentId: "other" }),
		assistant("three", call("c", "Agent")), { ...result("c", "拒绝执行"), toolDenialKind: "user-rejected" },
		assistant("four", call("d", "Agent")), assistant("five", call("e", "Bash")),
		{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e", is_error: true }] } },
	);
	const peers = new Map([["a", "child"], ["b", "conflict"], ["c", "stopped"], ["d", "working"], ["e", "invalid"]]);
	const items = reconstructClaude(sample, peers)[0]!.entries;
	assert.equal(items.length, 5);
	assert.equal(items[0]?.status, "异步已启动");
	assert.equal(items[0]?.peer, "child");
	assert.equal(items[1]?.status, "completed");
	assert.equal(items[1]?.duration, 320);
	assert.equal(items[1]?.peer, undefined);
	assert.equal(items[2]?.status, "用户已拒绝");
	assert.equal(items[2]?.peer, "stopped");
	assert.equal(items[3]?.status, "未见返回");
	assert.equal(items[3]?.peer, "working");
	assert.equal(items[4]?.status, "工具报错");
	assert.equal(items[4]?.peer, undefined);
	const child = source({ type: "user", agentId: "child", message: { content: "受委派的任务" } }, result("a"),
		{ type: "user", agentId: "child", message: { content: "未标注的附加内容" } });
	assert.deepEqual(kinds(reconstructClaude(child, new Map())[0]!.entries), ["AgentTask", "function_call_output"]);
}

/** 摘要可能在数行后写入，排队补充与任务通知都不应另起轮次 */
function boundaries(): void {
	const sample = source(
		{ type: "user", origin: { kind: "human" }, timestamp: "2026-02-03T00:00:00.000Z",
			message: { content: [{ type: "text", text: "开始" }, { type: "text", text: "补充说明" }] } },
		{ type: "attachment", attachment: { type: "queued_command", source_uuid: "q", delivery_id: "d",
			origin: { kind: "human" }, humanTurn: true, prompt: [{ type: "text", text: "继续" }] } },
		{ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "q", deliveryId: "other" },
		{ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "q", deliveryId: "d" },
		{ type: "system", subtype: "compact_boundary", content: "内部上下文",
			compactMetadata: { preservedSegment: { anchorUuid: "anchor" }, preTokens: 200, postTokens: 60, durationMs: 41 } },
		{ type: "user", origin: { kind: "task-notification" }, message: { content: "任务进度" } },
		{ type: "user", isCompactSummary: true, uuid: "anchor", turnOrigin: "human", message: { content: "内部摘要" } },
		{ type: "user", origin: { kind: "human" }, message: { content: [{ type: "image" }] } },
	);
	const rounds = reconstructClaude(sample, new Map());
	assert.equal(rounds.length, 2);
	const first = rounds[0]!.entries;
	assert.deepEqual(kinds(first), ["UserMessage", "UserMessage", "UserMessage", "ContextCompaction", "TaskNotification"]);
	assert.equal(first[0]?.time, Date.UTC(2026, 1, 3));
	assert.equal(first[2]?.text, "继续");
	assert.equal(first[2]?.lines[1]?.line, 4);
	assert.equal(first[3]?.lines[1]?.line, 7);
	assert.equal(first[3]?.duration, 41);
	assert.equal(rounds[1]?.entries[0]?.text, "非文本消息");
	assert.doesNotMatch(JSON.stringify(rounds), /内部/);
}

/** 文件历史可先于关联调用出现，多个返回块不能共享同一项工具耗时 */
function history(): void {
	const sample = source(
		{ type: "file-history-snapshot", messageId: "snapshot" },
		{ type: "file-history-delta", messageId: "edit", snapshotMessageId: "snapshot", trackingPath: "a.ts" },
		assistant("edit", call("edit-file", "Edit")),
		assistant("read", call("read-file")),
		{ type: "user", toolUseResult: { durationMs: 234 }, message: { content: [
			{ type: "tool_result", tool_use_id: "read-file" }, { type: "tool_result", tool_use_id: "edit-file" },
		] } },
	);
	const entries = reconstructClaude(sample, new Map())[0]!.entries;
	assert.deepEqual(kinds(entries), ["FileChange", "function_call", "function_call"]);
	assert.equal(entries[0]?.lines[0]?.line, 2);
	assert.equal(entries[0]?.lines[1]?.line, 3);
	assert.equal(entries[0]?.lines[2]?.line, 1);
	assert.equal(entries[1]?.lines[1]?.block, 1);
	assert.equal(entries[2]?.lines[1]?.block, 0);
	assert.equal(entries[1]?.duration, undefined);
}

test("Claude Code 混合消息保留块号，按 tool_use_id 配对乱序返回", mixedBlocks);
test("Claude Code 保留公开文本并遮盖敏感块与工具参数", privacy);
test("Claude Code 遇到重复、倒置和冲突 ID 保留独立返回", conflicts);
test("Agent 已核验子流按回执区分异步启动、直接完成和用户拒绝", agents);
test("Claude Code 仅按用户输入划轮，按 anchorUuid 关联压缩摘要", boundaries);
test("Claude Code 关联文件历史并分离同一行中的多个结果", history);
