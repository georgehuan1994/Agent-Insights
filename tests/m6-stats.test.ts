import assert from "node:assert/strict";
import { test } from "node:test";
import type { IEntityV2, TFact } from "@agent-insights/sdk";
import { project } from "../packages/engine/projection.js";
import { workbenchStats } from "../packages/engine/workbench-stats.js";

/**
 * 模拟同一载体具有多个端点和同一指标在不同实体上出现更正
 * @param sequence 所属时点及来源序号
 * @param facts 载体独立提供的原始端点
 */
function record(sequence: number, ...facts: TFact[]): IEntityV2 {
	return { id: "row-" + sequence, type: "event", kind: "tool", sequence, start: sequence, actor: "main",
		scope: { stream: "main", segment: "sample", history: sequence === 1 ? "inherited" : "current" },
		evidence: [{ root: "default", resourceVersion: "v1", path: "sample.jsonl", line: sequence }], facts };
}

const sample = project({
	entities: [
		record(1, { id: "old", role: "observation", observer: "host", progress: "complete", evidence: [0] }),
		record(2, { id: "i", role: "invocation", mode: "submit", response: { coverage: "observable", channel: "tool" },
			action: { kind: "file.read", targets: [{ kind: "file", value: "demo.ts", basis: "argument" }] },
			at: { clock: "unix", ms: 2 }, evidence: [0] },
			{ id: "e", role: "execution", unit: "command", lifecycle: "ended", result: { outcome: "failed" },
				start: { clock: "unix", ms: 2 }, end: { clock: "unix", ms: 8 }, evidence: [0] }),
		record(8, { id: "r", role: "receipt", channel: "tool", stage: "completed", result: { outcome: "success" },
			finalForRequest: true, at: { clock: "unix", ms: 8 }, evidence: [0] },
			{ id: "f", role: "effect", change: "read", artifact: "demo", at: { clock: "unix", ms: 8 }, evidence: [0] }),
	],
	actors: [{ id: "main", name: "sample" }], artifacts: [{ id: "demo", path: "demo.ts" }], diagnostics: [], references: [], revisions: [],
	measurements: [2, 8].map(n => ({ id: "m-" + n, subject: "row-" + n, value: n, deduplicationKey: "u", sourceOrder: n,
		scope: "request", unit: "tokens", mode: "delta", metric: "tokens" })),
	relations: [{ kind: "respondsTo", confidence: "confirmed", basis: "nativeReference",
		from: { type: "fact", id: "r" }, to: { type: "fact", id: "i" } }],
});

test("M6 G17 范围与分母沿用规范身份，跨窗响应和裁剪工时分别下钻", () => {
	const options = { window: { clock: "unix", start: 2, end: 4 } };
	const result = workbenchStats(sample, options);
	assert.equal(result.part, "summary");
	if (result.part !== "summary") return;
	assert.equal(result.facts.receipt, 0);
	assert.equal(result.requestCoverage.value, 1);
	assert.equal(result.requestSuccess.value, 1);
	assert.equal(result.executionSuccess.command.value, 0);
	assert.equal(result.work[0]?.workMs, 2);
	assert.equal(result.files.changes.read, 0);
	for (const [filter, expected] of [["participant=main", 1], ["participant=other", 0], ["unassigned=1", 0]] as const) {
		const members = workbenchStats(sample, options, undefined, undefined, new URLSearchParams("part=facts&role=invocation&" + filter));
		assert.ok(members.part === "facts");
		assert.equal(members.total, expected);
		assert.equal(members.items.length, expected);
	}
	const rows = workbenchStats(sample, options, undefined, undefined,
		new URLSearchParams("part=facts&role=invocation&rate=coverage&portion=numerator"));
	assert.ok(rows.part === "facts");
	assert.deepEqual(rows.items.map(row => [row.entity, row.fact, row.durationMs]), [["row-2", "i", 6]]);
});

test("M6 同一载体内的过滤只选端点，查询历史不会复活已更正的读数", () => {
	const entities = new Set(["row-2"]);
	const query = workbenchStats(sample, {}, entities, new Set(["i"]));
	assert.ok(query.part === "summary");
	assert.equal(query.facts.execution, 0);
	assert.equal(query.facts.invocation, 1);
	assert.equal(query.requestCoverage.value, 1);
	assert.equal(query.readings.length, 0);
	const files = workbenchStats(sample, {}, entities, new Set(["i"]), new URLSearchParams("part=files"));
	assert.ok(files.part === "files");
	assert.equal(files.effects.length, 0);
	assert.deepEqual(files.targets[0]?.ref, { entity: "row-2", fact: "i", record: 0, sequence: 2 });
	const all = workbenchStats(sample, { history: ["current", "inherited"], window: { clock: "sequence", start: 1, end: 2 } });
	assert.ok(all.part === "summary");
	assert.equal(all.facts.observation, 1);
	assert.equal(all.facts.invocation, 0);
	const detail = workbenchStats(sample, {}, undefined, undefined, new URLSearchParams("part=files"));
	assert.ok(detail.part === "files");
	assert.equal(detail.effects[0]?.ref.fact, "f");
	assert.equal(detail.effects[0]?.ref.entity, "row-8");
});
