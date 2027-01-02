import { readConversation } from "../../tests/fixtures/claude.js";
import { previews } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const sessionId = "123e4567-e89b-42d3-a456-426614174020";
const prompt = { type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "检查结果" } };

/**
 * 从独立临时目录读取合成的工具调用及回执
 * @param t 用于清理测试创建的文件
 * @param records 第一条用户输入之后的物理记录
 */
async function replay(t: TestContext, records: unknown[]) {
	const root = mkdtempSync(join(tmpdir(), "ai-receipts-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "projects", "D--demo");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, sessionId + ".jsonl"), [prompt, ...records].map(row => JSON.stringify(row)).join("\n"));
	const { trace } = await readConversation(root);
	return { trace, calls: trace.entities.filter(e => e.kind === "tool"), results: trace.entities.filter(e => e.kind === "tool.result") };
}

/**
 * 构造只含一次工具请求的助手行，使关联标识由调用序号唯一决定
 * @param id 从 1 开始的调用序号
 * @param name 原生工具名
 * @param input 公开的请求参数
 */
function request(id: number, name: string, input = {}) {
	return { type: "assistant", uuid: "a" + id, message: { id: "m" + id, content: [{ type: "tool_use", id: "call" + id, name, input }] } };
}

/**
 * 构造与指定声明匹配的单个结果块
 * @param id 调用序号
 * @param toolUseResult 行级回执
 */
function response(id: number, toolUseResult: unknown) {
	return { type: "user", uuid: "r" + id, sourceToolAssistantUUID: "a" + id, toolUseResult,
		message: { content: [{ type: "tool_result", tool_use_id: "call" + id, content: "已返回" }] } };
}

test("明确的后台启动回执优先于请求意图，停止必须核实同流唯一目标及双向任务标识", async t => {
	const { calls, results, trace } = await replay(t, [
		request(1, "Bash"), response(1, { backgroundTaskId: "job", timedOutAfterMs: 500, persistedOutputSize: 0, persistedOutputPath: "private-output" }),
		request(2, "TaskStop", { task_id: "job" }), response(2, { task_id: "job" }),
		request(3, "Agent"), response(3, { status: "async_launched", agentId: "worker" }),
		request(4, "TaskStop", { task_id: "worker" }), response(4, { task_id: "different" }),
		request(5, "Bash", { run_in_background: true }), response(5, { exitCode: 1, backgroundTaskId: "failed" }),
		request(6, "Bash"), response(6, { backgroundTaskId: "repeat" }),
		request(7, "Bash"), response(7, { backgroundTaskId: "repeat" }),
		request(8, "TaskStop", { task_id: "repeat" }), response(8, { task_id: "repeat" })
	]);
	assert.deepEqual(calls.map(e => e.status), ["pending", "success", "pending", "success", "failed", "pending", "pending", "success"]);
	assert.deepEqual(results.map(e => e.status), calls.map(e => e.status));
	assert.match(String(calls[0]?.attributes?.explanation), /结果待确认/);
	for (const e of [calls[0], results[0]]) {
		assert.equal(e?.attributes?.backgroundTaskId, "job");
		assert.equal(e?.attributes?.backgroundTask, true);
		assert.equal(e?.attributes?.status, "async_launched");
		assert.equal(e?.attributes?.timedOutAfterMs, 500);
		assert.equal(e?.attributes?.persistedOutputSize, 0);
	}
	assert.equal(results[1]?.attributes?.status, "stopped");
	assert.equal(calls[1]?.attributes?.taskId, "job");
	assert.equal(results[2]?.attributes?.agentId, "worker");
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.claude.record.references").map(r => [r.from.id, r.to.id]), [[calls[1]?.id, calls[0]?.id]]);
	assert.match(results[0]!.evidence[0]!.raw!, /private-output/);
	assert.doesNotMatch(JSON.stringify(calls[0]?.attributes), /private-output/);
});

test("终端多文件变更按明确路径建版本，缺少补丁、无效行范围和不可用状态均不补造正文", async t => {
	const hunk = { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+ok"] };
	const files = [{ filePath: "a.ts", created: true, hunks: [hunk] }, { filePath: "b.ts", hunks: [{ ...hunk, newLines: 3 }] }];
	const { trace, calls } = await replay(t, [
		request(1, "Bash"), response(1, { bashEditDiff: { changedFiles: ["a.ts", "b.ts", "c.ts", "c.ts"], files, moreFiles: 1 } }),
		request(2, "Bash"), response(2, { bashEditDiff: { unavailable: true, files, changedFiles: ["d.ts"] } }),
		request(3, "Bash"), response(3, { exitCode: 2, bashEditDiff: { files } })
	]);
	assert.deepEqual(trace.artifacts.map(a => a.path), ["a.ts", "b.ts", "c.ts"]);
	assert.deepEqual(trace.revisions.map(r => r.patch), ["@@ -0,0 +1,1 @@\n+ok", undefined, undefined]);
	assert.ok(trace.revisions.every(r => r.entity === calls[0]?.id && r.before === undefined && r.after === undefined));
	assert.equal(calls[0]?.attributes?.changedFileCount, 3);
	assert.equal(calls[0]?.attributes?.patchFileCount, 1);
	assert.equal(calls[1]?.attributes?.diffUnavailable, true);
	assert.equal(calls[1]?.attributes?.changedFileCount, undefined);
});

test("前向历史增量按检查点和精确声明匹配，同名异目录、父目录引用及未确认检查点保持独立", async t => {
	const path = "D:\\demo\\src\\a.ts";
	const delta = { type: "file-history-delta", snapshotMessageId: "u1", messageId: "a1", trackingPath: "src\\a.ts",
		backup: { backupFileName: null, version: 1 } };
	const { trace, calls } = await replay(t, [
		{ type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: {} } },
		delta, request(1, "Write", { file_path: path, content: "input" }), response(1, { filePath: path, type: "create", content: "actual" }),
		{ ...delta, trackingPath: "elsewhere\\a.ts" }, { ...delta, trackingPath: "src\\..\\src\\a.ts" }, { ...delta, snapshotMessageId: "missing" },
		{ ...prompt, uuid: "u2" }, { type: "file-history-snapshot", messageId: "u2", snapshot: { trackedFileBackups: { "src/a.ts": {} } } },
		request(2, "Read", { file_path: "D:/demo/src/a.ts" }), response(2, { type: "file_unchanged", file: { filePath: "D:/demo/src/a.ts" } })
	]);
	assert.deepEqual(trace.revisions.map(r => r.artifact), [path, "elsewhere\\a.ts", "src\\..\\src\\a.ts", "src\\a.ts", path, path]);
	assert.equal(trace.revisions.filter(r => r.after === "actual").length, 1);
	assert.equal(trace.revisions.filter(r => r.before !== undefined).length, 0);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.claude.record.references" && r.to.id === calls[0]?.id).length, 1);
	assert.equal(calls[0]?.attributes?.fileOperation, "create");
	assert.equal(calls[1]?.attributes?.fileOperation, "file_unchanged");
	assert.equal(calls[1]?.attributes?.readLineCount, undefined);
	assert.equal(trace.relations.find(r => r.kind === "plugin.claude.record.reads")?.to.id, path);
});

test("任务清单按已核实状态生成摘要，任务说明和未知状态仍保留在回执证据", async t => {
	const { calls, results, trace } = await replay(t, [
		request(1, "TaskCreate"), response(1, { task: { id: "1", subject: "private-title" } }),
		request(2, "TaskUpdate"), response(2, { taskId: "1", updatedFields: ["status"], success: true, statusChange: { from: "pending", to: "in_progress" } }),
		request(3, "TaskList"), response(3, { tasks: [{ description: "private-description" }] }),
		request(4, "TaskGet"), response(4, { task: { id: "1", status: "private-unrecognized" } }),
		request(5, "TaskUpdate"), response(5, { taskId: "1", updatedFields: [], success: false })
	]);
	for (const records of [calls, results]) {
		assert.equal(records[0]?.attributes?.taskItemId, "1");
		assert.equal(records[1]?.attributes?.previousTaskStatus, "pending");
		assert.equal(records[1]?.attributes?.taskStatus, "in_progress");
		assert.equal(records[1]?.attributes?.updatedFieldCount, 1);
		assert.equal(records[2]?.attributes?.storedTaskCount, 1);
		assert.equal(records[3]?.attributes?.taskStatus, undefined);
		assert.equal(records[4]?.attributes?.updatedFieldCount, 0);
		assert.equal(records[4]?.status, "failed");
	}

	// 新建、变更和列举各有一个主结果，未确认状态或更新失败时不能重复编号来暗示成功
	assert.deepEqual(results.map(item => previews(item)?.filter(ref => ref.primary).map(ref => ref.key) ?? []),
		[["taskItem"], ["inProgress"], ["taskCount"], [], []]);
	assert.match(results[2]!.evidence[0]!.raw!, /private-description/);
	assert.match(results[3]!.evidence[0]!.raw!, /private-unrecognized/);
	assert.doesNotMatch(JSON.stringify(trace.entities.map(e => e.attributes)), /private-/);
});
