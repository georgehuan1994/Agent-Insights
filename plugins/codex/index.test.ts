import { caption, readSource } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { IEntryPoint, IPluginContext } from "@agent-insights/sdk";
import { readPlugin } from "@agent-insights/testing";
import plugin from "./index.js";

const thread = "019b6000-1111-7000-8000-000000000001";
const branch = "019b6000-1111-7000-8000-000000000002";
const subagent = "019b6000-1111-7000-8000-000000000003";
const folder = "sessions/2026/12/10";
const stem = "rollout-2026-12-10T08-00-00-";

/**
 * 创建独立来源并为每份测试材料写入真实序号和 CRLF
 * @param t 测试上下文
 */
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ai-codex-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, folder), { recursive: true });
	mkdirSync(join(root, "archived_sessions"));
	return {
		root,
		/**
		 * 写入一份可选压缩的物理日志
		 * @param id 文件名中的单段或双段 ID
		 * @param rows 从首行开始排列的记录
		 * @param first 第一条记录的序号
		 * @param compress 是否使用 Zstandard
		 */
		write(id: string, rows: unknown[], first = 0, compress = false) {
			const name = stem + id + ".jsonl";
			const lines = rows.map((row, i) => JSON.stringify({ ordinal: first + i, ...Object(row) }) + "\r\n");
			const bytes = Buffer.from(lines.join(""));
			const path = join(root, compress ? "archived_sessions" : folder, name + (compress ? ".zst" : ""));
			writeFileSync(path, compress ? zstdCompressSync(bytes) : bytes);
			return { lines, path };
		}
	};
}

/**
 * 包装事件通知
 * @param type 事件类别
 * @param data 附加字段
 */
function event(type: string, data = {}) {
	return { type: "event_msg", payload: { type, turn_id: "turn_1", ...data } };
}

const header = { type: "session_meta", payload: { id: thread, cwd: "D:\\库存", originator: "Codex Desktop", base_instructions: "隐藏指令" } };

test("历史分支用解压字节和排他序号同时截断，507 + 169 行还原 669 条有效记录和 7 条独立旧尾", async t => {
	const { write, root } = fixture(t);
	const rows = Array.from({ length: 506 }, (_, i) => event("sample_" + (i + 1)));
	const { lines } = write(thread, [header, ...rows], 0, true);
	const base = { thread_id: thread, end_ordinal_exclusive: 500, end_byte_offset: Buffer.byteLength(lines.slice(0, 500).join("")) };
	const meta = { ...header, payload: { ...header.payload, history_base: base } };
	const next = write(thread + "_" + branch, [meta, ...rows.slice(0, 168)], 500);

	// 状态库中的路径只能选中已枚举的入口
	const db = new DatabaseSync(join(root, "state_5.sqlite"));
	db.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
	db.prepare("INSERT INTO threads VALUES(?,?)").run(thread, next.path);
	db.close();
	const { trace, sessions } = await readSource(plugin, root, branch);
	assert.equal(sessions.length, 1);
	assert.equal(sessions[0]?.entries.length, 2);
	assert.equal(sessions[0]?.preferred, branch);
	assert.equal(sessions[0]?.client, "Codex Desktop");
	assert.equal(trace.entities[0]?.attributes?.records, 669);
	assert.equal(trace.entities.length, 676);
	assert.ok(!trace.entities.slice(0, 669).some(e => caption(plugin, e.label) === "sample_500"));
	assert.deepEqual(trace.entities.slice(669).map(e => caption(plugin, e.label)), Array.from({ length: 7 }, (_, i) => "sample_" + (i + 500)));
	assert.equal(JSON.parse(trace.entities[0]!.evidence[0]!.raw!).payload.base_instructions, "隐藏指令");

	// 相同的序号无法掩盖一个字节的偏差
	base.end_byte_offset--;
	write(thread + "_" + branch, [meta], 500);
	await assert.rejects(readSource(plugin, root, branch), /字节/);
});

test("并行命令独立计时，执行条目不依照文本或时间猜测调用方", async t => {
	const { root, write } = fixture(t);
	const windows = [[8324, 9813], [8185, 9865], [8277, 9895]] as const;
	const calls = windows.map((_, i) => ({ type: "response_item", payload: {
		type: "function_call", call_id: "call_" + i, name: "exec_command", arguments: '{"cmd":"pnpm test"}'
	} }));
	const commands = windows.map(([started_at_ms, completed_at_ms], i) => event("item_completed", {
		started_at_ms, completed_at_ms, item: { type: "CommandExecution", id: "cmd_" + i, command: ["pnpm", "test"], exit_code: i }
	}));
	const results = [2, 0, 1].map(i => ({ type: "response_item", payload: { type: "function_call_output", call_id: "call_" + i, output: i } }));
	write(thread, [header, event("task_started"), ...calls, ...commands, ...results, event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const runs = trace.entities.filter(e => e.kind === "command");
	assert.equal(Math.max(...runs.map(e => e.end!)) - Math.min(...runs.map(e => e.start!)), 1710);
	assert.equal(runs.reduce((sum, run) => sum + run.duration!, 0), 4787);
	assert.equal(runs[1]?.status, "failed");
	assert.equal(trace.diagnostics.filter(d => d.candidates?.length === 3).length, 3);
	const turn = trace.entities.find(e => e.kind === "turn");
	assert.ok(runs.every(e => trace.relations.some(r => r.from.id === turn?.id && r.to.id === e.id)));
	// 回执按完成顺序到达，按请求事实查找对应输出
	const replies = trace.relations.filter(edge => edge.kind === "respondsTo");
	assert.deepEqual(trace.entities.filter(e => e.kind === "tool").map(call => {
		const reply = replies.find(edge => edge.to.id === call.id);
		return trace.entities.find(row => row.id === reply?.from.id)?.attributes?.output;
	}), [0, 1, 2]);
});

test("同轮压缩只产生一个区间，区分响应量、压缩估值、累计基数和保留消息", async t => {
	const { root, write } = fixture(t);
	const item = { type: "ContextCompaction", id: "compact_1", trigger: "manual" };
	const prompt = { type: "message", role: "user", id: "m1", content: [{ type: "input_text", text: "检查库存" }] };
	const usage = { response_id: "r", usage: { input_tokens: 249517, output_tokens: 6459, total_tokens: 255976 },
		thread_token_usage: { total_tokens: 3143101 } };
	const finish = { ...event("item_completed", { item }), timestamp: "2026-01-01T00:00:04Z" };

	// 原生检查点未携带条目 ID，夹在已配对通知中的快照使用与普通响应相同的字段名
	write(thread, [header, event("task_started", { model_context_window: 272000 }), { type: "response_item", payload: prompt },
		event("token_count", { info: { last_token_usage: { input_tokens: 244320, output_tokens: 1, total_tokens: 244321 } } }),
		{ ...event("item_started", { item }), timestamp: "2026-01-01T00:00:01Z" },
		{ type: "token_usage_record", timestamp: "2026-01-01T00:00:02Z", payload: usage },
		{ type: "compacted", payload: { message: "摘要 token=private-key", compaction_response_id: "r",
			latest_token_usage_record: usage, replacement_history: [prompt,
				{ type: "message", role: "developer", content: [{ type: "input_text", text: "private-rule" }] },
				{ type: "compaction", encrypted_content: "private-cipher" }] } },
		{ type: "turn_context", payload: { turn_id: "turn_1" } },
		{ ...event("token_count", { info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 45063 },
			total_token_usage: { total_tokens: 2887125 } } }), timestamp: "2026-01-01T00:00:03Z" },
		finish, finish, event("task_complete")]);
	const { trace } = await readPlugin(plugin, root);
	assert.ok(trace);
	const marks = trace.entities.filter(row => row.kind === "compaction");
	assert.equal(marks.length, 1);
	const mark = marks[0]!;
	const attrs = mark.attributes!;
	assert.deepEqual([attrs.compactionStage, mark.start, mark.end, mark.duration, attrs.trigger],
		["interval", Date.parse("2026-01-01T00:00:01Z"), Date.parse(finish.timestamp), 3000, "manual"]);
	assert.deepEqual([attrs.contextBefore, attrs.contextBeforeQuality, attrs.contextAfter, attrs.contextAfterQuality, attrs.contextLimit],
		[244321, "response", 45063, "estimated", 272000]);
	assert.deepEqual([attrs.summaryState, attrs.retainedCount, mark.text], ["masked", 1, "摘要 token=〔内容已遮盖〕"]);
	assert.equal(trace.relations.filter(edge => edge.kind.endsWith(".record.retains") && edge.confidence === "confirmed").length, 1);
	assert.doesNotMatch(JSON.stringify(trace), /private-|replacement_history/);
	const model = trace.entities.find(row => row.kind === "model")!;
	assert.deepEqual([model.attributes?.tokenBase, model.attributes?.tokenTotal, model.attributes?.contextInputEstimate], [2887125, 255976, undefined]);
	assert.deepEqual(trace.measurements.filter(m => m.mode === "delta").map(m => [m.value, m.at?.ms]),
		[[249517, Date.parse("2026-01-01T00:00:02Z")], [6459, Date.parse("2026-01-01T00:00:02Z")]]);
	assert.deepEqual(trace.measurements.filter(m => m.mode === "gauge").map(m => m.value), [244321, 45063]);
});

