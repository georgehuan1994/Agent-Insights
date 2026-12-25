import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPluginV2 } from "@agent-insights/testing";
import { operationPage } from "../packages/engine/operation-query.js";
import { project } from "../packages/engine/projection.js";
import { statistics } from "../packages/engine/statistics.js";
import claude from "../plugins/claude-code/index.js";

const sessionId = "123e4567-e89b-42d3-a456-426614174005";

/**
 * 通过正式插件发现、解码、暂存并投影只含合成内容的主文件
 * @param t 测试上下文
 * @param records 按物理行排列的工具调用及辅助记录
 */
async function replay(t: TestContext, records: object[]) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-claude-m5-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const folder = join(root, "projects", "D--demo");
	mkdirSync(folder, { recursive: true });
	const input = { type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "核对演示项目" } };
	writeFileSync(join(folder, sessionId + ".jsonl"), [input, ...records].map(row => JSON.stringify({ sessionId, ...row })).join("\n"));
	const { trace, partial } = await readPluginV2(claude, root);
	assert.ok(trace);
	assert.deepEqual(partial, []);
	const projection = project(trace);
	const facts = trace.entities.flatMap(row => row.facts ?? []);
	return { trace, projection, stats: statistics(projection), facts };
}

/**
 * 生成可独立核对的工具声明，故意在同一毫秒发出各项请求
 * @param id 原生调用键
 * @param name 真实工具协议名称
 * @param input 合成的结构化参数
 */
function request(id: string, name: string, input: object) {
	return { type: "assistant", uuid: "a" + id, timestamp: "2026-01-02T00:00:00Z", cwd: "D:\\demo",
		message: { id: "m" + id, stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] } };
}

/**
 * 以来源 UUID 和调用键共同限定结果归属
 * @param id 对应请求的调用键
 * @param toolUseResult 回执行内的工具上报值
 */
function response(id: string, toolUseResult?: object) {
	return { type: "user", uuid: "r" + id, sourceToolAssistantUUID: "a" + id, timestamp: "2026-01-02T00:00:02Z", toolUseResult,
		message: { content: [{ type: "tool_result", tool_use_id: id, content: "result-" + id }] } };
}

test("M5 Claude G04 允许后失败、运行前拒绝与权限提示分别归属，双耗时互不覆盖", async t => {
	const { facts, trace, projection, stats } = await replay(t, [
		request("command", "Bash", { command: "cat demo.ts", description: "查看目标文件" }),
		{ type: "attachment", timestamp: "2026-01-02T00:00:01Z",
			attachment: { type: "hook_permission_decision", hookEvent: "PermissionRequest", decision: "allow", toolUseID: "command" } },
		request("blocked", "Read", { file_path: "blocked.ts" }),
		{ ...response("blocked"), toolDenialKind: "permission-rule" },
		response("command", { durationMs: 0, exitCode: 2 }),
		{ type: "attachment", attachment: { type: "total_tokens_reminder" } },
	]);
	assert.deepEqual(stats.facts, { proposal: 0, invocation: 2, execution: 0, observation: 0, receipt: 2, effect: 0 });
	assert.deepEqual(projection.operations.map(item => [item.requestOutcome, item.durationMs]), [["failed", 2000], ["denied", 2000]]);
	assert.deepEqual(trace.entities.filter(row => row.kind === "permission").map(row => row.facts), [undefined, undefined]);
	assert.equal(trace.entities.at(-1)?.auxiliary, "reminder");
	const receipts = facts.filter(f => f.role === "receipt");
	assert.equal(receipts[0]!.result?.reasonCode, "permission-rule");
	assert.equal(receipts[1]!.result?.exitCode, 2);
	assert.equal(receipts[1]!.reported?.[0]?.ms, 0);
	assert.equal(facts[0]!.action?.command?.cwd, "D:\\demo");
	assert.equal(facts[0]!.action?.purposes?.[0]?.text, "查看目标文件");
	assert.equal(operationPage(projection, { q: "input:demo.ts output:result-command" }).total, 1);
	assert.equal(operationPage(projection, { q: "file:blocked.ts effect:read" }).total, 0);
});

test("M5 Claude G14 写入、编辑和多文件终端回执分别绑定修订，历史备份不计文件影响", async t => {
	const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] };
	const { facts, trace, stats } = await replay(t, [
		{ type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: { "a.ts": {} } } },
		{ type: "file-history-delta", snapshotMessageId: "u1", messageId: "aedit", trackingPath: "b.ts", backup: { version: 1 } },
		request("create", "Write", { file_path: "a.ts", content: "requested" }),
		response("create", { filePath: "a.ts", type: "create", content: "" }),
		request("edit", "MultiEdit", { file_path: "b.ts" }),
		response("edit", { filePath: "b.ts", originalFile: "old", structuredPatch: [hunk] }),
		request("batch", "Bash", { command: "custom-edit c.ts d.ts e.ts" }),
		response("batch", { bashEditDiff: { changedFiles: ["c.ts", "d.ts", "d.ts"] } }),
		request("unproven", "Edit", { file_path: "e.ts" }), response("unproven"),
	]);
	assert.equal(stats.facts.invocation, 4);
	assert.equal(stats.facts.execution, 0);
	assert.deepEqual(facts.filter(f => f.role === "effect").map(f => [f.change, f.artifact]),
		[["create", "a.ts"], ["modify", "b.ts"], ["modify", "c.ts"], ["modify", "d.ts"]]);
	assert.deepEqual(trace.revisions.map(row => row.kind), ["snapshot", "baseline", "change", "change", "change", "change"]);
	assert.equal(trace.revisions[2]?.after, "");
	assert.equal(trace.revisions[3]?.before, "old");
	assert.match(trace.revisions[3]!.patch!, /-old\n\+new/);
	assert.deepEqual(trace.relations.filter(edge => edge.kind === "materializes").map(edge => edge.to.id),
		trace.revisions.slice(2).map(revision => revision.id));
	assert.equal(trace.relations.filter(edge => edge.kind === "produces").length, 4);
});

