import { replyTo } from "../../tests/fixtures/claude.js";
import { caption, previews, readSource } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IEntryPoint, IPluginContext } from "@agent-insights/sdk";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

const sessionId = "123e4567-e89b-42d3-a456-426614174010";
const prompt = { type: "user", uuid: "u1", cwd: "D:\\demo", entrypoint: "universe-editor", message: { content: "检查库存" } };

/**
 * 写入独立来源，保留主流和子代理不同的目录层次
 * @param t 测试上下文
 * @param rows 合成主文件记录
 */
function fixture(t: TestContext, rows: unknown[]) {
	const root = mkdtempSync(join(tmpdir(), "ai-claude-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "projects", "D--demo");
	const children = join(project, sessionId, "subagents");
	mkdirSync(children, { recursive: true });
	const body = rows.map(row => JSON.stringify({ sessionId, ...Object(row) })).join("\n");
	writeFileSync(join(project, sessionId + ".jsonl"), body);
	return { root, children };
}

/**
 * 构造带原始消息标识和本地用量的模型输出
 * @param uuid 物理行标识
 * @param id 模型消息标识
 * @param content 保留原始下标的内容块
 * @param tokens 当前行输出读数
 * @param stop 是否已报告停止原因
 */
function assistant(uuid: string, id: string, content: unknown[], tokens = 0, stop = false) {
	return { type: "assistant", uuid, message: { id, content, model: "demo", stop_reason: stop ? "end_turn" : null,
		usage: { input_tokens: 320, cache_creation_input_tokens: 1200, cache_read_input_tokens: 8000, output_tokens: tokens } } };
}

/**
 * 构造带行级工具回执的结果
 * @param id 对应声明 ID
 * @param toolUseResult 补充回执
 * @param sourceToolAssistantUUID 声明行 UUID
 */
function result(id: string, toolUseResult = {}, sourceToolAssistantUUID = "a1") {
	return { type: "user", sourceToolAssistantUUID, toolUseResult, uuid: "r_" + id,
		message: { content: [{ type: "tool_result", tool_use_id: id, content: "output-" + id }] } };
}

test("同一行的四个并行工具以原始块下标和调用 ID 配对乱序返回", async t => {
	const calls = ["a", "b", "c", "d"].map(id => ({ type: "tool_use", id, name: "Bash", input: { command: id } }));
	const { root } = fixture(t, [prompt, assistant("a1", "msg", [{ type: "thinking", thinking: "核对输入" }, ...calls]),
		...["a", "c", "d", "b"].map(id => result(id, { exitCode: id === "b" ? 1 : 0 }))]);
	const { trace, sessions } = await readSource(plugin, root);
	assert.equal(sessions[0]?.client, "UED");
	assert.equal(caption(plugin, sessions[0]?.label), "检查库存");
	assert.equal(sessions[0]?.keys?.[0]?.value, sessionId);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 1);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(tools.map(e => e.evidence[0]?.block), [1, 2, 3, 4]);
	const replies = tools.map(call => replyTo(trace, call));
	assert.ok(tools.every(call => call.evidence.length === 1 && !Object.hasOwn(call.attributes!, "output")));
	assert.deepEqual(replies.map(row => row.evidence[0]?.line), [3, 6, 4, 5]);
	assert.deepEqual(replies.map(e => e.attributes?.output), ["output-a", "output-b", "output-c", "output-d"]);
	assert.equal(replies[1]?.status, "failed");
	assert.equal(tools[1]?.attributes?.track, "command");
	assert.equal(replies[1]?.attributes?.exitCode, 1);
	assert.equal(tools[1]?.keys?.[0]?.scope, sessionId);
	assert.equal(trace.entities.find(e => e.kind === "claude.thinking")?.text, "核对输入");
});

test("六份相同读数只计一次，变化组保留 0 到 353 的全部来源", async t => {
	const { root } = fixture(t, [prompt,
		...Array.from({ length: 6 }, (_, i) => assistant("a" + i, "first", [], 727)),
		...Array.from({ length: 5 }, (_, i) => assistant("b" + i, "second", [], i === 4 ? 353 : 0, i === 4))]);
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.output").map(m => m.value), [727, 353]);
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.input").map(m => m.value), [9520, 9520]);
	const models = trace.entities.filter(e => e.kind === "model");
	assert.equal(models[0]?.evidence.length, 6);
	assert.deepEqual((models[1]?.attributes?.samples as any[]).map(sample => sample.usage.output_tokens), [0, 0, 0, 0, 353]);
	assert.equal(trace.measurements.filter(m => m.metric === "tokens.output")[1]?.evidence?.[0]?.line, 12);
});

test("独立子流复用调用 ID，元数据与回执核对派发关系", async t => {
	const agentId = "a7777777777777777";
	const call = { type: "tool_use", name: "Agent", id: "k", input: { subagent_type: "Explore", description: "检查测试入口" } };
	const { root, children } = fixture(t, [prompt, assistant("a1", "first", [call]), result("k", { agentId, status: "completed", totalToolUseCount: 1 })]);
	const child = join(children, "agent-" + agentId);
	writeFileSync(child + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId: "k", spawnDepth: 1 }));
	const recorded = "2026-01-02T03:04:05.000Z";
	writeFileSync(child + ".jsonl", [assistant("a1", "first", [{ ...call, name: "Read" }], 7), { ...result("k"), timestamp: recorded }]
		.map(row => JSON.stringify({ ...row, agentId, sessionId, isSidechain: true })).join("\n"));
	const { trace } = await readSource(plugin, root);
	assert.equal(trace.actors.length, 2);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(tools.map(e => replyTo(trace, e).status), ["success", "success"]);
	assert.notEqual(tools[0]?.id, tools[1]?.id);
	assert.deepEqual(trace.entities.filter(e => e.kind === "tool.result").map(e => e.attributes?.callEntity), tools.map(e => e.id));
	assert.equal(tools[0]?.attributes?.track, "agent");
	assert.equal(tools[0]?.attributes?.preview, "Explore · 检查测试入口");
	assert.equal(JSON.parse(replyTo(trace, tools[0]!).evidence[0]!.raw!).receipt.totalToolUseCount, 1);
	const agent = trace.entities.find(e => e.kind === "agent")!;
	assert.equal(agent.attributes?.spawnDepth, 1);

	// 首行无时间，代理仅定位到实际有时间的记录，不能据此推算运行时长
	assert.equal(agent.start, Date.parse(recorded));
	assert.equal(agent.attributes?.firstRecordTime, agent.start);
	assert.equal(agent.evidence.find(e => caption(plugin, e.label) === "首条带时间的记录")?.line, 2);
	assert.equal(agent.duration, undefined);
	assert.equal(agent.end, undefined);
	assert.ok(trace.relations.some(r => r.from.id === tools[0]?.id && r.to.id === agentId && r.kind === "contains"));
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.output").map(m => m.value), [0, 7]);
});