test("不同压缩条目、被发言隔开的检查点和前后倒序的时刻不能拼成区间", async t => {
	const { root, write } = fixture(t);
	const item = { type: "ContextCompaction", id: "a" };
	write(thread, [header, event("task_started"),
		event("item_started", { item, started_at_ms: 20 }),
		{ type: "compacted", payload: { compaction_item_id: "b", replacement_history: [{ type: "compaction", encrypted_content: "private-key" }] } },
		event("item_completed", { item, completed_at_ms: 10 }),
		{ type: "compacted", payload: { message: "独立摘要", replacement_history: [] } },
		{ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "处理中" }] } },
		event("item_completed", { item: { ...item, id: "c" } }),
		event("item_started", { item: { ...item, id: "d" }, started_at_ms: 30 }),
		event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const marks = trace.entities.filter(row => row.kind === "compaction");
	assert.deepEqual(marks.map(row => [row.attributes?.compactionStage, row.start, row.end]), [
		["completed", 10, undefined], ["checkpoint", undefined, undefined], ["checkpoint", undefined, undefined],
		["completed", undefined, undefined], ["started", 30, undefined]
	]);
	assert.equal(marks[1]?.attributes?.summaryState, "encrypted");
	assert.equal(marks[1]?.attributes?.retainedCount, undefined);
	assert.equal(marks[2]?.attributes?.retainedCount, 0);
	assert.doesNotMatch(JSON.stringify(trace), /private-key/);
});

test("不按相邻位置关联压缩，只有窗口估值后的同轮唯一完成条目能承接无键检查点", async t => {
	const { root, write } = fixture(t);
	const item = { type: "ContextCompaction", id: "a" };
	const estimate = event("token_count", { info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 50 } } });
	write(thread, [header, event("task_started"),
		{ type: "compacted", payload: { message: "第一段" } }, event("item_completed", { item }),
		{ type: "compacted", payload: { message: "第二段" } }, estimate,
		event("item_completed", { item: { ...item, id: "b" }, completed_at_ms: 20 }),
		event("item_started", { item: { ...item, id: "c" }, started_at_ms: 30 }),
		event("item_started", { item: { ...item, id: "c" }, started_at_ms: 31 }),
		event("item_completed", { item: { ...item, id: "c" }, completed_at_ms: 40 }), event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const marks = trace.entities.filter(row => row.kind === "compaction");
	assert.deepEqual(marks.map(row => [row.attributes?.compactionStage, row.start, row.text]), [
		["checkpoint", undefined, "第一段"], ["completed", undefined, undefined], ["completed", 20, "第二段"],
		["started", 30, undefined], ["completed", 40, undefined]
	]);
});

test("原消息标识与实际正文同时核对，截短保留项、未命中的键和损坏元数据分别处理", async t => {
	const { root, write } = fixture(t);
	const prompt = { type: "message", role: "user", id: "m", content: [{ type: "input_text", text: "核对库存及日期" }] };
	const partial = { ...prompt, truncated: true, content: [{ type: "input_text", text: "核对库存" }] };
	const hidden = { ...prompt, content: [{ type: "input_text", text: "private-rule" }] };
	write(thread, [header, event("task_started"), { type: "response_item", payload: prompt },
		{ type: "compacted", payload: { replacement_history: [partial, hidden, { ...hidden, hidden: true }] } },
		{ type: "compacted", payload: { replacement_history: [hidden], replacement_history_metadata: [] } },
		{ type: "compacted", payload: { replacement_history: [hidden] } }]);
	const { trace } = await readSource(plugin, root);
	const marks = trace.entities.filter(row => row.kind === "compaction");
	assert.deepEqual(marks.map(row => row.attributes?.retainedCount), [1, undefined, undefined]);
	const kept = marks[0]!.attributes!.retainedMessages as Record<string, unknown>[];
	assert.deepEqual([kept[0]?.text, kept[0]?.partial], ["核对库存", true]);
	assert.doesNotMatch(JSON.stringify(marks), /private-rule|及日期|replacement_history/);
});

test("压缩之外的可靠输入可以估算窗口，显式总量及重置单独记录，冲突读数不计入", async t => {
	const { root, write } = fixture(t);
	const first = { type: "token_usage_record", timestamp: "2026-01-01T00:00:00Z", payload: {
		response_id: "first", usage: { input_tokens: 12, output_tokens: 4, cached_input_tokens: 8 }, thread_token_usage: { total_tokens: 100 } } };
	const reset = { type: "token_usage_record", payload: { response_id: "reset", usage: { total_tokens: 3 }, thread_token_usage: { total_tokens: 3 } } };
	const bad = { type: "token_usage_record", payload: { response_id: "bad", usage: { total_tokens: 30 } } };
	write(thread, [header, event("task_started", { model_context_window: 5000 }), first, first, reset, bad,
		{ ...bad, payload: { ...bad.payload, usage: { total_tokens: 32 } } }, event("task_complete")]);
	const { trace } = await readPlugin(plugin, root);
	assert.ok(trace);
	const [ordinary, next, conflict] = trace.entities.filter(row => row.kind === "model").map(row => row.attributes!);
	assert.deepEqual([ordinary?.contextInputEstimate, ordinary?.contextLimit, ordinary?.tokenBase], [true, 5000, 84]);
	assert.deepEqual([next?.tokenReset, next?.tokenTotal, next?.contextInputEstimate, conflict?.tokenIncomplete], [true, 3, undefined, true]);
	assert.deepEqual(trace.measurements.map(m => m.value), [12, 4, 8, 3]);
	assert.equal(trace.measurements.at(-1)?.at, undefined);
});

