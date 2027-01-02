import plugin from "./index.js";
import { caption } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { attachmentActivity, fields, hidden, inspectors, queueActivity, recordActivity, toolActivity, toolInput } from "./activity.js";

test("任务清单保留请求编号、变更意图和依赖方向，不提前断言状态已改变", () => {
	const add = toolActivity("TaskCreate", { subject: "核对索引", description: "未用于摘要的说明" });
	const get = toolActivity("TaskGet", { taskId: "7" });
	const update = toolActivity("TaskUpdate", { taskId: "7", status: "in_progress", addBlockedBy: ["3"] });
	const edit = toolActivity("TaskUpdate", { taskId: "3", activeForm: "更新中", addBlocks: ["7"] });
	const stop = toolActivity("TaskStop", { task_id: "job-1" });
	assert.equal(add.preview, "核对索引");
	assert.equal(get.preview, "#7");
	assert.equal(update.preview, "#7");
	assert.equal(edit.preview, "#3");
	assert.deepEqual(update.previewMessages?.map(ref => ref.key), ["setInProgress", "addPrerequisite"]);
	assert.deepEqual(edit.previewMessages?.map(ref => ref.key), ["updateProgressText", "addDependentTask"]);
	assert.deepEqual([update.taskItemId, update.requestedTaskStatus, update.taskStatus], ["7", "in_progress", undefined]);
	assert.deepEqual([stop.targetTaskId, stop.taskItemId], ["job-1", undefined]);
	assert.equal(toolActivity("TaskList", {}).displayName, "查看任务清单");
	assert.equal(toolActivity("Skill", { skill: "review", args: "未用于摘要的参数" }).preview, "review");
});

test("代理工具和排队协作消息保留明确的来源，不把正文作为摘要或伪造交接", () => {
	// 部分协作请求只有消息正文，缺少摘要或接收方时不能复制正文代替
	const send = toolActivity("SendMessage", { to: "reviewer", summary: "核对测试", message: "private-message" });
	const anonymous = toolActivity("SendMessage", { message: "private-text" });
	const protectedSend = toolActivity("SendMessage", toolInput({ summary: "token=private-secret" }));
	const handback = toolActivity("SubagentHandback", { message: "private-reply" });
	const list = toolActivity("ListAgents", {});
	assert.equal(send.preview, "reviewer · 核对测试");
	assert.equal(anonymous.preview, undefined);
	assert.equal(protectedSend.preview, "token=" + hidden);
	assert.ok([send, anonymous, handback, list].every(a => a.track === "agent"));

	const peer = attachmentActivity({ type: "queued_command", origin: { kind: "peer", handback: true, senderTaskId: "agent-1", body: "private-body" } });
	const sender = attachmentActivity({ type: "queued_command", origin: { kind: "peer", senderTaskId: "private id" } });
	const coordinator = attachmentActivity({ type: "queued_command", origin: { kind: "coordinator" }, prompt: "private-instruction" });
	assert.equal(peer.displayName, "子代理交回消息");
	assert.deepEqual(peer.metadata, { handback: true, senderTaskId: "agent-1" });
	assert.equal(sender.displayName, "排队同伴消息");
	assert.equal(coordinator.displayName, "协调者消息");
	assert.doesNotMatch(JSON.stringify([send, anonymous, protectedSend, handback, peer, sender, coordinator]), /private/);
});

test("区分请求后台运行、实际启动和任务状态，拒绝不可信的后台标识", () => {
	const dispatch = toolActivity("Agent", { run_in_background: true, description: "核对依赖" });
	const command = toolActivity("Bash", { run_in_background: false, command: "pnpm check" });
	assert.equal(dispatch.preview, "核对依赖");
	assert.equal(dispatch.previewMessages?.[0]?.key, "requestedBackgroundExecution");
	assert.deepEqual([dispatch.requestBackground, dispatch.backgroundTask, command.requestBackground, command.backgroundTask],
		[true, undefined, false, undefined]);
	const status = { type: "task_status", taskType: "local_bash", status: "running" };
	assert.deepEqual(attachmentActivity({ ...status, taskId: "job-1" }).metadata, { taskId: "job-1", taskType: "local_bash", taskStatus: "running" });
	for (const taskId of ["private id", "sk-abcdefghijklmnopqrstuvwxyz", "x".repeat(97)]) {
		assert.deepEqual(attachmentActivity({ ...status, taskId }).metadata, { taskId: undefined, taskType: "local_bash", taskStatus: "running" });
	}
});

test("剩余 Token 只取完整提醒中的安全整数，模型附件只识别受支持的型号格式", () => {
	const remaining = attachmentActivity({ type: "total_tokens_reminder", text: "<total_tokens>0 tokens left</total_tokens>" });
	assert.equal(remaining.previewMessages?.[0]?.key, "tokenBalance");
	assert.deepEqual(remaining.previewMessages?.[0]?.args, { count: 0 });
	assert.deepEqual(remaining.metadata, { remainingTokens: 0 });
	for (const text of ["<total_tokens>8 tokens left</total_tokens>private", "<total_tokens>999999999999999999 tokens left</total_tokens>",
		"<total_tokens>-1 tokens left</total_tokens>", "9 tokens left", { value: "private" }]) {
		const invalid = attachmentActivity({ type: "total_tokens_reminder", text });
		assert.deepEqual(invalid.previewMessages, []);
		assert.doesNotMatch(JSON.stringify(invalid), /private/);
	}
	for (const modelId of ["gpt-1.0-demo[1m]", "deepseek-v1.0-demo[32k]", "claude-demo"]) {
		const model = attachmentActivity({ type: "model", identity: { modelId, marketingName: "private" } });
		assert.equal(model.preview, modelId);
		assert.doesNotMatch(JSON.stringify(model), /private/);
	}
	assert.equal(attachmentActivity({ type: "model", identity: { modelId: "private-alias" } }).preview, undefined);
});