test("文件历史读取保存的备份，压缩摘要作为独立上下文保留", async t => {
	const name = "012a3b4567c89def@v1";
	const call = { type: "tool_use", name: "Edit", id: "k", input: { file_path: "src/demo.ts" } };
	const { root } = fixture(t, [prompt, { type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: {} } },
		assistant("a1", "first", [call]), { type: "file-history-delta", messageId: "a1", snapshotMessageId: "u1",
			trackingPath: "src/demo.ts", backup: { backupFileName: name, version: 1 } },
		result("k", { filePath: "src/demo.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-A", "+B"] }] }),
		{ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 300, postTokens: 21, trigger: "auto",
			durationMs: 200, preservedSegment: { anchorUuid: "summary" } } },
		{ type: "user", isCompactSummary: true, message: { content: "私有摘要" }, uuid: "summary" }]);
	const dir = join(root, "file-history", sessionId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), "A");
	const { trace } = await readSource(plugin, root);
	assert.equal(trace.revisions[0]?.before, "A");
	assert.equal(trace.revisions[1]?.patch, "@@ -1,1 +1,1 @@\n-A\n+B");
	const files = trace.entities.filter(e => e.kind === "file");
	assert.equal(files[0]?.attributes?.trackedCount, 0);
	assert.equal(files[1]?.attributes?.backupVersion, 1);
	assert.equal(files[1]?.attributes?.fileMessageId, "a1");
	assert.equal(files[1]?.attributes?.checkpoint, "u1");
	assert.equal(trace.entities.find(e => e.kind === "tool.result")?.attributes?.patchRange, "@@ -1,1 +1,1 @@");
	const boundary = trace.entities.find(e => e.kind === "compaction")!;
	assert.equal(boundary.duration, 200);
	assert.equal(boundary.attributes?.preview, "auto · 压缩前 300 Token · 压缩后 21 Token");
	assert.ok(trace.relations.some(r => r.from.id === boundary.id && r.kind === "plugin.claude.record.references"));
	assert.ok(trace.relations.some(r => r.kind === "plugin.claude.record.checkpoint"));
	assert.equal(trace.measurements.find(m => m.metric === "context.tokens")?.value, 21);
	assert.equal(trace.entities.find(e => e.kind === "context")?.text, "私有摘要");
});

test("重复声明和不符的来源 UUID 都保留为诊断", async t => {
	const tool = { type: "tool_use", name: "Bash", id: "k" };
	const { root } = fixture(t, [prompt, assistant("a1", "first", [tool, tool, { ...tool, id: "other" }]),
		{ ...result("k"), toolDenialKind: "user-rejected" }, result("other", {}, "unknown")]);
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.diagnostics.map(d => d.candidates?.length), [2, 1]);
	assert.ok(trace.entities.filter(e => e.kind === "tool").every(e => e.status === undefined));
	assert.ok(!trace.relations.some(link => link.kind === "respondsTo"));
	assert.ok(trace.entities.filter(e => e.kind === "tool.result").every(e => !e.attributes?.callEntity));
	assert.equal(trace.entities.find(e => e.kind === "permission")!.attributes?.callEntity, undefined);
});

test("回执耗时独立于调用至返回的时间跨度，保留秒的小数、零值和未知读数", async t => {
	const calls = ["Glob", "WebSearch", "Agent", "WebSearch", "Grep"].map((name, i) => ({ type: "tool_use", name, id: "id" + i }));
	const at = "2026-01-15T01:00:01.000Z";
	const end = "2026-01-15T01:00:03.000Z";

	// 让回执与原始块乱序配对，同时构造时间倒退、秒数换算溢出和缺少结束时刻
	const { root } = fixture(t, [prompt, { ...assistant("a1", "m", calls), timestamp: at },
		{ ...result("id1", { durationSeconds: 1.0625 }), timestamp: end },
		{ ...result("id0", { durationMs: 817, totalDurationMs: 830, durationSeconds: 2 }), timestamp: end },
		result("id2", { totalDurationMs: 0 }), { ...result("id3", { durationSeconds: Number.MAX_VALUE }), timestamp: "2026-01-15T01:00:00.000Z" },
		{ ...result("id4", { durationMs: -1 }), timestamp: at }]);
	const { trace } = await readSource(plugin, root);
	const tools = trace.entities.filter(e => e.kind === "tool");
	const replies = tools.map(call => replyTo(trace, call));
	assert.deepEqual(replies.map(row => row.facts?.[0]?.reported?.[0]?.ms), [817, 1062.5, 0, undefined, undefined]);
	assert.ok(tools.every(call => call.duration === undefined && call.end === undefined));
	assert.deepEqual(tools.map((call, i) => {
		const end = replies[i]?.start;
		return end !== undefined && call.start !== undefined && end >= call.start ? end - call.start : undefined;
	}), [2000, 2000, undefined, undefined, 0]);
	assert.equal(replies[1]?.start, Date.parse(end));
	const results = trace.entities.filter(e => e.kind === "tool.result");
	assert.deepEqual(results.map(e => e.attributes?.callEntity), [1, 0, 2, 3, 4].map(i => tools[i]?.id));
	assert.ok(results.every(e => e.duration === undefined));
	assert.equal(JSON.parse(results[0]!.evidence[0]!.raw!).receipt.durationSeconds, 1.0625);
});

test("读取范围取自回执，多次读取仅关联文件，只有真实修改生成版本", async t => {
	// 同一文件请求的上限超过实际返回行数，末尾空读和失败请求均不能产生新版本
	const file = { filePath: "src/demo.ts", totalLines: 5, content: "private-file" };
	const input = { file_path: file.filePath, offset: 3, limit: 10 };
	const calls = [
		{ name: "Read", input }, { name: "Read", input: { ...input, offset: 6 } },
		{ name: "Read", input: { file_path: "missing.ts" } }, { name: "Write", input: { file_path: file.filePath, content: "OK" } }
	].map((tool, i) => ({ type: "tool_use", id: String(i), ...tool }));
	const { root } = fixture(t, [prompt, assistant("a1", "m", calls),
		result("0", { file: { ...file, startLine: 3, numLines: 3 } }),
		result("1", { file: { ...file, startLine: 6, numLines: 0 } }),
		result("2", { status: "failed" }), result("3")]);
	const { trace } = await readSource(plugin, root);
	const tools = trace.entities.filter(e => e.kind === "tool");
	const results = trace.entities.filter(e => e.kind === "tool.result");
	assert.equal(tools[0]?.attributes?.limit, 10);
	const e = results[0];
	assert.equal(e?.attributes?.readPath, file.filePath);
	assert.equal(e?.attributes?.readStartLine, 3);
	assert.equal(e?.attributes?.readLineCount, 3);
	assert.equal(e?.attributes?.totalLines, 5);

	// 请求上限和实际读取分别留在各自的记录中，空读也要保留文件总行数
	assert.deepEqual(previews(tools[0])?.map(ref => [ref.key, ref.args]), [["readStart", { start: 3 }], ["readLimit", { count: 10 }]]);
	assert.deepEqual(previews(results[0])?.map(ref => [ref.key, ref.args]), [["readRange", { start: 3, end: 5 }], ["fileTotalLines", { count: 5 }]]);
	assert.deepEqual(previews(results[1])?.map(ref => [ref.key, ref.args]), [["readCount", { count: 0 }], ["fileTotalLines", { count: 5 }]]);
	assert.equal(JSON.parse(results[0]!.evidence[0]!.raw!).details.fileContent, "private-file");
	assert.doesNotMatch(JSON.stringify(tools[0]?.attributes), /private-file/);
	assert.equal(trace.artifacts.length, 1);
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.claude.record.reads").map(r => [r.from.id, r.to.id]),
		tools.slice(0, 2).map(e => [e.id, trace.artifacts[0]?.id]));
	// 写入参数与普通文本回执不能证明文件实际改变
	assert.equal(trace.revisions.length, 0);
});