test("缺少时区或无法排除压缩调用时不估算占用，只有耗时的检查点不反推时间", async t => {
	const { root, write } = fixture(t);
	const usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 };
	write(thread, [header, event("task_started"),
		{ type: "token_usage_record", timestamp: "2026-01-01T00:00:01Z", payload: { response_id: "normal", usage } },
		event("token_count", { info: { last_token_usage: usage, model_context_window: 4096 } }),
		{ type: "token_usage_record", timestamp: "2026-01-01T00:00:02", payload: { response_id: "undated", usage } },
		{ type: "token_usage_record", timestamp: "2026-01-01T00:00:03Z", payload: { response_id: "ambiguous", usage } },
		{ type: "compacted", payload: { duration_ms: 250 } }, event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const models = trace.entities.filter(row => row.kind === "model");
	assert.deepEqual(models.map(row => row.attributes?.contextInputEstimate), [true, undefined, undefined]);
	assert.equal(models[0]?.attributes?.contextLimit, 4096);
	assert.ok(trace.measurements.filter(row => row.subject === models[1]?.id).every(row => row.at === undefined));
	const mark = trace.entities.find(row => row.kind === "compaction")!;
	assert.deepEqual([mark.attributes?.compactionStage, mark.duration, mark.start, mark.end], ["duration", 250, undefined, undefined]);
	assert.equal(mark.attributes?.contextBefore, undefined);
	assert.ok(!trace.relations.some(row => row.kind === "plugin.codex.record.uses" && row.from.id === mark.id));
});

test("区分继承片段、同一响应的重复明细、压缩读数和独立文件变更", async t => {
	const { root, write } = fixture(t);
	const usage = { type: "token_usage_record", payload: { response_id: "r", usage: { input_tokens: 7, output_tokens: 3 } } };
	const child = event("item_completed", { item: { type: "SubAgentActivity", id: "item_1", kind: "started", agent_thread_id: subagent } });
	const file = event("item_completed", { item: { type: "FileChange", id: "item_2", status: "completed",
		changes: { "src/demo.ts": { type: "update", unified_diff: "@@\n-A\n+B" } } } });
	write(thread, [header, event("task_started"), usage, usage, child, file,
		{ type: "compacted", payload: { compaction_response_id: "r", replacement_history: ["私有历史"] } },
		event("token_count", { info: { last_token_usage: { total_tokens: 21 } } }), event("task_complete")]);
	write(subagent, [{ type: "session_meta", payload: { id: subagent, parent_thread_id: thread, subagent_history_start_ordinal: 3 } },
		header, usage, event("task_started"), event("task_complete")]);
	const { trace } = await readSource(plugin, root, thread);
	assert.equal(trace.actors.length, 2);
	assert.deepEqual(trace.entities.find(e => e.attributes?.activity === "started")?.label,
		{ message: { key: "subagentActivity", args: { kind: { key: "verbatim", args: { text: "started" } } } } });
	// 同一主段的重复读数仍只产生一个实体，子代理的复制段另列并保留父线程身份和去重键
	const models = trace.entities.filter(e => e.kind === "model");
	assert.deepEqual(models.map(e => [e.actor, e.evidence.length]), [[thread, 2], [thread, 1]]);
	assert.equal(trace.entities.filter(e => e.kind === "turn").length, 2);
	const readings = trace.measurements.filter(m => m.mode === "delta");
	assert.equal(readings.filter(m => m.subject === models[0]!.id).reduce((s, m) => s + m.value, 0), 10);
	assert.equal(new Map(readings.map(m => [m.deduplicationKey, m.value])).size, 2);
	assert.equal(trace.measurements.find(m => m.mode === "gauge")?.value, 21);
	const change = trace.entities.find(e => e.kind === "file")!;
	assert.equal(caption(plugin, change.label), "文件变更");
	assert.equal(change.attributes?.preview, "src/demo.ts");
	assert.equal(trace.revisions[0]?.patch, "@@\n-A\n+B");
	assert.equal(trace.revisions[0]?.evidence?.[0]?.pointer, "/payload/item/changes/src~1demo.ts");
	assert.ok(!JSON.stringify(trace).includes("私有历史"));
});

test("逐块识别项目说明、环境和真实提问，保留原消息及上下文定位", async t => {
	const { root, write } = fixture(t);
	const rules = "# AGENTS.md instructions for D:\\库存\n<INSTRUCTIONS>\n" + "检查合计值\n".repeat(60) +
		"password=hidden-password\n<env>hidden-env</env>\n保留小数位\n</INSTRUCTIONS>";
	const environment = "<environment_context>\n<cwd>D:\\库存</cwd>\n<shell>pwsh</shell>\n<env><cwd>hidden-value</cwd></env>\n</environment_context>";
	const request = "测试空库存";
	const response = { type: "response_item", payload: {
		type: "message", role: "user", content: [rules, environment, request].map(text => ({ type: "input_text", text })),
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.instructions", "environments.environment_context", "user.text"] }
	} };
	const completed = event("item_completed", { item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: request }] } });
	write(thread, [header, event("task_started"), response, completed, event("task_complete")]);

	// 混合消息的两条上下文使用块位置，原有用户消息的行号标识不变
	const { trace } = await readSource(plugin, root);
	const rows = trace.entities.filter(row => row.kind === "context" || row.kind === "message.user");
	assert.deepEqual(rows.map(row => caption(plugin, row.label)), ["AGENTS.md 项目指令", "环境说明", "用户", "用户"]);
	assert.deepEqual(rows.map(row => row.id), [thread + "/2/context/0", thread + "/2/context/1", thread + "/2", thread + "/3"]);
	assert.equal(new Set(trace.entities.map(row => row.id)).size, trace.entities.length);
	assert.equal(new Set(trace.entities.map(row => row.sequence)).size, trace.entities.length);
	assert.deepEqual(rows.slice(0, 2).map(row => row.evidence[0]?.pointer), ["/payload/content/0", "/payload/content/1"]);
	// 只有一端提供消息标识，相邻且正文相同也保留两条独立来源
	assert.deepEqual(rows.slice(2).map(row => [row.text, row.evidence.map(ref => ref.line)]), [[request, [3]], [request, [4]]]);
	assert.equal(rows[2]?.attributes?.human, true);

	// 仅使用日志中的原始约定，保留超过列表预览长度的安全尾段和环境字段
	assert.ok(rows[0]!.text!.indexOf("保留小数位") > 240);
	assert.equal(rows[0]?.attributes?.preview, "检查合计值");
	assert.match(rows[0]!.text!, /^# AGENTS\.md instructions/);
	assert.match(rows[0]!.text!, /内容已遮盖/);
	assert.match(rows[1]!.text!, /pwsh/);
	assert.ok(rows[0]!.evidence[0]?.masked && !rows[1]!.evidence[0]?.masked);
	assert.equal(rows[1]!.text, environment);
	assert.match(rows[0]!.text!, /password=〔内容已遮盖〕\n<env>hidden-env<\/env>/);
	assert.doesNotMatch(JSON.stringify(trace), /hidden-password/);
});

