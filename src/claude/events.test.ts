import assert from "node:assert/strict";
import { test } from "node:test";
import type { TEntry } from "../shared/replay.js";
import { reconstructClaude } from "./events.js";
import type { TClaudeSource } from "./source.js";

/**
 * 将测试记录组装为包含原始行和字节偏移的文件快照
 * @param rows 按物理顺序排列的测试记录
 */
function source(...rows: unknown[]): TClaudeSource {
	const raw: string[] = [];
	const offsets: number[] = [];
	let offset = 0;
	for (const row of rows) {
		const line = JSON.stringify(row);
		raw.push(line);
		offsets.push(offset);

		// 按 UTF-8 字节数累计偏移，并为每行的 CRLF 预留两个字节
		offset += Buffer.byteLength(line) + 2;
	}
	return { role: "main", label: "A", path: "sample.jsonl", raw, offsets, thread: "sample", version: "test", stamp: "1" };
}

/**
 * 模拟公开的工具调用块
 * @param id 写入 `tool_use` 块的调用 ID，如 `call_demo01`
 * @param name 工具名称
 */
function call(id: string, name = "Read"): object {
	return { type: "tool_use", id, name, input: { file_path: "示例.ts" } };
}

/**
 * 将多个内容块封装为一条助手消息
 * @param uuid 助手消息 ID，同一消息中的多个工具调用共用此值
 * @param content 按顺序写入的内容块
 */
function assistant(uuid: string, ...content: unknown[]): object {
	return { type: "assistant", uuid, message: { content } };
}

/**
 * 生成保留 user 角色的工具返回
 * @param id 写入 `tool_result` 块的 `tool_use_id`，如 `call_demo01`
 * @param toolUseResult 工具实现附加的结果元数据
 */
function result(id: string, toolUseResult?: unknown): object {
	return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] }, toolUseResult };
}

/**
 * 按顺序提取条目类型并检查页面定位键是否唯一
 * @param entries 回放中的可见条目
 */
function kinds(entries: TEntry[]): string[] {
	const keys = new Set<string>();
	const values: string[] = [];
	for (const item of entries) {
		keys.add(item.key);
		values.push(item.kind);
	}
	assert.equal(keys.size, entries.length);
	return values;
}

/** 验证同一行的并发调用能按 ID 匹配乱序返回 */
function mixedBlocks(): void {
	const sample = source(
		assistant("request", { type: "thinking", thinking: "内部过程", signature: "私密签名" },
			call("one"), call("two"), call("three"), call("four")),
		result("one"), result("three"), result("four"), result("two"),
	);
	const rounds = reconstructClaude(sample, new Map());
	assert.equal(rounds.length, 1);
	assert.equal(rounds[0]?.role, "native");
	const entries = rounds[0]!.entries;
	assert.deepEqual(kinds(entries), Array(4).fill("function_call"));

	// 按调用顺序列出预期返回行，首个隐藏块仍占用下标 0
	const returns = [2, 5, 3, 4];
	for (const [index, item] of entries.entries()) {
		const [request, output] = item.lines;
		assert.equal(item.origin, "native");
		assert.equal(request?.sourceKind, "claude");
		assert.equal(output?.sourceKind, "claude");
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

/** 验证回放保留公开文本并遮盖隐藏内容与工具参数 */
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

	// 检查整个回放对象，覆盖条目摘要和可供查看的关联原文
	assert.doesNotMatch(JSON.stringify(rounds), /图片原文|内部|隐藏/);
}

/** 验证关联信息不完整或冲突时调用与返回仍独立展示 */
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

	// 每行样本都应对应独立条目，重复的派发 ID 也不能生成子代理链接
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

/** 验证子代理跳转与工具执行状态的判定 */
function agents(): void {
	const sample = source(
		assistant("one", call("a", "Agent")), result("a", { status: "async_launched", agentId: "child" }),
		assistant("two", call("b", "Agent")), result("b", { status: "completed", totalDurationMs: 320, agentId: "other" }),
		assistant("three", call("c", "Agent")), { ...result("c", "拒绝执行"), toolDenialKind: "user-rejected" },
		assistant("four", call("d", "Agent")), assistant("five", call("e", "Bash")),
		{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e", is_error: true }] } },
	);

	// 故意提供冲突的子代理 ID 和非 Agent 工具映射，检查两者都不会产生跳转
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

	// 子代理文件只将首行未标注来源的输入识别为委派任务
	const child = source({ type: "user", agentId: "child", message: { content: "受委派的任务" } }, result("a"),
		{ type: "user", agentId: "child", message: { content: "未标注的附加内容" } });
	const rounds = reconstructClaude({ ...child, role: "standalone", label: "A", thread: "child" }, new Map());
	assert.deepEqual(kinds(rounds[0]!.entries), ["AgentTask", "function_call_output"]);
}

/** 验证对话轮次划分以及排队回执和压缩摘要的关联 */
function boundaries(): void {
	// 插入另一派送批次的回执，并将摘要延后到任务通知之后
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

	// 最后的纯图片输入应单独开启一轮
	assert.equal(rounds[1]?.entries[0]?.text, "非文本消息");
	assert.doesNotMatch(JSON.stringify(rounds), /内部/);
}

/** 验证文件历史的前后关联和同一行多个工具返回的归属 */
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

	// 文件历史先于调用写入，关联行仍应按历史、调用、快照的顺序排列
	assert.equal(entries[0]?.lines[0]?.line, 2);
	assert.equal(entries[0]?.lines[1]?.line, 3);
	assert.equal(entries[0]?.lines[2]?.line, 1);

	// 两个返回共用一行，块下标能够区分结果，但整行耗时无法归属到单个调用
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