test("检索和网络回执只补充可核实的计数、截断标记和 HTTP 信息", async t => {
	const requests = ["Glob", "Grep", "WebFetch", "WebSearch", "WebFetch"].map((name, i) => ({ type: "tool_use", name, id: String(i) }));
	const { root } = fixture(t, [prompt, assistant("a1", "m", requests),
		result("0", { numFiles: 2, totalMatches: 7, truncated: true, countIsComplete: false, filenames: ["private-path"] }),
		result("1", { numFiles: 0, numLines: 8, totalLines: 10, content: "private-grep" }),
		result("2", { code: 200, bytes: 128, result: "private-page" }), result("3", { searchCount: 0, results: ["private-web"] }),
		result("4", { code: 700, bytes: -1 })]);
	const { trace } = await readSource(plugin, root);
	const fields = trace.entities.filter(e => e.kind === "tool.result").map(e => e.attributes);
	assert.deepEqual([fields[0]?.numFiles, fields[0]?.totalMatches, fields[0]?.truncated, fields[0]?.countIsComplete], [2, 7, true, false]);
	assert.deepEqual([fields[1]?.numFiles, fields[1]?.matchLines, fields[1]?.totalMatchLines], [0, 8, 10]);
	assert.deepEqual([fields[2]?.httpStatus, fields[2]?.bytes, fields[3]?.searchCount], [200, 128, 0]);
	assert.deepEqual([fields[4]?.httpStatus, fields[4]?.bytes], [undefined, undefined]);

	// 截断时不把局部计数当成完整结果，内容搜索优先返回行数，缺少可靠读数时不补造摘要
	const results = trace.entities.filter(e => e.kind === "tool.result");
	assert.deepEqual(results.map(e => previews(e)?.filter(ref => ref.primary).map(ref => ref.key) ?? []),
		[["truncated"], ["returnedLineCount"], ["httpCode"], ["searchCount"], []]);
	for (const [index, word] of ["path", "grep", "page", "web"].entries()) {
		assert.ok(results[index]?.evidence[0]?.raw?.includes("private-" + word));
		assert.doesNotMatch(JSON.stringify(results[index]?.attributes), /private-/);
	}
});

test("队列的入队、出队、移除和未知操作都有独立原始位置，补充输入支持前向和反向匹配", async t => {
	const queue = { type: "queue-operation", commandUuid: "cmd-a", deliveryId: "delivery-1" };
	const remove = { ...queue, operation: "remove", reason: "absorbed_mid_turn" };
	const attachment = { type: "queued_command", source_uuid: "cmd-a", delivery_id: "delivery-1",
		humanTurn: true, origin: { kind: "human" }, prompt: [{ type: "text", text: "同时检查超时配置" }] };
	const { root } = fixture(t, [{ ...queue, operation: "enqueue" }, { ...queue, operation: "dequeue" }, prompt,
		{ type: "attachment", attachment }, remove, { ...remove, deliveryId: "delivery-2" },
		{ type: "attachment", attachment: { ...attachment, delivery_id: "delivery-2" } }, { ...queue, operation: "future" },
		{ type: "queue-operation" }]);
	const { trace } = await readSource(plugin, root);
	const events = trace.entities.filter(e => e.kind === "claude.queue");
	assert.deepEqual(events.map(e => caption(plugin, e.label)), ["输入入队", "输入出队", "从队列移除", "从队列移除", "输入队列操作", "输入队列操作"]);
	assert.equal(events[0]?.attributes?.sourceType, "queue-operation");
	assert.equal(events[0]?.evidence[0]?.line, 1);
	assert.equal(JSON.parse(events[1]!.evidence[0]!.raw!).operation, "dequeue");
	assert.equal(events[2]?.attributes?.reason, "absorbed_mid_turn");
	assert.equal(events[4]?.attributes?.preview, "future");
	assert.equal(events[5]?.attributes?.preview, undefined);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 1);
	const supplements = trace.entities.filter(e => caption(plugin, e.label) === "用户补充");
	assert.equal(supplements.length, 2);
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.claude.record.references").map(r => [r.from.id, r.to.id]),
		[[supplements[0]?.id, events[2]?.id], [supplements[1]?.id, events[3]?.id]]);
});

test("队列任一键不同、缺失或任一侧出现重复候选时不补配，非人工附件不进入发言", async t => {
	const remove = { type: "queue-operation", operation: "remove", commandUuid: "cmd-a", deliveryId: "batch-a" };
	const attachment = { type: "queued_command", source_uuid: "cmd-a", delivery_id: "batch-a",
		humanTurn: true, origin: { kind: "human" }, prompt: "用户输入" };
	const human = { type: "attachment", attachment };
	const { root } = fixture(t, [prompt, remove, remove, human,
		{ ...remove, deliveryId: "batch-b" },
		...[1, 2].map(() => ({ type: "attachment", attachment: { ...attachment, delivery_id: "batch-b" } })),
		{ ...remove, commandUuid: "cmd-b", deliveryId: "batch-c" },
		{ type: "attachment", attachment: { ...attachment, delivery_id: "batch-c" } },
		{ type: "attachment", attachment: { ...attachment, source_uuid: "cmd-b", delivery_id: "batch-d" } },
		{ ...remove, commandUuid: undefined }, { type: "attachment", attachment: { ...attachment, source_uuid: undefined } },
		...[{ isMeta: true }, { origin: { kind: "system" } }, { humanTurn: false }].map(fields => ({
			type: "attachment", attachment: { ...attachment, ...fields, prompt: "内部附件正文" }
		}))]);
	const { trace } = await readSource(plugin, root);
	assert.ok(!trace.relations.some(r => r.kind === "plugin.claude.record.references"));
	assert.equal(trace.diagnostics.length, 2);
	assert.equal(trace.entities.filter(e => e.kind === "claude.attachment").length, 3);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 1);
	assert.ok(trace.entities.filter(e => e.kind === "claude.attachment").every(e => e.evidence[0]?.raw?.includes("内部附件正文")));
	assert.ok(!trace.entities.some(e => e.kind === "message.user" && e.text === "内部附件正文"));
});

test("仅为核验过的子代理关联上级移除的任务通知，交付键重复和跨流人工补充不补配", async t => {
	const agentId = "aaabbb";
	const dispatch = { type: "tool_use", id: "work", name: "Agent", input: { subagent_type: "Explore" } };
	const delivery = { type: "queued_command", source_uuid: "cmd", delivery_id: "batch", origin: { kind: "task-notification" },
		usage: { totalTokens: 87, toolUses: 0, durationMs: 60 }, prompt: "private-notification" };
	const remove = { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "cmd", deliveryId: "batch" };
	const status = { type: "task_status", taskType: "local_agent", taskId: agentId, status: "completed", description: "private-task" };
	const { root, children } = fixture(t, [prompt, assistant("a1", "m", [dispatch]),
		result("work", { agentId, status: "async_launched" }), remove,
		{ ...remove, deliveryId: "peer" }, { ...remove, deliveryId: "human" }, { ...remove, deliveryId: "duplicate" },
		{ type: "attachment", attachment: { ...delivery, delivery_id: "peer", origin: { kind: "peer" }, isMeta: true } },
		{ type: "attachment", attachment: { ...delivery, delivery_id: "duplicate" } },
		{ type: "attachment", attachment: status }, { type: "attachment", attachment: { ...status, taskId: "unknown" } }]);

	// 让交付记录存在于子文件，上级只有移除记录，重复键跨文件出现
	const child = join(children, "agent-" + agentId);
	writeFileSync(child + ".meta.json", JSON.stringify({ toolUseId: "work" }));
	writeFileSync(child + ".jsonl", [delivery, { ...delivery, delivery_id: "human", origin: { kind: "human" }, humanTurn: true, prompt: "补充核对" },
		{ ...delivery, delivery_id: "duplicate" }].map(attachment => JSON.stringify({ type: "attachment", attachment, agentId, sessionId })).join("\n"));
	const { trace } = await readSource(plugin, root);
	const notifications = trace.entities.filter(e => e.kind === "claude.attachment" && e.attributes?.attachmentType === "queued_command");
	const childNotice = notifications.find(e => e.actor === agentId && e.attributes?.deliveryId === "batch")!;
	const peer = notifications.find(e => e.attributes?.origin === "peer")!;
	const queue = trace.entities.filter(e => e.kind === "claude.queue");
	const references = trace.relations.filter(r => r.kind === "plugin.claude.record.references");
	assert.equal(references.length, 3);
	assert.ok(references.some(r => r.from.id === childNotice.id && r.to.id === queue[0]?.id));
	assert.ok(references.some(r => r.from.id === peer.id && r.to.id === queue[1]?.id));
	assert.equal(references.filter(r => r.to.id === agentId).length, 1);
	assert.deepEqual(childNotice.evidence.map(r => r.line), [1, 4]);
	assert.equal(childNotice.attributes?.notificationTools, 0);
	assert.equal(childNotice.attributes?.notificationDuration, 60);
	assert.equal(childNotice.attributes?.notificationTokens, 87);
	assert.equal(trace.entities.find(e => e.kind === "tool.result")?.facts?.find(f => f.role === "execution")?.lifecycle, "started");
	assert.ok(trace.diagnostics.some(d => d.candidates?.length === 3));
	assert.ok(!trace.measurements.some(m => m.subject === childNotice.id));
	assert.match(childNotice.evidence[0]!.raw!, /private-notification/);
	assert.doesNotMatch(JSON.stringify(childNotice.attributes), /private-notification/);
});