test("线程快照与配置更新保留普通环境和原始设置，摘要只取常用字段", async t => {
	const { root, write } = fixture(t);
	write(thread, [header, event("thread_settings_applied", { thread_settings: {
		model: "demo", cwd: "D:\\库存", approval_policy: "on-request", env: { HOME: "hidden-home", SERVICE_TOKEN: "hidden-token" },
		permission_profile: { details: "hidden-permissions" }
	} }), { type: "response_item", payload: { type: "configuration_update", reasoning: { effort: "high", content: "hidden-content" } } }]);
	const { trace } = await readSource(plugin, root);
	assert.equal(trace.entities[1]?.attributes?.model, "demo");
	assert.equal(trace.entities[1]?.attributes?.approval, "on-request");
	assert.equal(trace.entities[2]?.attributes?.effort, "high");
	const settings = JSON.parse(trace.entities[1]!.evidence[0]!.raw!).payload.thread_settings;
	assert.deepEqual(settings.env, { HOME: "hidden-home", SERVICE_TOKEN: "〔内容已遮盖〕" });
	assert.equal(settings.permission_profile.details, "hidden-permissions");
	assert.match(trace.entities[2]!.evidence[0]!.raw!, /hidden-content/);
	assert.doesNotMatch(JSON.stringify(trace), /hidden-token/);
});

test("权限、开发者和系统指令各自保留正文和证据，不混入发言或暴露凭据", async t => {
	const { root, write } = fixture(t);
	const messages = [
		{ role: "user", content: "<user_instructions>使用制表符</user_instructions>" },
		{ role: "user", content: "<permissions instructions>只读访问</permissions instructions>" },
		{ role: "developer", content: "核对库存\npassword=hidden-developer\n列出缺货商品" },
		{ role: "system", content: "<system>按商品编号排序</system>" },
		{ role: "user", content: [], encrypted_content: "hidden-cipher" },
		{ role: "user", content: [{ type: "input_text", text: "hidden-unknown" }],
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["unrecognized.source"] } },
		{ role: "user", content: "password=hidden-here\n保留注释",
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.instructions"] } },
		{ role: "user", content: "<INSTRUCTIONS>\nsecret: |\n  hidden-yaml\n</INSTRUCTIONS>" },
		{ role: "assistant", content: [
			{ type: "thinking", text: "hidden-reasoning" }, { type: "input_image", image_url: "hidden-image" },
			{ type: "output_text", text: "已完成核对" }
		] }
	];
	write(thread, [header, ...messages.map(data => ({ type: "response_item", payload: { type: "message", ...data } }))]);
	const { trace } = await readSource(plugin, root);
	assert.deepEqual(trace.entities.slice(1, 7).map(row => caption(plugin, row.label)),
		["用户项目约定", "权限说明", "开发者指令", "系统指令", "非文本上下文", "未识别的上下文"]);
	assert.match(trace.entities[1]!.text!, /使用制表符/);
	assert.equal(trace.entities[1]?.attributes?.preview, "使用制表符");

	// 脱敏后的正文和证据一致，只有含凭据的指令需要遮盖
	const instructions = trace.entities.slice(2, 5);
	assert.deepEqual(instructions.map(row => row.text), ["只读访问", "核对库存\npassword=〔内容已遮盖〕\n列出缺货商品", "按商品编号排序"]);
	for (const row of instructions) {
		const ref = row.evidence[0]!;
		assert.equal(JSON.parse(ref.raw!).text, row.text);
		assert.equal(!!ref.masked, caption(plugin, row.label) === "开发者指令");
	}

	assert.equal(trace.entities[7]?.attributes?.preview, "password=〔内容已遮盖〕");
	assert.equal(trace.entities[6]?.text, "hidden-unknown");
	assert.equal(trace.entities[8]?.text, "<INSTRUCTIONS>\nsecret: |\n  〔内容已遮盖〕\n</INSTRUCTIONS>");
	assert.ok(trace.entities.some(row => row.kind === "context" && row.text === "hidden-reasoning"));
	assert.equal(trace.entities.filter(row => row.kind.startsWith("message.")).length, 1);
	assert.equal(trace.entities.at(-1)?.text, "已完成核对");
	assert.doesNotMatch(JSON.stringify(trace), /hidden-(?:developer|here|yaml|image|cipher)/);
});

test("工具声明按清单统计，缺失与零项分开，状态更新只使用本条可见字段", async t => {
	const { root, write } = fixture(t);
	const declarations = [
		{ tools: [{ type: "function", name: "exec", description: "hidden-description" }, { unexpected: "hidden-schema" }] },
		{ tools: [] }, {}, { tools: "hidden-invalid" }
	];
	const states = [
		{ full: false, state: { shell: "pwsh" } },
		{ full: true, state: { cwd: "D:\\库存", env: { ACCOUNT: "hidden-account" }, instructions: "hidden-prompt" } },
		{ full: false, state: { current_date: "2026-12-10" } },
		{ full: "false", state: { unknown: "hidden-state" } }
	];
	write(thread, [header, event("task_started"),
		...declarations.map(fields => ({ type: "response_item", payload: { type: "additional_tools", role: "developer", ...fields } })),
		...states.map(payload => ({ type: "world_state", payload })),
		{ type: "response_item", payload: { type: "function_call", name: "exec", call_id: "call_1", arguments: "{}" } }
	]);
	const { trace } = await readSource(plugin, root);
	const tools = trace.entities.filter(row => row.attributes?.sourceType === "additional_tools");
	assert.deepEqual(tools.map(row => row.attributes?.toolCount), [2, 0, undefined, undefined]);
	assert.deepEqual(tools[0]?.attributes?.tools, ["exec"]);
	assert.equal(tools[0]?.attributes?.sourceRole, "developer");
	assert.ok(tools.every(row => row.kind === "context" && caption(plugin, row.label) === "附加工具声明"));
	assert.equal(trace.entities.filter(row => row.kind === "tool").length, 1);

	// 更新前没有快照时不推断原值，快照建立后也不把未更新的旧字段写入新记录
	const records = trace.entities.filter(row => row.attributes?.sourceType === "world_state");
	assert.deepEqual(records.map(row => caption(plugin, row.label)), ["环境状态更新", "环境状态快照", "环境状态更新", "环境状态"]);
	assert.match(String(records[0]?.attributes?.explanation), /缺少完整基线/);
	assert.deepEqual(records[1]?.attributes?.state, { cwd: "D:\\库存" });
	assert.match(tools[0]!.evidence[0]!.raw!, /hidden-description/);
	assert.match(records[1]!.evidence[0]!.raw!, /hidden-account/);
	assert.doesNotMatch(records[2]!.evidence[0]!.raw!, /hidden-account/);
	assert.deepEqual(records[2]?.attributes?.state, { current_date: "2026-12-10" });
	assert.doesNotMatch(String(records[2]?.attributes?.explanation), /缺少完整基线/);
});

