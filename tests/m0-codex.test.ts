import assert from "node:assert/strict";
import { test } from "node:test";
import { decoder as plugin } from "../plugins/codex/index.ts";
import { codexBranch, codexBranchId, codexMessages, codexPatch, codexPolling, codexRead, codexScript, codexShell } from "./fixtures/m0/codex.ts";
import { replayFixture } from "./m0-replay.ts";

test("M0 Codex X1 / G15 · 读取请求与独立执行的同文命令落在不同检索字段", async t => {
	const { trace, rows, store, page } = await replayFixture(t, plugin, codexRead);
	const request = rows.find(row => row.kind === "tool")!;
	const execution = rows.find(row => row.kind === "command")!;
	const result = rows.find(row => row.kind === "tool.result")!;
	const cmd = "Get-Content -Raw src/demo.ts";

	// 插件保留 cmd，命令执行项没有直接调用键，只有回执能确认属于这次提交
	const ref = store.entity(execution.id)!.evidence[0]!;
	const original = JSON.parse(codexRead[ref.path]!.split("\n")[ref.line! - 1]!);
	assert.deepEqual(original.payload.item.command, ["pwsh", "-Command", cmd]);
	assert.equal(original.payload.item.call_id, undefined);
	assert.deepEqual(store.entity(request.id)?.attributes?.input, { cmd, justification: "Allow sample access?" });
	assert.equal(store.entity(execution.id)?.attributes?.command, "pwsh -Command " + cmd);
	assert.deepEqual(store.entity(request.id)?.evidence.map(ref => ref.line), [3, 5]);
	assert.deepEqual(trace.diagnostics.find(d => d.entity === execution.id)?.candidates, [request.id]);
	assert.deepEqual([request.companions?.[0], result.companions?.[0], execution.companions?.[0]], [result.id, request.id, undefined]);
	assert.equal(trace.relations.some(r => r.kind === "reads"), false);

	// 共用静态语法识别读取意图，原始解码器查询仍沿用各自字段，正式 V3 的联合查询另测
	assert.equal(request.activity?.command?.preview, cmd);
	assert.equal(request.activity?.command?.agent, undefined);
	assert.deepEqual(request.activity?.command?.steps.map(step => step.action.kind), ["read"]);
	assert.deepEqual((await page("input:demo.ts")).items.map(row => row.id), [request.id]);
	assert.deepEqual((await page("command:demo.ts")).items.map(row => row.id), [execution.id]);
	assert.equal((await page("file:demo.ts")).total, 0);
});

test("M0 Codex X1 / G14 · 补丁三项意图、两份修订，列表只索引变更首路径", async t => {
	const { trace, rows, store, page } = await replayFixture(t, plugin, codexPatch);
	const request = rows.find(row => row.title === "apply_patch")!;
	const change = rows.find(row => row.kind === "file")!;

	// 两个修订都能追到第 4 行的具体对象，第三个补丁目标没有变更证据
	const input = String(store.entity(request.id)?.attributes?.input);
	assert.deepEqual([...input.matchAll(/^\*\*\* \w+ File: (.+)$/gm)].map(match => match[1]), ["src/a.ts", "src/b.ts", "src/c.ts"]);
	assert.deepEqual(trace.revisions.map(v => [v.artifact, v.entity, v.evidence?.[0]?.line, v.evidence?.[0]?.pointer]), [
		["src/a.ts", change.id, 4, "/payload/item/changes/src~1a.ts"],
		["src/b.ts", change.id, 4, "/payload/item/changes/src~1b.ts"]
	]);

	// V3 应能按每个提交目标找回请求，并保留实际变更与意图的差异
	assert.equal(request.activity?.path, undefined);
	assert.equal(change.activity?.path, "src/a.ts");
	assert.deepEqual((await page("input:src/c.ts")).items.map(row => row.id), [request.id]);
	assert.deepEqual((await page("file:src/a.ts")).items.map(row => row.id), [change.id]);
	assert.equal((await page("file:src/b.ts")).total, 0);
	assert.equal((await page("file:src/c.ts")).total, 0);
});

test("M0 Codex X2 / G05 · exec 脚本缺少摘要，两个无直接键的命令各自保留", async t => {
	const { trace, rows, store, page } = await replayFixture(t, plugin, codexScript);
	const request = rows.find(row => row.title === "exec")!;
	const commands = rows.filter(row => row.kind === "command");

	// V3 应保留可检索的脚本文本，不能执行 load 或按工具调用字样的出现次数推断运行数量
	assert.match(String(store.entity(request.id)?.attributes?.input), /load\("jobs"\).*tools\.exec_command/);
	assert.deepEqual((await page("input:load")).items.map(row => row.id), [request.id]);
	assert.equal(request.activity?.command, undefined);
	assert.equal(request.companions?.[0], rows.find(row => row.kind === "tool.result")!.id);

	// 真实结构缺少 G05 正例所需的显式归属，两个命令只有候选边
	assert.deepEqual(commands.map(row => row.attributes?.itemId), ["cmd-a", "cmd-b"]);
	for (const command of commands) {
		assert.equal(command.companions?.[0], undefined);
		assert.deepEqual(trace.diagnostics.find(d => d.entity === command.id)?.candidates, [request.id]);
		assert.equal(trace.relations.some(r => r.from === request.id && r.to === command.id), false);
	}
});