test("权限钩子与唯一调用和规则拒绝共用异常标识，用户中断不记作工具失败", async t => {
	const calls = ["Read", "ExitPlanMode", "AskUserQuestion"].map((name, i) => ({ type: "tool_use", name, id: String(i) }));
	const hook = { type: "attachment", attachment: { type: "hook_permission_decision", hookEvent: "PermissionRequest", toolUseID: "0",
		decision: "deny", content: "private-hook" } };
	const { root } = fixture(t, [{ ...prompt, permissionMode: "plan", turnPosition: { promptIndex: 1, turnIndex: 3 } },
		assistant("a1", "m", calls), hook, { ...result("0"), toolDenialKind: "permission-rule" },
		{ ...result("1"), toolDenialKind: "interrupted" }, result("2", { questions: ["private-question"], answers: { "private-question": "private-answer" } }),
		hook, { type: "attachment", attachment: { type: "command_permissions", allowedTools: ["private-pattern"] } },
		{ type: "attachment", attachment: { type: "extra_hint", banner: "private-banner", toolUseID: "0" } }]);
	const { trace } = await readSource(plugin, root);
	const turn = trace.entities.find(e => e.kind === "turn")!;
	assert.deepEqual([turn.attributes?.permissionMode, turn.attributes?.promptIndex, turn.attributes?.turnIndex], ["plan", 1, 3]);
	const tools = trace.entities.filter(e => e.kind === "tool");
	const replies = tools.map(call => replyTo(trace, call));
	assert.deepEqual(replies.map(e => e.status), ["denied", "cancelled", "success"]);
	const permissions = trace.entities.filter(e => e.kind === "permission");
	assert.deepEqual(permissions.map(e => e.attributes?.callEntity), [tools[0]?.id, tools[0]?.id, undefined, undefined]);
	assert.equal(permissions[0]?.attributes?.decision, "deny");
	assert.equal(permissions[1]?.attributes?.denialKind, "permission-rule");
	assert.equal(permissions[3]?.attributes?.allowedToolCount, 1);
	assert.ok(trace.relations.some(r => r.from.id === tools[0]?.id && r.to.id === permissions[0]?.id && r.kind === "contains"));
	const hint = trace.entities.find(e => caption(plugin, e.label) === "工具提示");
	assert.ok(trace.relations.some(r => r.from.id === hint?.id && r.to.id === tools[0]?.id && r.kind === "plugin.claude.record.references"));
	assert.equal(replies[1]?.attributes?.interrupted, true);
	assert.equal(replies[2]?.attributes?.answerCount, 1);
	assert.equal(replies[2]?.attributes?.questionCount, 1);
	assert.match(hint!.evidence[0]!.raw!, /private-banner/);
	assert.match(permissions[0]!.evidence[0]!.raw!, /private-hook/);
	assert.match(replies[2]!.evidence[0]!.raw!, /private-answer/);
});

test("压缩摘要按锚点定位，保留消息只引用已核实的发言，用量使用选定采样的时刻", async t => {
	const stamp = "2026-01-01T00:00:03Z";
	const after = "2026-01-01T00:00:04Z";
	const { root } = fixture(t, [prompt, { ...assistant("a1", "model", [{ type: "text", text: "检查 token=private-text" }]),
		timestamp: "2026-01-01T00:00:01Z" }, { ...assistant("a2", "model", [], 35, true), timestamp: stamp },
		{ type: "system", subtype: "compact_boundary", timestamp: after, compactMetadata: {
			preTokens: 10520, postTokens: 2750, contextWindow: 16000, durationMs: 100, trigger: "manual",
			preservedSegment: { anchorUuid: "summary" }, preservedMessages: { uuids: ["a1", "u1", "a1", "missing"] } } },
		{ type: "attachment", attachment: { type: "plan_mode" } },

		// 摘要行的时间比边界更早且带私有块，不能按时间猜测归属或保留不可见内容
		{ type: "user", uuid: "summary", timestamp: stamp, isCompactSummary: true, message: { content: [
			{ type: "text", text: "核实完毕" }, { type: "text", text: "private-rule", hidden: true }
		] } }]);
	const { trace } = await readPlugin(plugin, root);
	assert.ok(trace);
	const mark = trace.entities.find(row => row.kind === "compaction")!;
	const attrs = mark.attributes!;
	assert.deepEqual([mark.text, attrs.summaryState, attrs.compactionStage, mark.duration, mark.start, mark.end],
		["核实完毕", "partial", "checkpoint", 100, Date.parse(after), undefined]);
	assert.deepEqual([attrs.contextBefore, attrs.contextBeforeQuality, attrs.contextAfter, attrs.contextAfterQuality, attrs.contextLimit],
		[10520, "measured", 2750, "measured", 16000]);
	assert.deepEqual([attrs.retainedCount, attrs.retainedUnresolved], [2, 1]);
	const retained = attrs.retainedMessages as Record<string, unknown>[];
	assert.deepEqual(retained.map(row => row.role), ["assistant", "user"]);
	assert.deepEqual([retained[0]?.masked, retained[0]?.text], [true, "检查 token=〔内容已遮盖〕"]);
	assert.equal(trace.relations.filter(edge => edge.kind.endsWith(".record.retains") && edge.confidence === "confirmed").length, 2);
	assert.equal(trace.entities.find(row => row.kind === "model")?.attributes?.contextInputEstimate, true);
	assert.deepEqual(trace.measurements.filter(m => m.mode === "delta").map(m => [m.value, m.at?.ms]),
		[9520, 35, 8000, 1200].map(value => [value, Date.parse(stamp)]));
	assert.equal(trace.measurements.find(m => m.metric === "context.tokens")?.at?.ms, Date.parse(after));
	assert.doesNotMatch(JSON.stringify(trace), /private-rule|private-text/);
});

test("人工排队输入和同一原始行的多段助手发言可以保留，重用标识和内部附件不能冒充发言", async t => {
	const { root } = fixture(t, [prompt, { type: "attachment", uuid: "q", attachment: { type: "queued_command",
		prompt: "补充提问", origin: { kind: "human" }, humanTurn: true } },
		{ type: "attachment", uuid: "internal", attachment: { type: "queued_command", prompt: "内部提示", isMeta: true } },
		assistant("a", "first", [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }]),
		assistant("repeat", "second", [{ type: "text", text: "重复标识一" }]),
		assistant("repeat", "third", [{ type: "text", text: "重复标识二" }]),
		{ type: "system", subtype: "compact_boundary", compactMetadata: { preservedMessages: { uuids: ["q", "internal", "a", "repeat"] } } }]);
	const { trace } = await readSource(plugin, root);
	const attrs = trace.entities.find(row => row.kind === "compaction")!.attributes!;
	assert.deepEqual([attrs.retainedCount, attrs.retainedUnresolved], [2, 2]);
	const retained = attrs.retainedMessages as Record<string, unknown>[];
	assert.deepEqual(retained.map(item => [item.role, item.text]), [["user", undefined], ["assistant", "第一段\n第二段"]]);
	assert.equal(trace.entities.find(row => row.id === retained[0]!.entity)?.text, "补充提问");
});