test("标题、指令、工具请求和命令保留普通内容，值级遮盖不能合并原本不同的发言", async t => {
	const { root, write } = fixture(t);
	const title = "检查 password=private-title 的配置";
	writeFileSync(join(root, "session_index.jsonl"), JSON.stringify({ id: thread, thread_name: title }));
	const cmd = "MODE=debug demo --password private-pass --target src";
	const text = "MODE=debug demo --password 〔内容已遮盖〕 --target src";
	const args = { cmd, env: { HOME: "/demo", API_KEY: "private-key" }, signature: "普通签名" };
	write(thread, [header, event("task_started"),
		{ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c", arguments: JSON.stringify(args) } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c", output: "首行\ntoken=private-token\n末行" } },
		event("item_completed", { item: { type: "CommandExecution", id: "cmd", command: ["demo", "--password", "private-pass", "src"] } }),
		{ type: "response_item", payload: { type: "message", role: "assistant", id: "a", content: cmd } },
		event("item_completed", { item: { type: "AgentMessage", id: "a", content: cmd.replace("private-pass", "private-other") } }),
		event("task_complete")]);
	const { trace, sessions } = await readSource(plugin, root);
	assert.equal(caption(plugin, sessions[0]?.label), "检查 password=〔内容已遮盖〕 的配置");
	const call = trace.entities.find(row => row.kind === "tool")!;
	assert.deepEqual(call.attributes?.input, { cmd: text, env: { HOME: "/demo", API_KEY: "〔内容已遮盖〕" }, signature: "普通签名" });
	assert.equal(trace.entities.find(row => row.kind === "tool.result")?.attributes?.output, "首行\ntoken=〔内容已遮盖〕\n末行");
	assert.equal(trace.entities.find(row => row.kind === "command")?.attributes?.command, "demo --password 〔内容已遮盖〕 src");
	assert.deepEqual(trace.entities.filter(row => row.kind === "message.assistant").map(row => row.text), [text, text]);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
});

test("双写顺序不影响已确认的阶段，重复标识与无标识短句不猜测最终答复", async t => {
	const { root, write } = fixture(t);
	const text = "收到";
	const phases = ["commentary", "partial_answer", "final_answer"];
	const messages = phases.flatMap((phase, i) => {
		const id = "answer_" + i;
		const response = { type: "response_item", payload: { type: "message", role: "assistant", id, content: text, phase: i === 1 ? phase : undefined } };
		const completed = event("item_completed", { item: { type: "AgentMessage", id, content: [{ type: "Text", text }], phase: i === 1 ? undefined : phase } });
		return i === 1 ? [completed, response] : [response, completed];
	});
	const repeated = { type: "response_item", payload: { type: "message", role: "assistant", id: "duplicate", content: text } };
	const ambiguous = event("item_completed", { item: { type: "AgentMessage", id: "duplicate", content: text, phase: "final_answer" } });
	const anonymous = { type: "response_item", payload: { type: "message", role: "assistant", content: text } };
	write(thread, [header, event("task_started"), ...messages, repeated, ambiguous, repeated, anonymous, anonymous, event("turn_aborted")]);
	const { trace } = await readSource(plugin, root);
	const replies = trace.entities.filter(row => row.kind === "message.assistant");
	assert.deepEqual(replies.map(row => row.attributes?.phase), [...phases, undefined, "final_answer", undefined, undefined, undefined]);
	assert.deepEqual(replies.map(row => row.evidence.length), [2, 2, 2, 1, 1, 1, 1, 1]);
});

/**
 * 构造同一用户短句的模型输入和客户端完成条目，两侧各自分配原生标识
 * @param serial 同轮内的提交编号，从 1 开始
 * @param offset 模型输入相对本轮开始的毫秒数
 * @param delay 完成条目比模型输入晚写入的毫秒数，负数表示先写完成条目
 */
function inputPair(serial: number, offset: number, delay = 0) {
	const start = Date.UTC(2026, 11, 10, 0, 0, 0) + offset;
	const messageId = "msg_input_" + serial;
	const itemId = "123e4567-e89b-42d3-a456-" + String(serial).padStart(12, "0");
	const response = { timestamp: new Date(start).toISOString(), type: "response_item", payload: {
		type: "message", id: messageId, role: "user", content: [{ type: "input_text", text: "继续" }],
		internal_chat_message_metadata_passthrough: { turn_id: "turn_1", content_item_kinds: ["user.text"] }
	} };
	const completed = { timestamp: new Date(start + delay).toISOString(), ...event("item_completed", {
		thread_id: thread, item: { type: "UserMessage", id: itemId, content: [{ type: "text", text: "继续" }] }
	}) };
	return { response, completed, messageId, itemId };
}

