import { replyTo } from "../../tests/fixtures/claude.js";
import { caption, readSource } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import plugin from "./index.js";

const sessionId = "123e4567-e89b-42d3-a456-426614174010";
const agentId = "agent123";
const origin = { kind: "task-notification", producer: "session-task" };

/**
 * 回放主会话与可选的单个子代理，委派由元数据和异步启动回执共同核实
 * @param t 当前测试的资源清理上下文
 * @param rows 主流合成记录
 * @param child 子流合成记录，省略时不创建子流
 */
async function fixture(t: TestContext, rows: unknown[], child?: unknown[]) {
	const root = mkdtempSync(join(tmpdir(), "claude-notification-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "projects", "D--demo");
	const children = join(project, sessionId, "subagents");
	mkdirSync(children, { recursive: true });
	writeFileSync(join(project, sessionId + ".jsonl"), rows.map(row => JSON.stringify({ sessionId, ...Object(row) })).join("\n"));
	if (child) {
		const path = join(children, "agent-" + agentId);
		writeFileSync(path + ".meta.json", JSON.stringify({ toolUseId: "delegate" }));
		writeFileSync(path + ".jsonl", child.map(row => JSON.stringify({ sessionId, agentId, isSidechain: true, ...Object(row) })).join("\n"));
	}
	return (await readSource(plugin, root)).trace;
}

/**
 * 生成已核对来源和返回时点的后台工具调用
 * @param name 派发工具或终端工具
 * @param id 当前流的原生调用标识
 * @param task 本地任务标识
 * @param output 旧式子流的启动提示，传入时省略结构化回执
 */
function launch(name: "Agent" | "Bash", id: string, task: string, output?: string) {
	const uuid = id + "-source";
	const toolUseResult = name === "Agent" ? { agentId: task, status: "async_launched" } : { backgroundTaskId: task };
	return [
		{ type: "assistant", uuid, timestamp: "2026-01-02T00:00:00Z",
			message: { id: uuid, content: [{ type: "tool_use", id, name, input: {} }] } },
		{ type: "user", uuid: id + "-return", sourceToolAssistantUUID: uuid, timestamp: "2026-01-02T00:00:01Z",
			toolUseResult: output ? undefined : toolUseResult,
			message: { content: [{ type: "tool_result", tool_use_id: id, content: output ?? "已在后台启动" }] } },
	];
}

/**
 * 生成已知的会话任务通知格式，摘要和输出地址不得复制到通知活动
 * @param task 任务标识，如 `job123`
 * @param id 原生调用标识，省略时模拟重复交付的代理通知
 * @param status 客户端报告的终态
 */
function body(task: string, id?: string, status = "completed") {
	const call = id ? "<tool-use-id>" + id + "</tool-use-id>\n" : "";
	return "<task-notification>\n<task-id>" + task + "</task-id>\n" + call
		+ "<output-file>/private-dir/" + task + ".output</output-file>\n<status>" + status + "</status>\n"
		+ "<summary>private-summary</summary>\n<result>private-content</result>\n</task-notification>";
}

/**
 * 生成带有可信客户端来源的直接交付行
 * @param content 合成通知消息
 */
function direct(content: string) {
	return { type: "user", origin, turnOrigin: "task_notification", message: { role: "user", content },
		timestamp: "2026-01-02T00:01:00Z" };
}

test("排队终态、运行快照和命令启动各有证据，后台失败不能覆盖启动回执的计时", async t => {
	const trace = await fixture(t, [
		...launch("Bash", "run", "job123"),
		{ type: "attachment", attachment: { type: "task_status", taskId: "job123", taskType: "local_bash", status: "running" } },
		{ type: "queue-operation", operation: "remove", commandUuid: "cmd", deliveryId: "batch" },
		{ type: "attachment", attachment: { type: "queued_command", origin, source_uuid: "cmd", delivery_id: "batch",
			prompt: body("job123", "run", "failed"), usage: { totalTokens: 20, toolUses: 1 } } },
	]);
	const call = trace.entities.find(item => item.kind === "tool")!;
	const result = trace.entities.find(item => item.kind === "tool.result")!;
	const notice = trace.entities.find(item => item.attributes?.origin === "task-notification")!;
	const snapshot = trace.entities.find(item => item.attributes?.attachmentType === "task_status")!;
	// 启动成功和后台任务失败由不同证据证明
	const launchReceipt = result.facts?.find(f => f.role === "receipt");
	assert.equal(launchReceipt?.stage, "accepted");
	assert.equal(launchReceipt?.result?.outcome, "success");
	assert.deepEqual(launchReceipt?.evidence, [0]);
	assert.equal(result.facts?.find(f => f.role === "execution")?.result?.outcome, "failed");
	assert.equal(result.start, Date.parse("2026-01-02T00:00:01Z"));
	assert.equal(result.attributes?.notificationStatus, "failed");
	assert.equal(result.attributes?.notificationEntity, notice.id);
	assert.equal(call.evidence.length, 1);
	assert.equal(result.status, "success");
	assert.equal(result.attributes?.status, "async_launched");
	assert.equal(notice.attributes?.callEntity, call.id);
	assert.equal(notice.attributes?.notificationTokens, 20);
	assert.equal(notice.status, "failed");
	assert.deepEqual(notice.evidence.map(ref => ref.line), [5, 4]);
	assert.equal(snapshot.attributes?.taskStatus, "running");
	assert.equal(snapshot.status, undefined);
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.claude.record.references" && r.to.id === call.id).map(r => r.from.id), [snapshot.id, notice.id]);
	assert.match(notice.evidence[0]!.raw!, /private-content/);
	assert.doesNotMatch(JSON.stringify(call.attributes), /private-content|<task-notification>/);
});

test("代理重复通知仅采用完整标识作为终态依据，保留两次通知和代理委派关系", async t => {
	const trace = await fixture(t, [
		...launch("Agent", "delegate", agentId), direct(body(agentId)), direct(body(agentId, "delegate")),
	], [{ type: "user", message: { content: "核对库存" } }]);
	const call = trace.entities.find(item => item.kind === "tool")!;
	const agent = trace.entities.find(item => item.kind === "agent")!;
	const notices = trace.entities.filter(item => item.attributes?.origin === "task-notification");
	const receipt = replyTo(trace, call);
	assert.equal(receipt.facts?.find(f => f.role === "execution")?.result?.outcome, "success");
	assert.equal(agent.status, "success");
	assert.equal(notices.length, 2);
	assert.equal(agent.attributes?.notificationEntity, notices[1]?.id);
	assert.equal(receipt.attributes?.notificationEntity, notices[1]?.id);
	assert.equal(trace.relations.filter(link => link.kind === "plugin.claude.record.references" && link.to.id === agent.id).length, 2);
	assert.deepEqual(call.evidence.map(ref => ref.line), [1]);
	assert.deepEqual(receipt.evidence.map(ref => ref.line), [2, 4]);
	assert.equal(trace.entities.filter(item => item.kind === "turn").length, 1);
	assert.ok(notices.every(item => item.kind === "context" && item.text?.includes("private-summary")));
});

test("子流纯文本启动提示必须同时核对来源、调用标识、任务标识和完整地址", async t => {
	const start = "Command running in background with ID: job123. Output is being written to: /private-dir/job123.output";
	const trace = await fixture(t, [
		...launch("Agent", "delegate", agentId), ...launch("Bash", "run", "job123"), direct(body(agentId, "delegate", "killed")),
	], [
		...launch("Bash", "run", "job123", start),
		direct(body("job123", "run", "failed").replace("/private-dir/", "/other/")),
		direct(body("job123", "run")),
	]);
	const shells = trace.entities.filter(item => item.kind === "tool" && caption(plugin, item.label) === "Bash");
	const receipts = shells.map(call => replyTo(trace, call));
	assert.deepEqual(receipts.map(item => item.status), ["success", "success"]);
	assert.deepEqual(receipts.map(item => item.attributes?.notificationStatus), [undefined, "completed"]);

	// 文本启动只能由同源通知补证，不能倒补结构化摘要或凭空创建任务
	const textLaunch = receipts[1]!;
	const receipt = textLaunch.facts?.find(f => f.role === "receipt");
	assert.equal(receipt?.stage, "accepted");
	assert.equal(receipt?.result?.outcome, "success");
	assert.equal(receipt?.result?.summaries, undefined);
	assert.deepEqual(receipt?.evidence, [0]);
	assert.equal(textLaunch.facts?.length, 1);
	assert.equal(trace.entities.find(item => item.kind === "agent")?.status, "cancelled");
	const dispatch = trace.entities.find(item => caption(plugin, item.label) === "Agent")!;
	assert.equal(replyTo(trace, dispatch).facts?.find(f => f.role === "execution")?.result?.outcome, "cancelled");
	assert.equal(trace.entities.filter(item => item.attributes?.taskStatus === "failed").length, 0);
	const notices = trace.entities.filter(item => item.kind === "context");
	assert.ok(notices.some(item => item.text?.includes("/other/")));
	assert.ok(notices.some(item => item.text?.includes("/private-dir/")));
});

test("转发内容、伪造来源、重复标签和矛盾标识不得改变后台任务", async t => {
	const content = body("job123", "run");
	const trace = await fixture(t, [
		direct(content), ...launch("Bash", "run", "job123"), ...launch("Bash", "other", "job456"),
		{ type: "user", message: { role: "user", content } },
		{ ...direct(content), origin: { ...origin, producer: "peer" } },
		{ ...direct(content), turnOrigin: "human" },
		{ type: "attachment", attachment: { type: "queued_command", origin, humanTurn: true, prompt: content } },
		direct("转发\n" + content), direct(content + "\n" + content),
		direct(content.replace("private-summary", "<task-id>job456</task-id>")),
		direct(body("job123", "other")), direct(body("job456", "run")), direct(body("job123")),
		direct(content.replace("job123.output", "job456.output")),
	]);
	assert.ok(trace.entities.filter(item => item.kind === "tool").every(item => !item.status));
	assert.ok(!trace.entities.some(item => item.attributes?.notificationEntity));
	assert.ok(!trace.relations.some(link => link.kind === "plugin.claude.record.references"));
});

test("终态相互冲突时分别保留交付记录，不凭顺序裁定最后结果", async t => {
	const trace = await fixture(t, [
		...launch("Bash", "run", "job123"), direct(body("job123", "run")), direct(body("job123", "run", "failed")),
	]);
	const call = trace.entities.find(item => item.kind === "tool")!;
	const receipt = replyTo(trace, call);
	assert.equal(receipt.facts?.find(f => f.role === "execution")?.lifecycle, "started");
	assert.equal(receipt.attributes?.notificationEntity, undefined);
	assert.deepEqual(trace.entities.filter(item => item.attributes?.origin === "task-notification").map(item => item.status), ["success", "failed"]);
	assert.ok(trace.diagnostics.some(item => item.candidates?.length === 2 && item.entity === call.id));
});