test("重复锚点、隐藏摘要和不含读数的压缩独立标记，不能借附近正文或耗时补齐", async t => {
	const boundary = { type: "system", subtype: "compact_boundary", compactMetadata: {
		preservedSegment: { anchorUuid: "same" }, durationMs: 250 } };
	const summary = { type: "user", uuid: "same", isCompactSummary: true, message: { content: "摘要候选" } };
	const { root } = fixture(t, [prompt, boundary, summary, summary,
		{ ...boundary, compactMetadata: { preservedSegment: { anchorUuid: "hidden" } } },
		{ ...summary, uuid: "hidden", isPrivate: true, message: { content: "private-hidden" } },
		{ ...boundary, compactMetadata: {} }]);
	const { trace } = await readSource(plugin, root);
	const marks = trace.entities.filter(row => row.kind === "compaction");
	assert.deepEqual(marks.map(row => row.attributes?.summaryState), ["ambiguous", "masked", "missing"]);
	assert.ok(marks.every(row => !row.text && row.start === undefined && row.end === undefined && row.attributes?.retainedCount === undefined));
	assert.equal(marks[0]?.attributes?.compactionStage, "duration");
	assert.equal(trace.measurements.length, 0);
	assert.doesNotMatch(JSON.stringify(trace), /private-hidden/);
});

test("压缩保留段和文件引用保留原有说明，前向摘要关联不被其间附件打断", async t => {
	const attachments = [
		{ type: "plan_mode", planExists: false, isSubAgent: true, planFilePath: "private-plan" },
		{ type: "plan_mode_exit", planExists: true }, { type: "auto_mode", bypass: false, bashFirstSteer: "private-instruction" },
		{ type: "compact_file_reference", filename: "private-file" }, { type: "plan_file_reference", planContent: "private-content" },
		{ type: "file", content: { file: { numLines: 4, content: "private-lines" } } },
		{ type: "edited_text_file", snippet: "private-edit" }, { type: "nested_memory", content: "private-memory" },
		{ type: "invoked_skills", skills: ["private-skill"] }, { type: "silent_turn_reminder", text: "private-reminder" }
	];
	const { root } = fixture(t, [prompt, { type: "system", subtype: "compact_boundary", compactMetadata: {
		preservedSegment: { headUuid: "u1", tailUuid: "u1", anchorUuid: "summary" },
		preservedMessages: { uuids: ["u1"], allUuids: ["u1", "unresolved"] }
	} }, ...attachments.map(attachment => ({ type: "attachment", attachment })),
	{ type: "user", uuid: "summary", isCompactSummary: true, message: { content: "private-summary" } }]);
	const { trace } = await readSource(plugin, root);
	const boundary = trace.entities.find(e => e.kind === "compaction")!;
	assert.deepEqual([boundary.attributes?.headUuid, boundary.attributes?.tailUuid], ["u1", "u1"]);
	assert.deepEqual([boundary.attributes?.preservedCount, boundary.attributes?.referenceCount], [1, 2]);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.claude.record.references" && r.from.id === boundary.id).length, 1);
	const contexts = trace.entities.filter(e => e.kind === "claude.attachment");
	assert.ok(contexts.every(e => caption(plugin, e.label) !== "会话附件"));
	assert.equal(contexts[0]?.attributes?.planExists, false);
	assert.equal(contexts[2]?.attributes?.bypass, false);
	assert.equal(contexts[5]?.attributes?.attachedLines, 4);
	assert.equal(contexts[8]?.attributes?.invokedSkills, 1);
	assert.equal(trace.revisions.length, 0);
	assert.equal(trace.entities.find(e => e.kind === "context")?.text, "private-summary");
	assert.match(contexts[0]!.evidence[0]!.raw!, /private-plan/);
	assert.match(contexts[5]!.evidence[0]!.raw!, /private-lines/);
	assert.match(contexts[7]!.evidence[0]!.raw!, /private-memory/);
});

test("上下文附件在证据中保留普通字段，只遮盖凭据值，提醒不产生独立用量", async t => {
	// 摘要沿用已核实的统计项，正文和未识别字段留在各自的物理证据
	const attachments = [
		{ type: "environment", snapshot: { platform: "win32", env: { HOME: "demo", SERVICE_TOKEN: "private-token-value" }, isGitRepo: true, isWorktree: false, additionalWorkingDirectories: ["private-dir"] } },
		{ type: "model", identity: { modelId: "claude-example", description: "private-model" } },
		{ type: "agent_listing_delta", addedTypes: ["private-name"], removedTypes: [], builtInTypes: ["private-built-in"], isInitial: true },
		{ type: "skill_listing", skillCount: 0, names: ["private-skill"] },
		{ type: "total_tokens_reminder", text: "private-tokens 90" },
		{ type: "instructions", files: ["private-file"] }, { type: "session_context", context: { gitStatus: "private-git" } },
		{ type: "date", date: "2026-01-01" }, { type: "remote_session_change", managedCommit: false, managedPr: true },
		{ type: "prompt_snapshot", systemPrompt: ["private-prompt", "private-message"] },
		{ type: "task_reminder", content: ["private-task"] },
		{ type: "model", identity: { modelId: "private-alias" } }, { type: "date", date: "private-date" }, { type: "task_reminder" }
	];
	const { root } = fixture(t, [prompt, ...attachments.map(item => ({ type: "attachment", attachment: { text: "private-body", ...item } }))]);
	const { trace } = await readSource(plugin, root);
	const contexts = trace.entities.filter(e => e.kind === "claude.attachment");
	assert.deepEqual(contexts.map(e => e.attributes?.sourceType), attachments.map(item => item.type));
	assert.equal(new Set(contexts.slice(0, 11).map(e => caption(plugin, e.label))).size, 11);
	assert.ok(contexts.every(e => caption(plugin, e.label) !== "会话附件" && e.attributes?.explanation && e.evidence[0]?.projected));
	assert.deepEqual(contexts.filter(e => e.attributes?.masked).map(e => caption(plugin, e.label)), [caption(plugin, contexts[0]!.label)]);
	const fields = contexts.map(e => e.attributes);
	assert.deepEqual([fields[0]?.platform, fields[0]?.extraDirectoryCount, fields[0]?.isWorktree, fields[1]?.model], ["win32", 1, false, "claude-example"]);
	assert.deepEqual([fields[2]?.addedTypes, fields[2]?.removedTypes, fields[2]?.builtInTypes, fields[3]?.skillCount], [1, 0, 1, 0]);
	assert.deepEqual([fields[5]?.instructionFiles, fields[6]?.hasGitStatus, fields[7]?.date], [1, true, "2026-01-01"]);
	assert.deepEqual([fields[8]?.managedCommit, fields[8]?.managedPr, fields[9]?.promptParts, fields[10]?.itemCount], [false, true, 2, 1]);
	assert.deepEqual([fields[11]?.model, fields[12]?.date, fields[13]?.itemCount], [undefined, undefined, undefined]);
	assert.equal(trace.measurements.length, 0);
	assert.equal(trace.entities.filter(e => e.kind === "message.user").length, 1);
	assert.deepEqual(JSON.parse(contexts[0]!.evidence[0]!.raw!).attachment.snapshot.env, { HOME: "demo", SERVICE_TOKEN: "〔内容已遮盖〕" });
	assert.match(contexts[9]!.evidence[0]!.raw!, /private-prompt/);
	assert.doesNotMatch(JSON.stringify(trace), /private-token-value/);
});