test("相邻用户双写按两种标识配对，正序和逆序都保留首行定位、原生键和两处证据", async t => {
	const { root, write } = fixture(t);
	const first = inputPair(1, 0);
	const second = inputPair(2, 1_000, -4);
	write(thread, [header, event("task_started"), first.response, first.completed, second.completed, second.response, event("task_complete")]);

	// 两次实际提交的文字相同，各保留一次，不能以正文为键合并整轮
	const { trace } = await readSource(plugin, root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.deepEqual(users.map(row => row.id), [thread + "/2", thread + "/4"]);
	assert.deepEqual(users.map(row => row.evidence.map(ref => ref.line)), [[3, 4], [5, 6]]);
	assert.deepEqual(users.map(row => row.evidence.map(ref => JSON.parse(ref.raw!).id)), [
		[first.messageId, first.itemId], [second.itemId, second.messageId]
	]);
	for (const [i, pair] of [first, second].entries()) {
		const user = users[i]!;
		assert.equal(user.text, "继续");
		assert.equal(user.attributes?.human, true);
		assert.ok(user.keys && user.keys.every(key => key.scope === thread));
		assert.deepEqual(user.keys.map(key => key.namespace + "/" + key.value).sort(), [
			"codex.message/" + pair.messageId, "codex.message/" + pair.itemId, "codex.item/" + pair.itemId
		].sort());
	}
});

test("不同标识的用户短句在上下文、轮次、来源、时间或相邻归属不可靠时分别保留", async t => {
	const { root, write } = fixture(t);
	const delayed = inputPair(1, 0, 500);
	const interrupted = inputPair(2, 1_000);
	const unmarked = inputPair(3, 2_000);
	const wrongTurn = inputPair(4, 3_000);
	const ambiguous = inputPair(5, 4_000);
	const alternate = inputPair(6, 4_000);
	const duplicate = inputPair(7, 5_000);
	const uncertain = inputPair(8, 6_000);
	const other = inputPair(9, 7_000);
	const text = inputPair(10, 8_000);
	Reflect.deleteProperty(unmarked.response.payload.internal_chat_message_metadata_passthrough, "content_item_kinds");
	wrongTurn.response.payload.internal_chat_message_metadata_passthrough.turn_id = "turn_2";
	uncertain.completed.timestamp = "";
	other.response.payload.id = "another_input";
	text.response.payload.content[0]!.text = "继续排查";

	// 一条完成记录夹在两个可匹配输入之间，或一个标识后来再次出现时，都不能就近选择
	write(thread, [header, event("task_started"), delayed.response, delayed.completed, interrupted.response, event("other"),
		interrupted.completed, unmarked.response, unmarked.completed, wrongTurn.response, wrongTurn.completed,
		ambiguous.response, ambiguous.completed, alternate.response, duplicate.response, duplicate.completed, event("other"),
		duplicate.response, uncertain.response, uncertain.completed, other.response, other.completed, text.response, text.completed,
		event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.ok(users.every(row => row.evidence.length === 1));
	assert.equal(users.length, 20);
});

test("同 ID 的完成记录优先匹配，助手另一个 ID 的相邻回复不能补写原回复阶段", async t => {
	const { root, write } = fixture(t);
	const { response, completed, itemId } = inputPair(1, 0, 8);
	const late = { ...response, payload: { ...response.payload, id: itemId } };
	const reply = { ...response, payload: { ...response.payload, role: "assistant", id: "msg_reply" } };
	const final = { ...completed, payload: { ...completed.payload, item: {
		type: "AgentMessage", id: "reply_2", phase: "final_answer", content: [{ type: "Text", text: "继续" }]
	} } };
	write(thread, [header, event("task_started"), response, completed, event("other"), late, reply, final, event("task_complete")]);

	// 即使被其他行隔开，唯一同 ID 的对应关系也优先于先出现的相邻候选
	const { trace } = await readSource(plugin, root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.deepEqual(users.map(row => row.evidence.map(ref => ref.line)), [[3], [4, 6]]);
	const replies = trace.entities.filter(row => row.kind === "message.assistant");
	assert.deepEqual(replies.map(row => row.attributes?.phase), [undefined, "final_answer"]);
});

/**
 * 为同一用户提问构造模型侧三段图片包装和客户端单个本机图片条目
 * @param serial 同轮内的提交编号，从 1 开始
 * @param delay 完成条目比模型输入晚写入的毫秒数，负数表示先写完成条目
 * @param wrapper 图片开闭标签的来源标记，旧记录使用 `user.text`，新版使用 `images.wrapper`
 */
function imagePair(serial: number, delay = 0, wrapper = "user.text") {
	const { response, completed, itemId } = inputPair(serial, serial * 1_000, delay);
	const path = "D:\\demo\\hidden-attachment " + serial + ".png";
	const payload = {
		...response.payload, content: [
			...response.payload.content, { type: "input_text", text: '<image name=[Image #1] path="' + path + '">' },
			{ type: "input_image", image_url: "data:image/png;base64,hidden-bytes" }, { type: "input_text", text: "</image>" }
		],
		internal_chat_message_metadata_passthrough: {
			turn_id: "turn_1", content_item_kinds: ["user.text", wrapper, "user.image", wrapper]
		}
	};
	const item = { type: "UserMessage", id: itemId, content: [{ type: "text", text: "继续" }, { type: "local_image", path }] };
	return { response: { ...response, payload }, completed: { ...completed, payload: { ...completed.payload, item } } };
}

test("带图输入按相同附件核对双写，消息和证据只保留正文及两处来源", async t => {
	const { root, write } = fixture(t);
	const first = imagePair(1, 4), second = imagePair(2, -2);
	write(thread, [header, event("task_started"), first.response, first.completed, second.completed, second.response, event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.deepEqual(users.map(row => row.id), [thread + "/2", thread + "/4"]);
	assert.deepEqual(users.map(row => row.text), ["继续", "继续"]);
	assert.deepEqual(users.map(row => row.evidence.map(ref => ref.line)), [[3, 4], [5, 6]]);
	assert.ok(users.every(user => user.evidence.every(ref => ref.masked && ref.projected && JSON.parse(ref.raw!).text === "继续")));
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|<\/?image|data:image|Image #1/);
});

test("附件不一致、标记残缺或来源不明时不按相同正文合并，旧版和同 ID 输入也不例外", async t => {
	const { root, write } = fixture(t);
	const different = imagePair(1), incomplete = imagePair(2), unmarked = imagePair(3);
	const legacy = imagePair(4), shared = imagePair(5), missing = imagePair(6);
	different.completed.payload.item.content[1]!.path = "D:\\demo\\hidden-other.png";
	incomplete.response.payload.content.pop();
	incomplete.response.payload.internal_chat_message_metadata_passthrough.content_item_kinds.pop();
	unmarked.response.payload.internal_chat_message_metadata_passthrough.content_item_kinds[2] = "user.text";

	// 即使常规消息可按 ID 或旧版相邻规则配对，图片仍需核对两侧的完整结构
	legacy.response.payload.id = "";
	legacy.completed.payload.item.content[1]!.path = "D:\\demo\\hidden-unrelated.png";
	shared.response.payload.id = shared.completed.payload.item.id;
	shared.completed.payload.item.content[1]!.path = "D:\\demo\\hidden-unrelated.png";
	missing.completed.payload.item.content.pop();

	// 未知来源以及开闭标签来源不一致时，不能只凭标签文字和附件路径配对
	const unknown = imagePair(7, 4, "unknown"), mixed = imagePair(8, 4, "images.wrapper");
	mixed.response.payload.internal_chat_message_metadata_passthrough.content_item_kinds[3] = "user.text";
	const samples = [different, incomplete, unmarked, legacy, shared, missing, unknown, mixed];
	write(thread, [header, event("task_started"), ...samples.flatMap(pair => [pair.response, pair.completed]), event("task_complete")]);
	const { trace } = await readSource(plugin, root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.equal(users.length, samples.length * 2);
	assert.ok(users.every(row => row.text === "继续" && row.evidence.length === 1));
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|<\/?image|data:image|Image #1/);
});

/**
 * 通过公开契约观察批次与资源流，不读取插件内部候选索引
 * @param hooks 由测试提供的读取、暂存与取消检查
 */
function observed(hooks: {
	/** 单个活动交付给宿主的时点 */
	stage?: IPluginContext["stage"];

	/** 打开入口时登记的图片及其原始证据 */
	image?: IPluginContext["image"];

	/** 每次实际打开物理日志时收到相对路径 */
	read: (path: string) => void;

	/** 每个批次交付前报告活动数量 */
	batch: (size: number) => void;

	/** 外部测试控制的取消信号 */
	signal?: AbortSignal;
}) {
	return { ...plugin, source: {
		...plugin.source,
		/**
		 * 在每次资源访问和批次交付处调用相应的测试钩子
		 * @param ctx 合成数据根的只读服务
		 * @param entry 合成主线程入口
		 */
		async *open(ctx: IPluginContext, entry: IEntryPoint) {
			for await (const batch of plugin.source.open({
				...ctx, stage: hooks.stage, image: hooks.image, signal: hooks.signal ?? ctx.signal,
				/**
				 * 跟踪物理文件的读取顺序
				 * @param path 正在打开的相对路径
				 */
				async *jsonl(path) {
					hooks.read(path);
					yield* ctx.jsonl(path);
				},
			}, entry)) {
				hooks.batch(batch.entities?.length ?? 0);
				assert.ok(Object.values(batch).every(rows => rows.length <= 512));
				yield batch;
			}
		},
	} };
}

test("Codex Desktop 使用 images.wrapper 时，每次带图输入只显示一条消息并登记一次图片", async t => {
	const { root, write } = fixture(t);

	// 复现同轮内相差 4 毫秒的双写，第二次同文提交由客户端先写入
	const first = imagePair(1, 4, "images.wrapper"), second = imagePair(2, -4, "images.wrapper");
	write(thread, [header, event("task_started"), first.response, first.completed, second.completed, second.response, event("task_complete")]);
	const seen: unknown[] = [];
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		image: (id, ref, value) => seen.push([id, ref.line, value])
	}), root);

	// 两次提交分别保留两处证据，即使客户端先写入，也优先登记模型侧的内嵌图
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.deepEqual(users.map(row => row.text), ["继续", "继续"]);
	assert.deepEqual(users.map(row => row.evidence.map(ref => ref.line)), [[3, 4], [5, 6]]);
	assert.deepEqual(seen, [
		[users[0]!.id, 3, "data:image/png;base64,hidden-bytes"],
		[users[1]!.id, 6, "data:image/png;base64,hidden-bytes"]
	]);
});

test("图片登记优先使用内嵌版本，纯图、多图及客户端先写时均沿用原消息", async t => {
	const { root, write } = fixture(t);
	const first = imagePair(1), second = imagePair(2), third = imagePair(3);

	// 第一条消息按客户端先写的顺序保存两图，第二条仅有图片，第三条缺少模型侧副本
	const file = "D:\\demo\\hidden-second.png";
	first.completed.payload.item.content.push({ type: "local_image", path: file });
	first.response.payload.content.push({ type: "input_text", text: '<image name=[Image #2] path="' + file + '">' },
		{ type: "input_image", image_url: "data:image/png;base64,hidden-second" }, { type: "input_text", text: "</image>" });
	first.response.payload.internal_chat_message_metadata_passthrough.content_item_kinds.push("user.text", "user.image", "user.text");
	second.completed.payload.item.content.shift();
	second.response.payload.content.shift();
	second.response.payload.internal_chat_message_metadata_passthrough.content_item_kinds.shift();
	write(thread, [header, event("task_started"), first.completed, first.response, second.response, second.completed,
		third.completed, event("task_complete")], 0, true);

	const seen: unknown[] = [];
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		image: (id, ref, value, source) => seen.push([id, ref.line, value, source])
	}), root);
	const users = trace.entities.filter(row => row.kind === "message.user");
	assert.deepEqual(users.map(row => row.evidence.map(ref => ref.line)), [[3, 4], [5, 6], [7]]);
	assert.deepEqual(seen, [
		[users[0]!.id, 4, "data:image/png;base64,hidden-bytes", undefined],
		[users[0]!.id, 4, "data:image/png;base64,hidden-second", undefined],
		[users[1]!.id, 5, "data:image/png;base64,hidden-bytes", undefined],
		[users[2]!.id, 7, third.completed.payload.item.content[1]!.path, "file"]
	]);
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|data:image|Image #/);
});

test("保留用户正文中的附件说明，工具回执与生图结果不额外公开图片载荷和路径", async t => {
	const { root, write } = fixture(t);
	const file = "D:\\demo\\hidden-image.png";
	const image = { type: "input_image", image_url: "data:image/png;base64,hidden-bytes" };

	// 正文自带的图片文件名和路径应原样展示，生图记录中的独立保存路径仍只用于读图
	const preamble = "# Files mentioned by the user:\n\n## screenshot.png: D:/demo/screenshot.png\nImage attachment: true\n\n# My request:\n检查图片";
	write(thread, [header, event("task_started"),
		{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: preamble }, image] } },
		{ type: "response_item", payload: { type: "function_call", name: "read", call_id: "call", arguments: "{}" } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "call", output: [
			{ type: "input_text", text: "已读取" }, image, { type: "input_image", image_url: "https://hidden-example.invalid/x.png" }
		] } },
		event("item_completed", { item: { type: "ImageGeneration", id: "i1", saved_path: file } }),
		{ type: "response_item", payload: { type: "image_generation_call", id: "i1", status: "completed", result: "hidden-generation" } },
		event("item_completed", { item: { type: "ImageGeneration", id: "i2", saved_path: file } }),
		event("item_completed", { item: { type: "McpToolCall", id: "mcp", result: { Ok: { content: [{ type: "image", data: "hidden-mcp" }] } } } }),
		{ type: "response_item", payload: { type: "message", role: "assistant", content: [image] } },
		event("task_complete")]);
	const seen: unknown[] = [];
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		image: (id, ref, value, source) => seen.push([id, ref.line, value, source])
	}), root);
	assert.deepEqual(seen, [
		[thread + "/2", 3, image.image_url, undefined],
		[thread + "/4", 5, image.image_url, undefined],
		[thread + "/4", 5, undefined, undefined],
		[thread + "/6", 7, "hidden-generation", undefined],
		[thread + "/7", 8, file, "file"],
		[thread + "/8", 9, "hidden-mcp", undefined],
		[thread + "/9", 10, image.image_url, undefined]
	]);
	assert.equal(trace.entities.filter(row => row.kind === "message.assistant").length, 3);
	assert.equal(trace.entities.find(row => row.kind === "message.user")!.text, preamble);
	assert.equal(trace.entities.find(row => row.kind === "tool.result")!.attributes?.output, "已读取");
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|data:image/);
});

