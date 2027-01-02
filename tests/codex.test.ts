import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import { operationPage } from "../packages/engine/operation-query.ts";
import { project } from "../packages/engine/projection.ts";
import { statistics } from "../packages/engine/statistics.ts";
import plugin from "../plugins/codex/index.ts";
import { codexBranch, codexBranchId, codexMessages, codexPatch, codexPolling, codexRead, codexScript, codexShell } from "./fixtures/products/codex.ts";

/**
 * 从合成文件走正式插件目录、分段读取、批次暂存及完整关系投影
 * @param files 相对路径与原始 JSONL 文本
 * @param entryId 多入口样本选择的物理日志
 */
async function replay(files: Record<string, string>, entryId?: string) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-codex-"));
	try {
		for (const [path, body] of Object.entries(files)) {
			const file = join(root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, body, { flag: "wx" });
		}
		const { trace, issues } = await readPlugin(plugin, root, { entryId });
		assert.ok(trace);
		const projection = project(trace);
		const facts = trace.entities.flatMap(row => row.facts ?? []);
		const links = trace.relations.filter(edge => edge.from.type === "fact");
		const page = (q: string) => operationPage(projection, { q });
		return { trace, issues, projection, facts, links, page, stats: statistics(projection) };
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

/**
 * 在单一物理日志中构造额外的协议反例，修改后按原顺序重新分配序号
 * @param files 只有一个入口的合成样本
 * @param change 增补标识、注入冲突或补充新的时间字段
 */
function variant(files: Record<string, string>, change: (rows: any[]) => void) {
	const [file, text] = Object.entries(files)[0]!;
	const rows = text.trim().split("\n").map(line => JSON.parse(line));
	change(rows);
	return { [file]: rows.map((row, ordinal) => JSON.stringify({ ...row, ordinal }) + "\n").join("") };
}

test("Codex 请求可按输入、命令和目标检索，独立执行不凭同文确认归属或读取", async () => {
	const { facts, stats, page, links, projection, trace } = await replay(codexRead);
	const request = facts.find(fact => fact.role === "invocation")!;
	const execution = facts.find(fact => fact.role === "execution")!;
	assert.equal(request.action?.command?.raw, "Get-Content -Raw src/demo.ts");
	assert.deepEqual(request.action?.purposes, [{ source: "agent", role: "justification", text: "Allow sample access?" }]);
	assert.deepEqual(execution.action?.command?.argv, ["pwsh", "-Command", request.action?.command?.raw]);
	assert.deepEqual(links.map(edge => edge.kind), ["respondsTo"]);
	assert.equal(projection.operations.length, 2);
	assert.equal(stats.files.changes.read, 0);
	assert.equal(stats.units.command, 1);
	assert.deepEqual(trace.entities.filter(row => row.facts).map(row => row.evidence.map(ref => ref.line)), [[3], [4], [5]]);
	for (const q of ["input:demo.ts", "command:demo.ts", "file:demo.ts"]) {
		assert.ok(page(q).items.some(item => item.endpoints.some(row => row.fact === request.id)), q);
	}
	assert.equal(page("command:demo.ts output:example").total, 1);
	assert.equal(page("effect:read").total, 0);
});

test("Codex 三个补丁意图、两份逐文件影响与修订，移动保留双端，失败不算生效", async () => {
	const { facts, trace, stats, page, links } = await replay(codexPatch);
	assert.deepEqual(facts[0]?.action?.targets?.map(t => t.value), ["src/a.ts", "src/b.ts", "src/c.ts"]);
	assert.deepEqual(["a", "b", "c"].map(name => page("file:src/" + name + ".ts").total), [2, 2, 1]);
	assert.deepEqual([stats.facts.invocation, stats.facts.execution, stats.facts.effect], [1, 0, 2]);
	assert.deepEqual(stats.files.effects.map(item => item.change), ["modify", "create"]);
	assert.deepEqual(stats.files.revisions.map(item => [item.artifact, item.kind, item.facts.length]), [["src/a.ts", "change", 1], ["src/b.ts", "change", 1]]);
	assert.equal(links.filter(link => link.kind === "produces").length, 0);
	const file = trace.entities.find(row => row.kind === "file")!;
	assert.deepEqual(file.facts?.map(fact => file.evidence[fact.evidence[0]!]!.pointer), trace.revisions.map(revision => revision.evidence![0]!.pointer));

	// 只有直接调用键能够证实补丁归属，继承旧路径必须关联到移动后的资源
	const moved = await replay(variant(codexPatch, rows => {
		const item = rows[3].payload.item;
		item.call_id = "patch";
		item.changes["src/a.ts"].move_path = "src/new.ts";
	}));
	assert.equal(moved.links.filter(link => link.kind === "produces").length, 2);
	assert.equal(moved.projection.operations.length, 1);
	assert.deepEqual(moved.stats.files.effects.map(item => [item.change, item.previousArtifact, item.artifact]),
		[["move", "src/a.ts", "src/new.ts"], ["create", undefined, "src/b.ts"]]);
	const failed = await replay(variant(codexPatch, rows => { rows[3].payload.item.status = "failed"; }));
	assert.equal(failed.trace.revisions.length, 0);
	assert.equal(failed.stats.facts.effect, 0);
});

test("Codex 脚本保留原文，只有确认调用键时归入两个独立命令", async () => {
	const script = await replay(codexScript);
	assert.equal(script.page("script:load").total, 1);
	assert.equal(script.page("command:load").total, 0);
	assert.equal(script.stats.units.command, 2);
	assert.equal(script.projection.operations.length, 3);
	assert.equal(script.links.some(edge => edge.kind === "executes"), false);
	const explicit = await replay(variant(codexScript, rows => {
		rows[3].payload.item.call_id = rows[4].payload.item.call_id = "wrap";
		rows[3].payload.item.duration = { secs: 0, nanos: 125000000 };
	}));
	assert.equal(explicit.projection.operations.length, 1);
	assert.deepEqual(explicit.projection.operations[0]?.attempts.map(attempt => attempt.executionMs), [500, 500]);
	assert.equal(explicit.page("reportedDuration:>100ms").total, 1);
	assert.equal(explicit.page("reportedDuration:>200ms").total, 0);
	assert.equal(explicit.links.filter(edge => edge.kind === "executes").length, 2);
});

test("Codex 物理前缀的发起者、命令、结果和修订按共同范围选择", async () => {
	const { trace, projection, facts, stats } = await replay(codexBranch, codexBranchId);
	const inherited = statistics(projection, { history: ["inherited"] });
	assert.deepEqual(stats.facts, { invocation: 1, execution: 1, receipt: 1, effect: 0, proposal: 0, observation: 0 });
	assert.deepEqual(inherited.facts, { ...stats.facts, effect: 1 });
	assert.deepEqual(inherited.files.revisions.map(v => v.artifact), ["base.ts"]);
	assert.equal(stats.files.revisions.length, 0);
	assert.equal(facts.some(fact => fact.identity?.value === "tail"), false);
	const rows = trace.entities.filter(row => row.scope.history === "inherited");
	assert.ok(rows.every(row => row.scope.stream === row.actor && row.actor === row.scope.segment && row.actor !== codexBranchId && row.scope.origin));
	assert.ok(trace.entities.filter(row => row.scope.history === "current").every(row => row.actor === codexBranchId));
	assert.equal(stats.byHistory.superseded.invocation, 0);
});

test("Codex 同线程回退保留旧尾，复用的轮次、调用、修改和用量身份与当前范围隔离", async () => {
	const [file, text] = Object.entries(codexRead)[0]!;
	const rows = text.trim().split("\n").map(line => JSON.parse(line));
	const thread = rows[0].payload.id;
	const branch = file.replace(thread, thread + "_" + codexBranchId);
	const base = { thread_id: thread, end_ordinal_exclusive: rows.length, end_byte_offset: Buffer.byteLength(text) };

	/**
	 * 让两条分支重复使用各层原生标识，只有物理段和输出不同
	 * @param active 是否为回退后写入的新段
	 */
	function suffix(active: boolean) {
		const items: object[] = [
			{ type: "event_msg", payload: { type: "task_started", turn_id: "reuse" } },
			{ type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"git status"}', call_id: "again" } },
			{ type: "event_msg", payload: { type: "item_completed", turn_id: "reuse", item: {
				type: "CommandExecution", id: "job", command: ["git", "status"], call_id: "again", exit_code: active ? 0 : 3
			} } },
			{ type: "response_item", payload: { type: "function_call_output", call_id: "again",
				output: "Process exited with code " + (active ? 0 : 3) + "\nOutput:\n" + (active ? "retained" : "discarded") } },
			{ type: "event_msg", payload: { type: "item_completed", turn_id: "reuse", item: {
				type: "FileChange", id: "saved", status: "completed", changes: { "src/demo.ts": { type: "add", content: active ? "a" : "b" } }
			} } },
			{ type: "token_usage_record", payload: { response_id: "usage", usage: { input_tokens: active ? 7 : 12 } } },
			{ type: "event_msg", payload: { type: "task_complete", turn_id: "reuse" } }
		];
		if (active) items.unshift({ type: "session_meta", payload: { id: thread, history_base: base } });
		return items.map((row, i) => JSON.stringify({ ...row, ordinal: rows.length + i }) + "\n").join("");
	}

	const previous = suffix(false);
	const files = { [file]: text + previous, [branch]: suffix(true) };
	const { trace, projection, stats, issues, page } = await replay(files, codexBranchId);
	assert.deepEqual(issues, []);
	assert.deepEqual(stats.facts, { invocation: 2, execution: 2, receipt: 2, effect: 1, proposal: 0, observation: 0 });
	assert.deepEqual(stats.byHistory.superseded, { ...stats.facts, invocation: 1, execution: 1, receipt: 1 });
	assert.equal(stats.requestOutcomes.failed, 0);
	assert.equal(page("output:discarded").total, 0);
	assert.equal(page("output:retained").total, 1);
	assert.deepEqual(stats.measurements.map(metric => metric.sum), [7]);
	assert.deepEqual(stats.files.revisions.map(row => row.active), [true]);

	// 旧尾按原物理位置取证，联合范围只多一个旧请求及其独立的计量和修订
	const discarded = statistics(projection, { history: ["superseded"] });
	assert.equal(discarded.requestOutcomes.failed, 1);
	assert.deepEqual(discarded.measurements.map(metric => metric.sum), [12]);
	assert.deepEqual(discarded.files.revisions.map(row => row.active), [false]);
	const history = trace.entities.filter(row => row.scope.history === "superseded");
	assert.equal(history.length, 6);
	assert.ok(history.every(row => row.scope.segment === thread && row.scope.stream === thread && row.evidence[0]!.line! > rows.length));
	const union = statistics(projection, { history: ["current", "superseded"] });
	assert.equal(union.facts.invocation, 3);
	assert.equal(union.measurements.reduce((sum, group) => sum + (group.sum ?? 0), 0), 19);
	assert.equal(union.files.revisions.length, 2);

	// 直接打开原物理入口依然能读取旧尾，被替换部分的损坏只影响该可选尾段
	const original = await replay(files, thread);
	assert.equal(original.page("output:discarded").total, 1);
	assert.equal(original.stats.byHistory.superseded.invocation, 0);
	for (const damaged of [previous + '{"ordinal":500}\n', previous + '{invalid}\n']) {
		const result = await replay({ ...files, [file]: text + damaged }, codexBranchId);
		assert.deepEqual(result.stats.facts, stats.facts);
		assert.equal(result.stats.byHistory.superseded.invocation, 0);
		assert.ok(result.trace.diagnostics.some(row => row.code === "invalidHistoryBoundary"));
	}
});

test("Codex 相同 ID 双写保留两端证据，缺标识不靠文本消重，辅助记录单列", async () => {
	const { trace, stats } = await replay(variant(codexMessages, rows => {
		rows.splice(-1, 0, { type: "response_item", payload: { type: "reasoning" } },
			{ type: "turn_context", payload: { model: "demo" } },
			{ type: "response_item", payload: { type: "message", role: "assistant", content: "Done" } });
	}));
	assert.equal(stats.messages, 6);
	assert.deepEqual(trace.entities.filter(row => row.message).map(row => [row.message?.stage, row.evidence.map(ref => ref.line)]),
		[["input", [3]], ["input", [4]], ["progress", [5, 6]], ["final", [7]], ["final", [8]], ["unknown", [11]]]);
	assert.deepEqual(trace.entities.flatMap(row => row.auxiliary ?? []), ["metadata"]);
	assert.equal(trace.entities.find(row => row.attributes?.sourceType === "reasoning")?.auxiliary, undefined);
});

test("Codex 只解码完整工具封套，非零退出可检索，运行中或正文伪造的结果保持未知", async () => {
	const { facts, stats, page } = await replay(codexShell);
	const replies = facts.filter(f => f.role === "receipt");
	assert.deepEqual(replies.map(f => [f.stage, f.result?.outcome, f.result?.exitCode]), [
		["completed", "success", 0], ["completed", "failed", 2], ["completed", "unknown", undefined], ["accepted", "unknown", undefined]
	]);
	assert.equal(stats.facts.execution, 0);
	assert.equal(page("requestStatus:failed").total, 1);
	assert.equal(page("status:failed output:invalid").total, 1);
	assert.equal(page("executionStatus:failed").total, 0);
	assert.equal(page("exitCode:2").total, 1);
	assert.equal(page("exitCode:9").total, 0);

	// 已知版本另有总行数字段，工具名不匹配时不得借用封套
	const extra = await replay(variant(codexShell, rows => {
		rows[2].payload.name = "other";
		rows[5].payload.output = "Exit code: -1\r\nWall time: 0 seconds\r\nTotal output lines: 15\r\nOutput:\r\n";
		rows[9].payload.output = "Chunk ID: 9d1a\r\nWall time: 1.0 seconds\r\nProcess exited with code 7\r\nOriginal token count: 6\r\nOutput:\r\n";
	}));
	assert.deepEqual(extra.facts.filter(f => f.role === "receipt").map(f => f.result?.exitCode), [undefined, -1, undefined, 7]);
});

test("Codex 独立进程缺少直接键时保留两项，补齐句柄后同一进程只计一次尝试", async () => {
	const sample = await replay(codexPolling);
	assert.equal(sample.projection.operations.length, 2);
	assert.equal(sample.links.some(link => link.kind === "reports" || link.kind === "executes"), false);
	const linked = await replay(variant(codexPolling, rows => { rows[9].payload.item.process_id = "42"; }));
	assert.deepEqual(linked.stats.facts, { invocation: 4, execution: 1, receipt: 4, effect: 0, proposal: 0, observation: 0 });
	assert.equal(linked.projection.operations.length, 1);
	assert.equal(linked.links.filter(link => link.kind === "continues").length, 3);
	assert.equal(linked.links.filter(link => link.kind === "reports").length, 1);
	assert.equal(linked.stats.modes.poll, 3);
	assert.equal(linked.stats.requestOutcomes.success, 3);
	assert.equal(linked.stats.executionOutcomes.failed, 1);
	assert.equal(linked.projection.operations[0]?.attempts[0]?.executionMs, 6500);
	const input = await replay(variant(codexPolling, rows => {
		rows[4].payload.arguments = '{"session_id":42,"chars":"x"}';
		rows[9].payload.item.process_id = "42";
	}));
	assert.equal(input.projection.operations.length, 2);
	assert.equal(input.stats.modes.input, 1);
	const reused = await replay(variant(codexPolling, rows => {
		rows.splice(-1, 0, ...rows.slice(2, 4).map(row => ({ ...row, payload: { ...row.payload, call_id: "restart" } })));
	}));
	assert.equal(reused.links.filter(link => link.kind === "continues").length, 0);
});

test("Codex 一次轮询收到不同进程句柄时保留两份回执，只断开该次续接", async () => {
	// 第二份交付改变了句柄，不能仅依据第一份输出建立续接
	const result = await replay(variant(codexPolling, rows => {
		const reply = rows[5];
		rows.splice(6, 0, { ...reply, payload: { ...reply.payload, output: "Process running with session ID 43\nOutput:\nother" } });
	}));
	const replies = result.trace.entities.filter(row => row.kind === "tool.result" && row.attributes?.callId === "first");
	assert.deepEqual(replies.map(row => row.evidence[0]?.line), [6, 7]);
	assert.deepEqual(replies.map(row => row.facts?.[0]?.identity?.namespace), ["codex.record", "codex.record"]);
	assert.equal(result.links.filter(link => link.kind === "respondsTo").length, 5);
	assert.equal(result.links.filter(link => link.kind === "continues").length, 2);
});

test("Codex 跨批次同轮冲突不能抢占回执，跨轮复用原生调用键仍能独立配对", async () => {
	const late = await replay(variant(codexRead, rows => {
		rows.splice(-1, 0, ...Array.from({ length: 514 }, () => ({ type: "event_msg", payload: { type: "sample" } })), rows[2]);
	}));
	assert.equal(late.stats.facts.invocation, 2);
	assert.equal(late.stats.requestsWithReceipt, 0);
	assert.equal(late.links.length, 0);
	const repeated = await replay(variant(codexRead, rows => {
		rows.push(...rows.slice(1).map(row => ({ ...row, payload: { ...row.payload, turn_id: "turn-2" } })));
	}));
	assert.equal(repeated.stats.facts.invocation, 2);
	assert.equal(repeated.stats.requestsWithReceipt, 2);
	assert.equal(repeated.links.filter(edge => edge.kind === "respondsTo").length, 2);
	assert.deepEqual(repeated.issues, []);
});

test("Codex 子代理复制的回执不污染主请求，原协议中的多份独立交付仍可见", async () => {
	const [file, body] = Object.entries(codexRead)[0]!;
	const rows = body.trim().split("\n").map(line => JSON.parse(line));
	const parent = rows[0].payload.id;
	const child = codexBranchId;
	const primary = variant(codexRead, main => {
		main.splice(-1, 0, { type: "event_msg", payload: { type: "item_completed", turn_id: "turn-main",
			item: { type: "SubAgentActivity", id: "start", agent_thread_id: child, kind: "started" } } });
	});

	// 同一个请求和唯一响应进入子代理的提示前缀，子代理自身的任务从第 5 号记录开始
	const copied = variant(codexRead, prefix => {
		prefix.splice(0, prefix.length, { type: "session_meta", payload: { id: child, parent_thread_id: parent, subagent_history_start_ordinal: 5 } },
			rows[1], rows[2], rows[4], rows[5], rows[1], { type: "response_item", payload: { type: "message", role: "user", content: "Subtask" } }, rows[5]);
	});
	const result = await replay({ ...primary, [file.replace(parent, child)]: copied[file]! }, parent);
	assert.equal(result.stats.requestOutcomes.conflict, 0);
	assert.equal(result.stats.requestOutcomes.success, 1);
	assert.equal(result.trace.entities.find(row => row.message)?.message?.stage, "delegatedInput");
	assert.equal(result.stats.byHistory.inherited.receipt, 1);
	const union = statistics(result.projection, { history: ["current", "inherited"] });
	assert.deepEqual([union.facts.invocation, union.facts.receipt], [1, 1]);

	// 部分复制前缀仅保留响应通道与轮次 ID，副本写入时间不应制造原请求的时点冲突
	const withoutBoundaries = variant(copied, prefix => {
		prefix.splice(1, 1);
		prefix.splice(3, 1);
		prefix[0].payload.subagent_history_start_ordinal = 3;
		for (const row of prefix.slice(1, 3)) {
			row.payload.turn_id = "turn-main";
			row.timestamp = "2026-01-03T01:00:00Z";
		}
	});
	const replayed = await replay({ ...primary, [file.replace(parent, child)]: withoutBoundaries[file]! }, parent);
	assert.equal(replayed.projection.operations.find(operation => operation.basis === "invocation")?.durationMs, 2000);
	assert.equal(statistics(replayed.projection, { history: ["current", "inherited"] }).facts.receipt, 1);

	// 同一原始物理段明确给出两份交付，禁止用 call_id 压成一个终态
	const multi = await replay(variant(codexRead, main => { main.splice(-1, 0, main[4]); }));
	assert.equal(multi.stats.facts.receipt, 2);
	assert.equal(multi.stats.requestOutcomes.conflict, 1);
});

test("Codex 直接拒绝不产生进程，开始与完成阶段使用同一个原生执行身份", async () => {
	const denied = await replay(variant(codexRead, rows => {
		const item = rows[3].payload.item;
		item.call_id = "read";
		item.status = "declined";
		delete item.exit_code;
		rows.splice(4, 1);
	}));
	assert.equal(denied.stats.requestOutcomes.denied, 1);
	assert.equal(denied.stats.facts.execution, 0);
	assert.equal(denied.stats.facts.effect, 0);
	const split = await replay(variant(codexRead, rows => {
		const ending = rows[3].payload;
		ending.item.call_id = "read";
		const start = { type: "item_started", started_at_ms: ending.started_at_ms, turn_id: ending.turn_id, item: {
			type: "CommandExecution", id: ending.item.id, call_id: "read", command: ending.item.command
		} };
		delete ending.started_at_ms;
		rows.splice(3, 0, { type: "event_msg", payload: start });
	}));
	assert.equal(split.projection.operations.length, 1);
	assert.equal(split.stats.facts.execution, 1);
	assert.equal(split.projection.operations[0]?.attempts[0]?.executionMs, 500);
	assert.deepEqual(split.facts.filter(f => f.role === "execution").map(f => f.lifecycle), ["started", "ended"]);
});