test("草稿和内部记录保留原有类型，附件二进制不进入文本证据", async t => {
	const { root } = fixture(t, [{ type: "custom-title", customTitle: "人工标题" }, { type: "ai-title", aiTitle: "旧标题" },
		{ type: "last-prompt", lastPrompt: "保密草稿" }, { type: "atis-latch", uuid: "internal", body: "保密状态" },
		{ ...prompt, message: { content: [{ type: "text", text: "检查附件" }, { type: "image", source: "保密图片" },
			{ type: "document", source: { type: "base64", data: "保密文档" } }] } },
		{ type: "attachment", attachment: { type: "future_attachment", text: "保密附件" } },
		{ type: "progress", toolUseID: "cmd", data: { type: "bash_progress", body: "保密进度" } },
		{ type: "system", subtype: "permission_request", decision: "ask", content: "保密权限" },
		{ ...prompt, origin: { kind: "task-notification" }, message: { content: "保密任务" } },
		assistant("a1", "m", [{ type: "thinking", thinking: "保密思考" }]),
		{ ...prompt, message: { content: "[Request interrupted by user]" } }]);
	const { trace, sessions } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "人工标题");
	assert.deepEqual(trace.entities.filter(e => String(e.attributes?.sourceType).endsWith("-title")).map(e => e.attributes?.preview),
		["人工标题", "旧标题"]);
	assert.equal(trace.entities.find(e => caption(plugin, e.label) === "atis-latch")?.attributes?.uuid, "internal");
	assert.equal(trace.entities.find(e => e.kind === "permission")?.attributes?.decision, "ask");
	assert.equal(trace.entities.find(e => caption(plugin, e.label) === "progress")?.attributes?.preview, "bash_progress");
	assert.equal(trace.entities.find(e => caption(plugin, e.label) === "会话附件")?.attributes?.attachmentType, "future_attachment");
	const document = trace.entities.find(e => caption(plugin, e.label) === "文档输入")!;
	assert.equal(document.evidence[0]?.pointer, "/message/content/2");
	const turns = trace.entities.filter(e => e.kind === "turn");
	assert.equal(turns.length, 1);
	assert.equal(turns[0]?.status, "cancelled");
	assert.equal(turns[0]?.attributes?.turnEndReason, "user_interrupt");
	assert.equal(turns[0]?.attributes?.observedEnd, undefined);
	assert.ok(trace.relations.some(r => r.from.id === turns[0]?.id && r.to.id === document.id && r.kind === "contains"));
	assert.match(trace.entities.find(e => e.attributes?.sourceType === "last-prompt")!.evidence[0]!.raw!, /保密草稿/);
	assert.ok(!trace.entities.some(e => e.kind === "message.user" && e.text?.includes("保密草稿")));
	assert.equal(trace.entities.find(e => e.kind === "claude.thinking")?.text, "保密思考");
	assert.doesNotMatch(JSON.stringify(trace), /保密(?:图片|文档)/);
});

test("图文混排只登记一次提问，保留所有原始块和快照引用，纯附件也有一处发言定位", async t => {
	const image = { type: "image", source: { type: "base64", data: "保密图片" } };
	const { root } = fixture(t, [
		{ ...prompt, message: { content: [image, { type: "text", text: "比较" }, image, { type: "text", text: "价格" }] } },
		{ type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: {} } },
		{ ...prompt, uuid: "u2", message: { content: [image, image] } }
	]);
	const { trace } = await readSource(plugin, root);
	const messages = trace.entities.filter(e => e.kind === "message.user");
	assert.deepEqual(messages.map(e => caption(plugin, e.label)), ["用户", "图片输入"]);
	assert.equal(messages[0]?.text, "比较\n价格");
	assert.equal(messages[0]?.attributes?.textBlockCount, 2);
	assert.deepEqual(messages.map(e => e.attributes?.imageCount), [2, 2]);
	assert.deepEqual(messages[0]?.evidence.map(ev => ev.block), [0, 1, 2, 3]);
	assert.equal(trace.entities.filter(e => e.kind === "claude.attachment" && caption(plugin, e.label) === "图片输入").length, 4);
	assert.equal(trace.diagnostics.length, 0);
	assert.ok(trace.relations.some(r => r.from.id === trace.entities.find(e => e.kind === "file")?.id
		&& r.to.id === messages[0]?.id && r.kind === "plugin.claude.record.references"));
	assert.ok(!JSON.stringify(trace).includes("保密"));
});

test("用户、工具和助手图片各归属出现的消息或回执，内部消息和同一文件副本不重复登记", async t => {
	const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "hidden-bytes" } };
	const path = "D:\\demo\\hidden-file.png";
	const { root } = fixture(t, [
		{ ...prompt, message: { content: [image, { type: "text", text: "核对截图" }, image] } },
		assistant("a1", "m1", [{ type: "tool_use", name: "Read", id: "read", input: {} }]),
		{ ...result("read", { type: "image", file: { base64: "hidden-copy", filePath: path } }),
			message: { content: [{ type: "tool_result", tool_use_id: "read", content: [{ type: "text", text: "已读取" }, image] }] } },
		assistant("a2", "m2", [{ type: "text", text: "输出" }, image, { type: "text", text: "结束" }]),
		assistant("a3", "m3", [image, { type: "image", source: { type: "url", url: "https://hidden-example.invalid" } }]),
		{ ...prompt, isMeta: true, message: { content: [image] } },
		result("missing", { type: "image", file: { filePath: path } }),
		assistant("a4", "m4", [{ ...image, isHidden: true }]),
		{ ...result("fallback", { type: "image", file: { filePath: path } }),
			message: { content: [{ type: "tool_result", tool_use_id: "fallback", content: [{ type: "image" }] }] } },
		{ ...result("private", { type: "image", file: { filePath: path } }),
			message: { content: [{ type: "tool_result", tool_use_id: "private", content: [{ ...image, hidden: true }] }] } }
	]);

	// 通过只读上下文观察登记值，原文证据仍只允许包含类型和同级文本
	const seen: unknown[] = [];
	const { trace } = await readSource({ ...plugin, source: {
		...plugin.source!,
		/**
		 * 以实际入口和原始行号记录回调
		 * @param ctx 合成来源的只读服务
		 * @param entry 本次测试的主会话入口
		 */
		open(ctx: IPluginContext, entry: IEntryPoint) {
			return plugin.source.open({ ...ctx,
				image: (id, ref, value, source) => seen.push([id, ref.line, value, source])
			}, entry);
		},
	} }, root);
	const user = trace.entities.find(row => row.kind === "message.user")!;
	const tools = trace.entities.filter(row => row.kind === "tool.result");
	const replies = trace.entities.filter(row => row.kind === "message.assistant");
	assert.deepEqual(seen, [
		[user.id, 1, image.source.data, undefined],
		[user.id, 1, image.source.data, undefined],
		[tools[0]!.id, 3, image.source.data, undefined],
		[replies[0]!.id, 4, image.source.data, undefined],
		[replies[2]!.id, 5, image.source.data, undefined],
		[replies[2]!.id, 5, undefined, undefined],
		[tools[1]!.id, 7, path, "file"],
		[tools[2]!.id, 9, path, "file"]
	]);
	assert.deepEqual(replies[0]!.evidence.map(ref => ref.block), [0, 1]);
	assert.equal(tools[0]!.attributes?.output, "已读取");
	assert.doesNotMatch(JSON.stringify(trace), /hidden-/);
});