test("JSON 字符串形式的图片回执先剥离载荷再暂存，普通 JSON 和终端文本保持原样", async t => {
	const { root, write } = fixture(t);
	const file = "D:\\demo\\hidden-capture.png";
	const data = "iVBORw0KGgoA" + "A".repeat(500_000);
	const plain = '{ "content": [{ "type": "text", "text": "image" }] }';
	const terminal = '打印示例 [{"type":"local_image","path":"C:/example.png"}]';

	// 同一图同时在 MCP 结果和序列化模型回执中出现，超长原值只交给私有定位服务
	const image = { type: "output_image", data };
	write(thread, [header, event("task_started"),
		event("item_completed", { item: { type: "McpToolCall", id: "mcp", call_id: "c1", result: { content: [image] } } }),
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c1",
			output: JSON.stringify([{ type: "text", text: "完成" }, image]) } },
		{ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c2",
			output: JSON.stringify({ content: [{ type: "local_image", path: file }, { type: "image_generation_call", result: "hidden-generated" }] }) } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c3",
			output: JSON.stringify({ role: "system", content: [image] }) } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c4", output: plain } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c5", output: terminal } },
		event("task_complete")]);
	const seen: unknown[] = [];
	const excluded = /hidden-|A{256}/;
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		stage: entity => assert.doesNotMatch(JSON.stringify(entity), excluded),
		image: (id, ref, value, source) => seen.push([id, ref.line, value, source])
	}), root);
	assert.deepEqual(seen, [
		[thread + "/3", 4, data, undefined],
		[thread + "/4", 5, file, "file"],
		[thread + "/4", 5, "hidden-generated", undefined]
	]);
	assert.deepEqual(trace.entities.filter(row => row.kind === "tool.result").map(row => row.attributes?.output),
		["完成", undefined, undefined, plain, terminal]);
	assert.doesNotMatch(JSON.stringify(trace), excluded);
});

test("同轮 MCP 执行与回执的整组图片一致时仅登记回执，同一工具返回的其他图片仍可见", async t => {
	const { root, write } = fixture(t);
	const item = { type: "McpToolCall", id: "mcp", call_id: "c1", result: { content: [{ type: "image", data: "hidden-mcp" }] } };
	write(thread, [header, event("task_started"), event("item_completed", { item }),
		{ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: [
			{ type: "input_image", image_url: "data:image/png;base64,hidden-mcp" }
		] } },
		event("item_completed", { item: { ...item, id: "other", result: { content: [{ type: "image", data: "hidden-different" }] } } }),
		event("task_complete")]);
	const seen: unknown[] = [];
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		image: (id, ref, value) => seen.push([id, ref.line, value])
	}), root);
	assert.deepEqual(seen, [[thread + "/3", 4, "data:image/png;base64,hidden-mcp"], [thread + "/4", 5, "hidden-different"]]);
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|data:image/);
});