test("截断与思考块丢弃的摘要保留关联和计数，不重复原始证据", () => {
	const notice = attachmentActivity({ type: "read_truncation_notice", toolUseID: "read-1", banner: "private-notice" });
	const drop = attachmentActivity({ type: "thinking_drop", thinkingBlocksSent: 0, thinkingTurnsSent: 0,
		newlyDropped: { blockCount: 5, turnCount: 2, first: "private-first" }, blockHashes: ["private-hash"] });
	const prompt = attachmentActivity({ type: "prompt_snapshot", systemPrompt: ["private-message"], tools: ["private-tool"] });
	assert.equal(notice.displayName, "读取截断提示");
	assert.deepEqual(notice.metadata, { callId: "read-1" });
	assert.deepEqual(drop.metadata, { droppedBlocks: 5, droppedTurns: 2, sentThinkingBlocks: 0, sentThinkingTurns: 0 });
	assert.deepEqual(drop.previewMessages?.map(ref => [ref.key, ref.args?.count]), [["droppedBlockCount", 5], ["affectedTurnCount", 2]]);
	assert.deepEqual(prompt.previewMessages?.map(ref => [ref.key, ref.args?.count]), [["fragments", 1], ["tools", 1]]);
	assert.doesNotMatch(JSON.stringify([notice, drop, prompt]), /private/);
});

test("附件区分环境与日期更新、已有计划和文件范围，缺少布尔状态时不推断为关闭", () => {
	const environment = attachmentActivity({ type: "environment", changes: ["private-path"], snapshot: { platform: "linux" } });
	const date = attachmentActivity({ type: "date", changed: true, date: "2026-02-01" });
	const plan = attachmentActivity({ type: "plan_mode", isSubAgent: true, planExists: false, planFilePath: "private-plan" });
	const file = attachmentActivity({ type: "file", content: { file: { startLine: 7, numLines: 2, totalLines: 20, content: "private-file" } } });
	assert.equal(environment.preview, "linux");
	assert.deepEqual(environment.previewMessages?.map(ref => [ref.key, ref.args?.count]), [["environmentChangeCount", 1]]);
	assert.equal(date.displayName, "日期更新");
	assert.deepEqual(plan.previewMessages?.map(ref => ref.key), ["subagent", "noPlanYet"]);
	assert.deepEqual(file.previewMessages?.map(ref => [ref.key, ref.args]), [["readStart", { start: 7 }], ["lineCount", { count: 2 }]]);
	assert.equal(attachmentActivity({ type: "remote_session_change", managedCommit: false }).previewMessages?.[0]?.key, "unmanagedCommits");
	assert.deepEqual(attachmentActivity({ type: "plan_mode" }).previewMessages, []);
	assert.doesNotMatch(JSON.stringify([environment, plan, file]), /private/);
});

test("内部记录的列表摘要保留来源和级别，不复制草稿、未知模式和 ATIS 值", () => {
	const marker = recordActivity({ type: "atis-latch", atis: "private-marker" });
	const mode = recordActivity({ type: "mode", mode: "normal" });
	const unknown = recordActivity({ type: "mode", mode: "private-mode" });
	const system = recordActivity({ type: "system", subtype: "informational", level: "warning", isMeta: false, content: "private-notice" });
	const leafUuid = "123e4567-e89b-42d3-a456-426614174011";
	const prompt = recordActivity({ type: "last-prompt", lastPrompt: "private-draft", leafUuid });
	assert.equal("displayName" in marker.attributes && marker.attributes.displayName, "客户端内部标记");
	assert.equal("preview" in mode.attributes && mode.attributes.preview, "普通模式");
	assert.equal("preview" in system.attributes && system.attributes.preview, "警告");
	assert.equal(system.attributes.sourceType, "informational");
	assert.equal(system.attributes.recordType, "system");
	assert.equal("leafUuid" in prompt.facts && prompt.facts.leafUuid, leafUuid);
	assert.equal(queueActivity("remove", "cleared_on_cancel").preview, "取消时清空");
	assert.doesNotMatch(JSON.stringify([marker, unknown, system, prompt]), /private/);
});

test("详情面板使用唯一的字段定义，新增任务与文件字段具备中文标题", () => {
	const labels = new Map(fields.map(field => [field.id, caption(plugin, field.label)]));
	assert.equal(labels.size, fields.length);
	for (const inspector of inspectors) for (const id of inspector.fields ?? []) assert.ok(labels.has(id));
	for (const id of ["taskId", "taskItemId", "notificationStatus", "backgroundTask", "persistedOutputSize", "fileOperation"]) {
		assert.match(labels.get(id) ?? "", /\p{Script=Han}/u);
	}
});