test("M5 Claude G15 文件搜索、文本搜索、缓存回执与仅有请求目标的读取均不推断访问", async t => {
	const { facts, stats } = await replay(t, [
		request("grep", "Grep", { path: "src", pattern: "item", glob: "*.ts" }),
		request("files", "Glob", { path: "src", pattern: "**/*.ts" }),
		response("files", { numFiles: 2 }), response("grep", { numFiles: 0, numLines: 8 }),
		request("cached", "Read", { file_path: "src/demo.ts" }),
		response("cached", { type: "file_unchanged", file: { filePath: "src/demo.ts" } }),
		request("input", "Read", { file_path: "src/demo.ts", offset: 10, limit: 80 }), response("input"),
	]);
	assert.equal(stats.facts.effect, 0);
	const calls = facts.filter(fact => fact.role === "invocation");
	assert.deepEqual(calls.map(call => call.action?.kind), ["text.search", "file.search", "file.read", "file.read"]);
	assert.equal(calls[0]!.action?.glob, "*.ts");
	assert.equal(calls[1]!.action?.pattern, "**/*.ts");
	assert.deepEqual(calls[3]!.action?.targets?.[0]?.range, { firstLine: 10, lineCount: 80 });
	const results = facts.filter(fact => fact.role === "receipt");
	assert.deepEqual(results.slice(0, 2).map(f => f.result?.summaries?.find(part => part.primary)?.message.key),
		["matchedFiles", "returnedLineCount"]);
});

test("M5 Claude A2 无行级回执时，只有带来源且行号完整的 Read 结果可以确认读取", async t => {
	// 子流中的 Read 可能只有原始行号与正文，错误起点、行号间断、超出上限和缺少助手引用均不计入
	const outputs = ["  12\tleft\n  13\tright", "11\tleft", "12\tleft\n14\tright", "12\ta\n13\tb\n14\tc\n15\td", "12\tleft"];
	const { facts, trace } = await replay(t, outputs.flatMap((content, index) => {
		const id = "read" + index;
		const reply = response(id);
		return [request(id, "Read", { file_path: "src/demo.ts", offset: 12, limit: 3 }),
			{ ...reply, sourceToolAssistantUUID: index === 4 ? undefined : reply.sourceToolAssistantUUID,
				message: { content: [{ type: "tool_result", tool_use_id: id, content }] } }];
	}));
	const effects = facts.filter(fact => fact.role === "effect");
	assert.equal(effects.length, 1);
	assert.deepEqual(effects[0]!.action?.targets?.[0]?.range, { firstLine: 12, lineCount: 2 });
	const row = trace.entities.find(item => item.kind === "tool.result")!;
	assert.equal(row.attributes?.receipt, undefined);
	assert.equal(row.attributes?.readSource, "numberedOutput");
	assert.equal(row.evidence[0]?.line, 3);
});

test("M5 Claude 后台启动回执结束请求，延迟失败通知只结束独立任务", async t => {
	const notice = "<task-notification>\n<task-id>job123</task-id>\n<tool-use-id>run</tool-use-id>\n"
		+ "<output-file>/demo/job123.output</output-file>\n<status>failed</status>\n<summary>演示任务失败</summary>\n</task-notification>";
	const { facts, projection, trace } = await replay(t, [
		request("run", "Bash", { command: "pnpm test" }), response("run", { backgroundTaskId: "job123" }),
		{ type: "user", origin: { kind: "task-notification", producer: "session-task" }, turnOrigin: "task_notification",
			message: { role: "user", content: notice }, timestamp: "2026-01-02T00:01:00Z" },
	]);
	const [, receipt, task] = facts;
	assert.ok(receipt?.role === "receipt" && task?.role === "execution");
	assert.deepEqual([receipt.stage, receipt.finalForRequest, receipt.result?.outcome], ["accepted", true, "success"]);
	assert.equal(task.identity?.value, "job123");
	assert.deepEqual([task.unit, task.lifecycle, task.result?.outcome], ["task", "ended", "failed"]);
	assert.deepEqual([task.start, task.end], [undefined, undefined]);
	assert.deepEqual(task.evidence.map(i => trace.entities.find(e => e.kind === "tool.result")!.evidence[i]!.line), [3, 4]);
	assert.deepEqual(projection.operations.map(op => [op.requestOutcome, op.durationMs]), [["success", 2000]]);
});

test("M5 Claude 重复任务号不能合并两次独立启动，停止操作只关联唯一目标", async t => {
	const { trace, stats, facts } = await replay(t, [
		request("a", "Bash", { command: "pnpm test" }), response("a", { backgroundTaskId: "job" }),
		request("b", "Bash", { command: "pnpm test" }), response("b", { backgroundTaskId: "job" }),
		request("cancel", "TaskStop", { task_id: "job" }), response("cancel", { task_id: "job" }),
		request("c", "Bash", { command: "pnpm test" }), response("c", { backgroundTaskId: "unique" }),
		request("stop", "TaskStop", { task_id: "unique" }), response("stop", { task_id: "unique" }),
	]);
	assert.equal(stats.facts.execution, 3);
	assert.equal(stats.facts.invocation, 5);
	const links = trace.relations.filter(edge => edge.kind === "continues");
	const calls = facts.filter(item => item.role === "invocation");
	assert.deepEqual(links.map(edge => [edge.from.id, edge.to.id]), [[calls[4]!.id, calls[3]!.id]]);
	assert.equal(calls[4]?.mode, "cancel");
});