test("大图截断目录前缀时仍可找到标题，累计成本保留零值和原生计时", async t => {
	const { root } = fixture(t, [
		{ type: "queue-operation", operation: "enqueue", content: "图".repeat(70000) },
		prompt, { type: "custom-title", customTitle: "图片检查" },
		{ type: "cost-state", totalCostUSD: 0, startTime: 123, totalAPIDuration: 800, totalAPIDurationWithoutRetries: 500,
			totalDuration: 900, totalToolDuration: 0, totalLinesAdded: 0, totalLinesRemoved: -1 }
	]);
	const { sessions, trace } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "图片检查");
	assert.equal(sessions[0]?.client, "UED");
	const attrs = trace.entities.find(e => e.kind === "claude.cost")!.attributes!;
	assert.deepEqual([attrs.costStartTime, attrs.totalAPIDuration, attrs.totalAPIDurationWithoutRetries, attrs.totalDuration,
		attrs.totalToolDuration, attrs.totalLinesAdded, attrs.totalLinesRemoved], [123, 800, 500, 900, 0, 0, undefined]);
});

test("模型观察显示已记录的明文，签名和密文除外，内部上下文不进入助手发言", async t => {
	const { root } = fixture(t, [prompt,
		assistant("a1", "m", [{ type: "thinking", thinking: "保密文本", signature: "保密签名" },
			{ type: "text", text: "开始读取" }, { type: "redacted_thinking", data: "保密密文" }]),
		{ type: "assistant", uuid: "a2", message: { id: "m", stop_reason: "tool_use",
			content: [{ type: "tool_use", id: "k", name: "Read", input: {} }] } },
		result("k", {}, "a2"),
		{ ...prompt, uuid: "n", turnCompanion: true, isMeta: true, sourceToolUseID: "k",
			message: { content: [{ type: "text", text: "保密补充" }, { type: "text", text: "保密说明" }] } }
	]);
	const { trace } = await readSource(plugin, root);
	const parts = trace.entities.filter(e => e.kind === "claude.thinking");
	const model = trace.entities.find(e => e.kind === "model")!;
	assert.deepEqual(parts.map(e => e.evidence[0]?.block), [0, 2]);
	assert.deepEqual(parts.map(e => e.text), ["保密文本", undefined]);
	assert.deepEqual(parts.map(e => e.attributes?.masked), [false, true]);
	assert.ok(parts.every(e => e.attributes?.track === "model"
		&& trace.relations.some(r => r.kind === "contains" && r.from.id === model.id && r.to.id === e.id)));
	assert.equal(trace.entities.find(e => e.kind === "message.assistant")?.attributes?.phase, "commentary");
	const companion = trace.entities.find(e => e.attributes?.turnCompanion)!;
	assert.deepEqual(companion.evidence.map(r => r.pointer), ["/message/content/0", "/message/content/1"]);
	assert.ok(trace.relations.some(r => r.kind === "plugin.claude.record.references" && r.from.id === companion.id
		&& r.to.id === trace.entities.find(e => e.kind === "tool")?.id));
	assert.equal(companion.text, "保密补充\n保密说明");
	assert.doesNotMatch(JSON.stringify(trace), /保密(?:签名|密文)/);
});

test("同一响应的后续有效停止时刻替代较早分块，其他响应不覆盖，停止序列不表示任务成功", async t => {
	const first = "2026-01-02T03:04:05.000Z";
	const last = "2026-01-02T03:04:08.000Z";
	const { root } = fixture(t, [prompt,
		{ ...assistant("a1", "m", [], 0, true), timestamp: first },
		{ ...assistant("a2", "m", [{ type: "text", text: "完成" }], 2, true), timestamp: last },
		{ ...assistant("a3", "other", [], 0, true), timestamp: "2026-01-02T03:04:10.000Z" },
		{ ...prompt, uuid: "u2" }, { type: "assistant", message: { id: "m2", stop_reason: "stop_sequence", stop_sequence: "保密序列" } }
	]);
	const { trace } = await readSource(plugin, root);
	const turns = trace.entities.filter(e => e.kind === "turn");
	assert.equal(turns[0]?.attributes?.observedEnd, Date.parse(last));
	assert.deepEqual(turns[0]?.evidence.map(e => e.line), [1, 3]);
	assert.equal(turns[1]?.attributes?.turnEndReason, "stop_sequence");
	assert.equal(turns[1]?.status, undefined);
	assert.ok(trace.entities.some(e => e.kind === "model" && e.evidence.some(ref => ref.raw?.includes("保密序列"))));
});

test("工具按用途展示范围、搜索和命令，区分拒绝、取消、后台启动和行级回执歧义", async t => {
	const tools = [
		{ name: "Read", input: { file_path: "demo.ts", offset: 3, limit: 40 } },
		{ name: "Grep", input: { pattern: "runTests", path: "src", glob: "*.ts" } },
		{ name: "Bash", input: { command: "pnpm check" } },
		{ name: "Task", input: { description: "核对配置" } },
		{ name: "Glob", input: { pattern: "*.ts" } },
		{ name: "WebSearch", input: { query: "测试框架" } }
	].map((item, i) => ({ ...item, id: String(i), type: "tool_use" }));
	const { root } = fixture(t, [prompt, assistant("a1", "first", tools),
		result("3", { status: "async_launched" }), result("2", { interrupted: true, stdout: "检查已停止", durationMs: 63.5,
			attachment: { text: "回执中的附件" }, draft: "回执中的草稿" }),
		{ ...result("1"), toolDenialKind: "user-rejected" }, result("0"),
		{ type: "user", toolUseResult: { exitCode: 2, durationMs: 100 }, toolDenialKind: "user-rejected",
			message: { content: ["4", "5"].map(id => ({ type: "tool_result", tool_use_id: id, content: "返回 " + id })) } },
		result("missing", { exitCode: 1 })]);
	const { trace } = await readSource(plugin, root);
	const calls = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(calls.map(e => e.attributes?.preview),
		["demo.ts", "runTests · src · *.ts", "pnpm check", "核对配置", "*.ts", "测试框架"]);
	assert.deepEqual(previews(calls[0])?.map(ref => ref.args), [{ start: 3 }, { count: 40 }]);
	const replies = calls.map(call => replyTo(trace, call));
	assert.deepEqual(replies.map(e => e.status), ["success", "denied", "cancelled", "success", "success", "success"]);
	assert.equal(replies[1]?.attributes?.denialKind, "user-rejected");
	assert.equal(replies[2]?.attributes?.interrupted, true);
	assert.equal(JSON.parse(replies[2]!.evidence[0]!.raw!).receipt.stdout, "检查已停止");
	assert.equal(replies[2]?.facts?.[0]?.reported?.[0]?.ms, 63.5);
	assert.match(replies[2]!.evidence[0]!.raw!, /回执中的附件/);
	assert.ok(!trace.entities.some(e => e.kind.startsWith("message.") && e.text?.includes("回执中的草稿")));
	assert.equal(calls[3]?.attributes?.track, "agent");

	// 乱序回执继承各自调用的用途，缺少声明的返回不能根据行级退出码推断用途
	const results = trace.entities.filter(e => e.kind === "tool.result");
	assert.deepEqual(results.map(e => e.attributes?.track), ["agent", "command", undefined, undefined, undefined, undefined, undefined]);
	assert.equal(replies[4]?.attributes?.exitCode, undefined);
	assert.equal(replies[5]?.facts?.[0]?.reported, undefined);
	assert.equal(trace.entities.filter(e => e.kind === "permission").length, 1);
	assert.equal(trace.entities.find(e => e.kind === "permission")?.attributes?.callEntity, calls[1]?.id);
	assert.equal(results[2]?.attributes?.callEntity, calls[1]?.id);
	assert.equal(trace.diagnostics.length, 1);
	assert.equal(trace.entities.find(e => e.id === trace.diagnostics[0]?.entity)?.attributes?.callId, "missing");
});

