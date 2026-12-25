import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readPluginV2 } from "@agent-insights/testing";
import { project } from "../packages/engine/projection.js";
import { statistics } from "../packages/engine/statistics.js";
import source from "../plugins/claude-code/index.js";
import { claudeDelegationFiles, claudeReadFiles, claudeTimingFiles } from "./fixtures/m0/claude.js";

/**
 * 使用 M0 的合成主流与子流文件重放发现、原生解码和暂存校验
 * @param files 合成会话的相对文件名和 UTF-8 内容
 */
async function replay(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-claude-m2-"));
	try {
		for (const [path, body] of Object.entries(files)) {
			const file = join(root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, body, { flag: "wx" });
		}
		const { trace } = await readPluginV2(source, root);
		assert.ok(trace);
		return trace;
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

test("M2 Claude A2 G01/G15 逆序回执只关联本次请求，读取范围与原生证据分别保留", async () => {
	const trace = await replay(claudeReadFiles());
	const facts = trace.entities.flatMap(row => row.facts ?? []);
	const requests = facts.filter(fact => fact.role === "invocation");
	const receipts = facts.filter(fact => fact.role === "receipt");
	const effects = facts.filter(fact => fact.role === "effect");
	assert.deepEqual(facts.map(fact => fact.role), ["invocation", "invocation", "receipt", "receipt", "effect"]);
	assert.deepEqual(requests.map(fact => fact.identity?.value), ["read", "blocked"]);
	assert.deepEqual(receipts.map(fact => [fact.result?.outcome, fact.finalForRequest]), [["denied", true], ["success", true]]);
	assert.deepEqual(trace.relations.filter(edge => ["respondsTo", "produces"].includes(edge.kind)).map(edge => [edge.kind, edge.from.id, edge.to.id]), [
		["respondsTo", receipts[0]!.id, requests[1]!.id],
		["respondsTo", receipts[1]!.id, requests[0]!.id],
		["produces", requests[0]!.id, effects[0]!.id],
	]);
	assert.deepEqual(requests.map(fact => fact.action?.targets?.[0]), [
		{ kind: "file", value: "src/demo.ts", basis: "argument", range: { firstLine: 1, lineCount: 80 } },
		{ kind: "file", value: "src/blocked.ts", basis: "argument" },
	]);
	assert.deepEqual(effects[0]!.action?.targets?.[0], {
		kind: "file", value: "src/demo.ts", basis: "observed", artifact: "src/demo.ts", range: { firstLine: 1, lineCount: 12 },
	});

	// 同一条结果记录采集到回执与读取影响，请求不借用回执的时间、行号或内容
	const rows = trace.entities.filter(row => row.facts);
	assert.deepEqual(rows.map(row => row.evidence.map(ref => [ref.line, ref.block])), [[[2, 1]], [[2, 2]], [[3, 0]], [[4, 0]]]);
	assert.ok(facts.every(fact => fact.evidence[0] === 0 && fact.at === undefined));
	assert.ok(!rows[0]!.evidence[0]!.raw?.includes("line12"));
	assert.match(receipts[1]!.result!.output!, /line12/);
	assert.deepEqual(trace.entities.flatMap(row => row.message?.stage ?? []), ["input", "progress", "turnEnd"]);
	assert.deepEqual(trace.entities.flatMap(row => row.auxiliary ?? []), ["metadata", "metadata"]);

	// 反向投递关系与实体，只允许原始顺序与确认身份决定结果
	const projection = project({ ...trace, entities: trace.entities.toReversed(), relations: trace.relations.toReversed() });
	assert.deepEqual(projection.operations.map(row => [row.anchor, row.terminalReceipt, row.requestOutcome]), [
		[requests[0]!.id, receipts[1]!.id, "success"], [requests[1]!.id, receipts[0]!.id, "denied"],
	]);
	const stats = statistics(projection);
	assert.deepEqual(stats.facts, { invocation: 2, receipt: 2, proposal: 0, execution: 0, observation: 0, effect: 1 });
	assert.equal(stats.files.changes.read, 1);
	assert.equal(stats.files.effects[0]!.operation, projection.operations[0]!.id);
});

test("M2 Claude A3 G13 消息时刻相隔 16198 毫秒，回执上报 11107 毫秒，缺少独立执行", async () => {
	const trace = await replay(claudeTimingFiles());
	const facts = trace.entities.flatMap(row => row.facts ?? []);
	assert.deepEqual(facts.map(fact => fact.role), ["invocation", "receipt"]);
	const [request, reply] = facts;
	assert.ok(request?.role === "invocation" && reply?.role === "receipt");
	assert.equal(request.at?.clock, "unix");
	assert.equal(reply.at?.clock, request.at?.clock);
	assert.equal(reply.at!.ms - request.at!.ms, 16198);
	assert.equal(request.reported, undefined);
	assert.deepEqual(reply.reported, [{ source: "toolUseResult.durationMs", value: 11107, unit: "ms", ms: 11107 }]);
	assert.deepEqual(request.action?.command, { raw: "pnpm test demo-build", shell: "bash",
		analysis: { coverage: "complete", steps: [{ operator: "", start: 0, end: 20, targets: [], kind: "command.run", operation: "test" }] } });
	assert.deepEqual(request.action?.purposes, [{ source: "agent", role: "description", text: "运行演示构建测试" }]);
	assert.deepEqual(reply.result, { outcome: "success", output: "demo-build complete", exitCode: 0 });
	assert.deepEqual(trace.relations.filter(edge => ["respondsTo", "produces"].includes(edge.kind)).map(edge => [edge.kind, edge.from.id, edge.to.id]), [["respondsTo", reply.id, request.id]]);
	const projection = project(trace);
	assert.deepEqual(projection.operations.map(row => row.durationMs), [16198]);
	assert.deepEqual(statistics(projection).durations.map(row => [row.kind, row.fact, row.ms]), [
		["duration", request.id, 16198], ["reportedDuration", reply.id, 11107],
	]);
});

test("M2 Claude G20 父子代理复用工具 ID，保持独立流和委派关系", async () => {
	const trace = await replay(claudeDelegationFiles());
	const facts = trace.entities.flatMap(row => row.facts ?? []);
	const requests = facts.filter(fact => fact.role === "invocation");
	const receipts = facts.filter(fact => fact.role === "receipt");
	assert.deepEqual(requests.map(fact => fact.identity?.value), ["shared", "shared"]);
	assert.notEqual(requests[0]!.identity!.scope, requests[1]!.identity!.scope);
	assert.deepEqual(receipts.map(fact => fact.result?.outcome), ["success", "failed"]);
	assert.deepEqual(trace.relations.filter(link => link.kind === "respondsTo").map(link => link.to.id), requests.map(fact => fact.id));
	assert.deepEqual(trace.relations.find(link => link.kind === "delegates")?.to, { type: "actor", id: trace.actors[1]!.id });
	const { operations } = project(trace);
	assert.deepEqual(operations.map(op => op.requestOutcome), ["success", "failed"]);
	assert.equal(operations[1]!.parent, operations[0]!.id);
});

test("M2 Claude 来源 UUID 存在反证时，保留独立回执并阻止借用读取影响", async () => {
	const [path, records] = Object.entries(claudeReadFiles())[0]!;
	const trace = await replay({ [path]: records.replaceAll('"sourceToolAssistantUUID":"a1"', '"sourceToolAssistantUUID":"other"') });
	assert.deepEqual(trace.entities.flatMap(row => row.facts?.map(fact => fact.role) ?? []), ["invocation", "invocation", "receipt", "receipt"]);
	assert.deepEqual(trace.relations.filter(edge => edge.from.type === "fact"), []);
	assert.deepEqual(trace.references, []);
	assert.deepEqual(trace.diagnostics.map(row => row.code), ["source.ambiguousRequest", "source.ambiguousRequest"]);
});

test("M2 Claude 缺失声明时保留未决原生键，缺失时区时不能生成响应耗时", async () => {
	const [path, records] = Object.entries(claudeTimingFiles())[0]!;
	const orphan = await replay({ [path]: records.replace('"tool_use_id":"build"', '"tool_use_id":"other"') });
	assert.deepEqual(project(orphan).graph.unresolved.map(ref => ref.key.value), ["other"]);
	assert.deepEqual(orphan.relations.filter(edge => edge.from.type === "fact"), []);
	const unknown = await replay({ [path]: records.replace('17.198Z"', '17.198"') });
	assert.deepEqual(project(unknown).operations.map(row => row.durationMs), [undefined]);
});