test("模型侧缺图时只回退到已配对的本机附件，内部来源和伪装成图片的正文不能登记原值", async t => {
	const { root, write } = fixture(t);
	const first = imagePair(1), second = imagePair(2);
	for (const pair of [first, second]) {
		const block = pair.response.payload.content[2]!;
		if ("image_url" in block) block.image_url = "";
	}
	const image = { type: "input_image", image_url: "data:image/png;base64,hidden-image" };
	write(thread, [header, event("task_started"), first.response, first.completed, second.completed, second.response,
		{ type: "response_item", payload: { type: "message", role: "user", content: [image],
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["developer.image"] } } },
		{ type: "response_item", payload: { type: "message", role: "assistant", content: [{ ...image, isHidden: true }] } },
		{ type: "response_item", payload: { type: "message", role: "user", content: [{ ...image, type: "input_text", text: "<image>" }] } },
		event("task_complete")]);
	const seen: unknown[] = [];
	const { trace } = await readSource(observed({
		read: () => {}, batch: () => {},
		image: (id, ref, value, source) => seen.push([id, ref.line, value, source])
	}), root);
	assert.deepEqual(seen, [
		[thread + "/2", 4, first.completed.payload.item.content[1]!.path, "file"],
		[thread + "/4", 5, second.completed.payload.item.content[1]!.path, "file"],
		[thread + "/8", 9, undefined, undefined]
	]);
	assert.doesNotMatch(JSON.stringify(trace), /hidden-|data:image/);
});

test("线程活动在 512 项边界逐批交付，序号不重排", async t => {
	for (const size of [511, 512, 513]) {
		const { root, write } = fixture(t);
		write(thread, [header, ...Array.from({ length: size - 1 }, () => event("other"))]);
		const sizes: number[] = [];
		const source = observed({ batch: count => sizes.push(count), read: () => {} });
		const { trace } = await readSource(source, root, thread);
		assert.deepEqual(sizes, size > 512 ? [512, 1] : [size]);
		assert.deepEqual(trace.entities.map(row => row.sequence), Array.from({ length: size }, (_, i) => i));
	}
});

test("跨批次核对迟到的重复键，父级交付后读取子代理并保留长输出及原始定位", async t => {
	const { root, write } = fixture(t);
	const call = { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{}", call_id: "call" } };
	const result = { type: "response_item", payload: { type: "function_call_output", call_id: "call", output: "库存\n".repeat(8192) + "done" } };
	const child = event("item_completed", { item: { type: "SubAgentActivity", id: "spawn", kind: "started", agent_thread_id: subagent } });
	const same = { ...call, payload: { ...call.payload, call_id: "shared" } };
	write(thread, [header, event("task_started"), call, same, { ...result, payload: { ...result.payload, call_id: "shared" } }, child,
		...Array.from({ length: 1200 }, () => event("progress")), result, same, event("task_complete")], 0, true);
	write(subagent, [{ type: "session_meta", payload: { id: subagent, parent_thread_id: thread } }, event("task_started"), call, result, event("task_complete")]);

	// 捕获首次子日志打开时的父级交付总数，检查各自线程相同调用键互不干扰
	let count = 0;
	let parentRows: number | undefined;
	const staged: string[] = [];
	const source = observed({
		batch: size => { count += size; },
		read: path => { if (path.includes(subagent)) parentRows ??= count; },
		stage: entity => { if (entity.attributes?.output === result.payload.output) staged.push(entity.id); },
	});
	const { trace } = await readSource(source, root, thread);
	assert.equal(parentRows, 1208);
	assert.equal(trace.entities.length, 1212);
	assert.deepEqual(trace.entities.map(row => row.sequence), trace.entities.map((_, index) => index));
	const replies = trace.relations.filter(edge => edge.kind === "respondsTo");
	assert.deepEqual(replies.map(row => [row.from.id, row.to.id]), [[thread + "/1206", thread + "/2"], [subagent + "/3", subagent + "/2"]]);
	assert.deepEqual(staged, [thread + "/4", thread + "/1206", subagent + "/3"]);
	const request = trace.entities[2]!;
	const reply = trace.entities.find(row => row.id === replies[0]!.from.id)!;
	assert.equal(reply.attributes?.output, result.payload.output);
	assert.equal(request.evidence.length, 1);
	assert.equal(Object.hasOwn(request.attributes!, "output"), false);
	assert.deepEqual([request, reply].map(row => row.evidence[0]!.line), [3, 1207]);
	assert.equal(JSON.parse(reply.evidence[0]!.raw!).payload.output, result.payload.output);
	assert.equal(trace.diagnostics.find(issue => issue.entity === thread + "/4")?.candidates?.length, 2);
});

test("取消批次交付后不再打开已派发的子线程", async t => {
	const { root, write } = fixture(t);
	const child = event("item_completed", { item: { type: "SubAgentActivity", id: "spawn", kind: "started", agent_thread_id: subagent } });
	write(thread, [header, child, ...Array.from({ length: 900 }, () => event("progress"))]);
	write(subagent, [{ type: "session_meta", payload: { id: subagent, parent_thread_id: thread } }]);
	const controller = new AbortController();
	let opened = false;
	let received = 0;
	const source = observed({
		signal: controller.signal,
		batch: () => { received++; controller.abort(); },
		read: path => { if (path.includes(subagent)) opened = true; },
	});
	await assert.rejects(readSource(source, root, thread), { name: "AbortError" });
	assert.equal(received, 1);
	assert.equal(opened, false);
});

test("可选子线程的序号缺口只产生派发诊断，解码或暂存故障终止构建", async t => {
	const { root, write } = fixture(t);
	const child = event("item_completed", { item: { type: "SubAgentActivity", id: "spawn", kind: "started", agent_thread_id: subagent } });
	const meta = { type: "session_meta", payload: { id: subagent, parent_thread_id: thread } };
	write(thread, [header, child]);
	write(subagent, [meta, { ...event("progress"), ordinal: 2 }]);

	// 同一份残缺历史不能独立发布，也不能把子线程内已读的前半段混入父级
	await assert.rejects(readSource(plugin, root, subagent), SyntaxError);
	const { trace } = await readSource(plugin, root, thread);
	assert.equal(trace.entities.length, 2);
	assert.equal(trace.actors.length, 1);
	assert.ok(trace.diagnostics.some(issue => issue.entity === thread + "/1" && caption(plugin, issue.message).includes("子代理")));

	// 普通 SyntaxError 可能来自原始 JSON 解码，只能处理插件主动标明的历史边界冲突
	write(subagent, [meta, event("progress")]);
	const source = observed({
		batch: () => {},
		read: path => { if (path.includes(subagent)) throw new SyntaxError("子线程解码失败"); },
	});
	await assert.rejects(readSource(source, root, thread), /子线程解码失败/);
	const spill = observed({
		batch: () => {},
		read: () => {},
		stage: entity => { if (entity.actor === subagent) throw new Error("子线程暂存失败"); },
	});
	await assert.rejects(readSource(spill, root, thread), /子线程暂存失败/);
});