test("仅以本轮的明确停止标记记录结束依据，迟到记录、工具派发和相邻轮次不能推断耗时", async t => {
	const start = "2026-01-15T01:00:01.000Z";
	const end = "2026-01-15T01:00:03.000Z";
	const completed = { ...assistant("a1", "first", [], 4, true), timestamp: end };

	// 三轮分别验证有效结束、跨轮复用消息标识和结束时间倒退
	const { root } = fixture(t, [{ ...prompt, timestamp: start }, completed, { ...completed, uuid: "a2" },
		{ ...prompt, uuid: "u2", timestamp: end }, { type: "assistant", message: { id: "second", stop_reason: "tool_use" } }, completed,
		{ ...prompt, uuid: "u3", timestamp: end }, { ...assistant("a3", "third", [], 1, true), timestamp: start }]);
	const { trace } = await readSource(plugin, root);
	const turns = trace.entities.filter(e => e.kind === "turn");
	assert.deepEqual(turns.map(e => e.attributes?.turnEndReason), ["end_turn", undefined, "end_turn"]);
	assert.deepEqual(turns.map(e => e.attributes?.observedEnd), [Date.parse(end), undefined, undefined]);
	assert.deepEqual(turns.map(e => e.evidence.map(item => item.line)), [[1, 2], [4], [7, 8]]);
	assert.equal(JSON.parse(turns[0]!.evidence[1]!.raw!).stop_reason, "end_turn");
	assert.ok(turns.every(e => e.duration === undefined && e.end === undefined && e.status === undefined));
});

test("停止原因可晚于用量，费用和重试保留零值，缺少备份不从工作目录补全", async t => {
	const { root } = fixture(t, [prompt, assistant("a1", "msg", [], 10),
		{ type: "assistant", uuid: "a2", message: { id: "msg", stop_reason: "end_turn" } },
		{ type: "system", subtype: "api_error", error: { status: 429, body: "私有错误" }, retryAttempt: 0, maxRetries: 3, retryInMs: 0 },
		{ type: "cost-state", totalCostUSD: 0, hasUnknownModelCost: false }, { type: "cost-state", totalCostUSD: 1, hasUnknownModelCost: true },
		{ type: "cost-state" }, { type: "file-history-delta", trackingPath: "a.ts", backup: { backupFileName: "sample@v1" } }]);
	const { trace } = await readSource(plugin, root);
	assert.equal(trace.entities.find(e => e.kind === "model")?.attributes?.stopReason, "end_turn");
	assert.deepEqual(trace.measurements.filter(m => m.metric === "tokens.output").map(m => m.value), [10]);
	const error = trace.entities.find(e => e.kind === "claude.apiError")!;
	assert.equal(error.attributes?.preview, "HTTP 429 · 0 ms 后重试");
	assert.equal(error.attributes?.retry, 0);
	assert.match(trace.entities.find(e => e.kind === "claude.apiError")!.evidence[0]!.raw!, /私有错误/);
	const costs = trace.entities.filter(e => e.kind === "claude.cost");
	assert.deepEqual(costs.map(e => e.attributes?.pricingIncomplete), [false, true, undefined]);
	assert.deepEqual(costs.map(e => e.attributes?.cost), [0, 1, undefined]);
	const values = trace.measurements.filter(m => m.metric === "cost.usd");
	assert.deepEqual(values.map(m => m.value), [0, 1]);
	assert.ok(values.every(m => m.mode === "estimate" && m.deduplicationKey === sessionId));
	assert.equal(trace.revisions[0]?.before, undefined);
	assert.ok(trace.diagnostics.some(d => caption(plugin, d.message).includes("缺少对应备份")));
});

test("目录和回放都排除缺少旁支标记的子代理记录，时间异常仍可按原行定位", async t => {
	// 子代理记录在前，且未写 isSidechain，只有 agentId 能排除其标题、客户端和工作目录
	const child = { ...prompt, agentId: "worker", entrypoint: "cli", cwd: "D:\\child", message: { content: "子任务说明" } };
	const { root } = fixture(t, [child, { ...prompt, timestamp: { toString: 0 } },
		{ type: "file-history-snapshot", snapshot: { timestamp: { toString: 0 } } },
		{ type: "queue-operation", operation: "enqueue", timestamp: "2026-01-15T01:00:00.000Z" }]);
	const { sessions, trace } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "检查库存");
	assert.equal(sessions[0]?.workspace, prompt.cwd);
	assert.equal(sessions[0]?.client, "UED");
	assert.equal(trace.diagnostics[0]?.evidence?.[0]?.line, 1);
	assert.equal(trace.entities.find(e => e.kind === "turn")?.start, undefined);
	assert.equal(trace.entities.find(e => e.kind === "file")?.start, undefined);
	assert.equal(trace.entities.at(-1)?.start, Date.parse("2026-01-15T01:00:00.000Z"));
	assert.equal(trace.entities.at(-1)?.evidence[0]?.line, 4);
});

test("标题、用户正文和回执保留非敏感部分，草稿证据不得创建新提问", async t => {
	const title = "检查 token=private-title 后重试";
	const { root } = fixture(t, [
		{ type: "custom-title", customTitle: title },
		{ type: "last-prompt", lastPrompt: "未发送 password=private-draft" },
		{ ...prompt, message: { content: "HOME=/demo password=private-ask --retry" } },
		assistant("a1", "m", [{ type: "tool_use", name: "Bash", id: "tool", input: { command: "pwd" } }]),
		result("tool", { stdout: "ok token=private-out 结束", stderr: "提示 api_key=private-error 完成" })
	]);
	const { trace, sessions } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "检查 token=〔内容已遮盖〕 后重试");
	assert.deepEqual(trace.entities.filter(row => row.kind === "message.user").map(row => row.text), ["HOME=/demo password=〔内容已遮盖〕 --retry"]);
	const receipt = trace.entities.find(row => row.kind === "tool.result")!;
	assert.equal(JSON.parse(receipt.evidence[0]!.raw!).receipt.stdout, "ok token=〔内容已遮盖〕 结束");
	assert.match(trace.entities.find(row => row.attributes?.sourceType === "last-prompt")!.evidence[0]!.raw!, /未发送 password=〔内容已遮盖〕/);
	assert.doesNotMatch(JSON.stringify({ trace, sessions }), /private-/);
});

test("工具参数和命令仅替换敏感值，草稿和附件文本保留在参数内", async t => {
	const calls = [
		{ name: "Grep", input: { pattern: "timeout", path: "src", draft: "private-draft", attachments: [{ text: "private-attachment" }],
			options: { reasoningText: "private-thought", reasoning_content: "private-other", apiKey: "private-key", limit: 0 },
			items: [{ kind: "document", text: "private-document" }, { type: "thinking", text: "private-thinking" }, false] } },
		{ name: "Bash", input: { command: "x".repeat(150) + " token=private-command --mode check" } },
		{ name: "Agent", input: { description: JSON.stringify({ attachments: [{ text: "private-text" }] }) } },
	].map((item, i) => ({ type: "tool_use", id: "call-" + i, ...item }));
	const { root } = fixture(t, [prompt, assistant("a1", "m", calls)]);
	const { trace } = await readSource(plugin, root);
	const tools = trace.entities.filter(e => e.kind === "tool");
	assert.doesNotMatch(JSON.stringify(trace), /private-key|private-command/);
	assert.deepEqual(tools[0]?.attributes?.input, { pattern: "timeout", path: "src", draft: "private-draft", attachments: [{ text: "private-attachment" }],
		options: { reasoningText: "private-thought", reasoning_content: "private-other", apiKey: "〔内容已遮盖〕", limit: 0 },
		items: [{ kind: "document", text: "private-document" }, { type: "thinking", text: "private-thinking" }, false] });
	assert.deepEqual(JSON.parse(tools[0]!.evidence[0]!.raw!).input, tools[0]?.attributes?.input);
	assert.deepEqual(tools.map(e => e.attributes?.preview), ["timeout · src", "x".repeat(150) + " token=〔内容已遮盖〕 --mode check",
		JSON.stringify({ attachments: [{ text: "private-text" }] })]);
});