test("M0 Codex X3 / G11 · 同一段历史中的请求、执行与修改均保留原始线程和物理证据", async t => {
	const { trace, sessions, page } = await replayFixture(t, plugin, codexBranch, codexBranchId);
	const original = sessions.find(s => s.id !== codexBranchId)!;
	const base = original.entries[0]!.resource!;
	const current = sessions.find(s => s.id === codexBranchId)!.entries[0]!.resource!;

	// 对照源段能独立还原命令和修订，排除插件根本不支持这两类记录的可能
	const origin = await replayFixture(t, plugin, codexBranch, original.id);
	assert.deepEqual(origin.rows.filter(r => r.kind === "command").map(r => r.attributes?.itemId), ["base-command"]);
	assert.deepEqual(origin.trace.revisions.map(v => v.artifact), ["base.ts"]);

	// V3 默认仅计 current，before 及相同物理段的命令和修订应作为继承历史统一查看
	const requests = trace.entities.filter(e => e.kind === "tool");
	assert.deepEqual(requests.map(e => [e.attributes?.callId, e.actor, e.evidence[0]?.path]), [
		["before", original.id, base], ["current", codexBranchId, current]
	]);
	assert.deepEqual((await page("type:tool")).items.map(r => r.id), requests.map(e => e.id));
	assert.deepEqual(trace.diagnostics.flatMap(d => d.evidence?.filter(ref => ref.path === base).map(ref => ref.line) ?? []), []);
	assert.deepEqual(trace.entities.filter(e => e.kind === "command").map(e => [e.attributes?.itemId, e.actor]),
		[["base-command", original.id], ["current-command", codexBranchId]]);
	assert.deepEqual(trace.revisions.map(v => [v.artifact, v.evidence?.[0]?.line]), [["base.ts", 5]]);
});

test("M0 Codex X4 / G12 · 已确认的双写合并两份证据，单侧缺 ID 与真实重复提交分别保留", async t => {
	const { trace, sessions, page } = await replayFixture(t, plugin, codexMessages);
	assert.equal(sessions[0]?.archived, true);

	// V3 仅允许将同文缺 ID 的发言标为候选，身份明确的两次输入必须仍能独立定位
	const answers = trace.entities.filter(e => e.kind === "message.assistant");
	assert.deepEqual(answers.map(e => [e.text, e.attributes?.phase, e.evidence.map(ref => ref.line)]), [
		["Working", "commentary", [5, 6]], ["Done", "final_answer", [7]], ["Done", "final_answer", [8]]
	]);
	assert.deepEqual((await page("type:message.assistant Done")).items.map(r => r.id), answers.slice(1).map(e => e.id));
	assert.deepEqual(trace.entities.filter(e => e.kind === "message.user").map(e => [e.text, e.keys?.[0]?.value]), [
		["Repeat", "user-1"], ["Repeat", "user-2"]
	]);
});

test("M0 Codex X4、X1 / G06 · 退出头和后台回执可定位，失败筛选遗漏非零退出", async t => {
	const { trace, rows, page } = await replayFixture(t, plugin, codexShell);
	const requests = rows.filter(r => r.kind === "tool");
	const receipts = trace.entities.filter(e => e.kind === "tool.result");

	// 第 4 行是零退出且正文含伪造头，第 6 行才是非零退出，第 8 行没有标准头，第 10 行仍运行
	assert.deepEqual(receipts.map(r => [r.evidence[0]?.line, String(r.attributes?.output).split("\n")[0]]), [
		[4, "Exit code: 0"], [6, "Exit code: 2"], [8, "Output:"], [10, "Process running with session ID 42"]
	]);
	assert.match(String(receipts[0]?.attributes?.output), /Output:\nExit code: 9$/);
	assert.match(String(receipts[2]?.attributes?.output), /Output:\nExit code: 2$/);
	assert.deepEqual(requests.map(r => r.companions?.[0]), receipts.map(r => r.id));
	assert.equal(rows.filter(r => r.kind === "command").length, 0);

	// V3 应只命中有证据的非零退出，已返回后台句柄不能当作进程结束
	assert.deepEqual((await page("output:invalid")).items.map(r => r.id), [receipts[1]!.id]);
	assert.deepEqual(requests.map(r => r.outcome), ["unknown", "unknown", "unknown", "unknown"]);
	assert.equal((await page("status:failed")).total, 0);
});

test("M0 Codex X1 延伸 / G06 · 三次空轮询不等于三次执行，末次响应与进程失败分开取证", async t => {
	const { trace, rows, page } = await replayFixture(t, plugin, codexPolling);
	const requests = trace.entities.filter(e => e.kind === "tool");
	const receipts = rows.filter(r => r.kind === "tool.result");
	assert.deepEqual(requests.map(e => e.title), ["exec_command", "write_stdin", "write_stdin", "write_stdin"]);
	assert.deepEqual(receipts.map(r => r.companions?.[0]), requests.map(e => e.id));
	for (const poll of requests.slice(1)) {
		assert.deepEqual(poll.attributes?.input, { session_id: 42, chars: "" });
		assert.equal(poll.outcome, "unknown");
	}

	// V3 在有进程代际证据时可收拢控制请求，仍需分别计 I=4、R=4、E=1
	const executions = rows.filter(r => r.kind === "command");
	assert.deepEqual(executions.map(r => [r.outcome, r.duration]), [["failed", 6500]]);
	assert.deepEqual((await page("status:failed")).items.map(r => r.id), [executions[0]!.id]);
	assert.deepEqual((await page("output:failed")).items.map(r => r.id), [receipts[3]!.id]);
	assert.equal(trace.relations.some(r => r.kind === "continues" || r.kind === "reports"), false);
});
