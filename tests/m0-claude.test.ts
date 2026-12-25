import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTrace, merge } from "@agent-insights/testing";
import { compactLines } from "../apps/workbench/chat-lines.ts";
import { conversation } from "../apps/workbench/conversation.ts";
import { elapsed } from "../apps/workbench/display.tsx";
import { axisFor, tracks } from "../apps/workbench/timeline-data.ts";
import { decoder as claude } from "../plugins/claude-code/index.ts";
import { claudeDelegationFiles, claudeReadFiles, claudeTimingFiles } from "./fixtures/m0/claude.ts";
import { publishFixture, replayFixture } from "./m0-replay.ts";

test("M0 Claude A2 G01/G15 并行读取逆序返回，拒绝不产生读取，跨页仍可定位两端", async t => {
	const files = claudeReadFiles();
	const { trace, rows, page, store } = await replayFixture(t, claude, files);

	// 第一条请求的回执排在最后，第二条请求虽然带目标但在运行前被拒绝
	const calls = trace.entities.filter(row => row.kind === "tool");
	assert.deepEqual(calls.map(call => [call.attributes?.callId, call.outcome,
		call.evidence[0]?.line, call.evidence[0]?.block, call.evidence[1]?.line]), [
		["read", "success", 2, 1, 4], ["blocked", "denied", 2, 2, 3]
	]);
	const [read, blocked] = calls;
	assert.ok(read && blocked);
	assert.deepEqual(trace.relations.filter(link => link.kind === "reads").map(link => [link.from, link.to, link.confidence]),
		[[read.id, "src/demo.ts", "confirmed"]]);
	assert.deepEqual(store.summary().artifacts.map(file => file.path), ["src/demo.ts"]);
	assert.deepEqual(rows.filter(row => row.kind === "tool").map(row => row.activity?.path), ["src/demo.ts", "src/blocked.ts"]);

	// V3 保留当前正确配对，I=2、R=2、F=1，原始请求上限与实际响应范围分别查证
	const receipts = rows.filter(row => row.kind === "tool.result");
	assert.deepEqual(receipts.map(row => row.companions?.[0]), [blocked.id, read.id]);
	const result = receipts[1]!;
	assert.deepEqual(store.request(result.id)?.input, { file_path: "src/demo.ts", offset: 1, limit: 80 });
	assert.equal(result.attributes?.readLineCount, 12);
	assert.deepEqual(result.previewMessages?.find(message => message.primary)?.args, { start: 1, end: 12 });
	const ref = store.entity(result.id)!.evidence[0]!;
	const raw = JSON.parse(files[ref.path]!.split("\n")[ref.line! - 1]!);
	assert.equal(raw.message.content[ref.block!].tool_use_id, "read");
	assert.equal(raw.toolUseResult.file.content.split("\n").length, 12);

	// 按单行分页时，请求与回执分别命中各自字段，避免只筛选后重新配对
	const query = "input:demo.ts output:line12";
	const first = await page(query, 0, 1);
	const second = await page(query, 1, 1);
	assert.deepEqual([first.total, second.total], [2, 2]);
	const joined = [...first.items, ...second.items];
	assert.deepEqual(joined, (await page(query)).items);
	assert.deepEqual(joined.map(row => [row.id, row.companions?.[0], row.match?.target]),
		[[read.id, result.id, result.id], [result.id, read.id, result.id]]);
	assert.equal((await page("input:blocked.ts output:line12")).total, 0);

	// 关系先到，再逆序送达各批实体，不能按批次到达顺序替换原始顺序
	const reversed = emptyTrace();
	merge(reversed, { ...trace, entities: [] });
	for (const entity of trace.entities.toReversed()) merge(reversed, { entities: [entity] });
	const replayed = await publishFixture(t, reversed);
	assert.deepEqual((await replayed.page(query)).items, joined);
});

test("M0 Claude A2 解码器保留进度与轮次结束，辅助组可按命中揭示", async t => {
	const { rows, trace } = await replayFixture(t, claude, claudeReadFiles());

	// V3 阶段由协议停因提供，旧列表仍可读取 commentary，不能从 end_turn 推定显式 final
	assert.deepEqual(rows.filter(row => row.kind === "model").map(row => row.attributes?.stopReason), ["tool_use", "end_turn"]);
	assert.deepEqual(rows.filter(row => row.kind === "message.assistant").map(row => row.attributes?.phase), ["commentary", undefined]);
	assert.deepEqual(trace.entities.filter(row => row.kind === "message.assistant").map(row => row.message?.stage), ["progress", "turnEnd"]);

	// API 1 基线夹具显式补上已验证的辅助标记，工作台不再解释产品字段
	for (const row of rows) if (["last-prompt", "atis-latch"].includes(String(row.attributes?.sourceType))) row.auxiliaryKind = "metadata";
	const { items, results } = compactLines(rows, new Set(), new Set());
	assert.equal(results.size, 2);
	const group = items.find(item => "auxiliary" in item);
	assert.ok(group && "auxiliary" in group);
	assert.equal(group.open, false);
	assert.deepEqual(group.auxiliary.map(row => row.attributes?.sourceType), ["last-prompt", "atis-latch"]);
	const hit = group.auxiliary[1]!;
	const opened = compactLines(rows, new Set(), new Set(), new Set([hit.id]));
	assert.ok(opened.items.includes(hit));
});

test("M0 Claude A3 G13 工作台跨度 16198 ms，基线筛选取上报 11107 ms", async t => {
	const { trace, rows, page, store } = await replayFixture(t, claude, claudeTimingFiles());
	const tool = trace.entities.find(row => row.kind === "tool")!;
	assert.deepEqual(tool.evidence.map(ref => ref.line), [2, 3]);
	assert.equal(tool.attributes?.reportedDuration, 11107);
	assert.equal(tool.attributes?.wallDuration, 16198);

	// 展示与时间轴均使用真实回执端点，不能用较短的来源计时替换
	const info = store.summary();
	const byId = new Map(rows.map(row => [row.id, row]));
	const parent = new Map(info.relations.filter(link => link.kind === "contains").map(link => [link.to, link.from]));
	const data = { rows, byId, parent, info, chat: conversation(rows, byId, parent) };
	const bar = tracks(data, axisFor(data), claude.contributes).flatMap(track => track.entries).find(entry => entry.id === tool.id)!;
	assert.equal(bar.end - bar.start, 16198);
	assert.equal(bar.result?.id, rows.find(row => row.kind === "tool.result")!.id);
	assert.equal(bar.result?.start, bar.end);
	assert.equal(elapsed(byId.get(tool.id)!), 16198);

	// 仅记录当前差异，V3 的 duration:>13s 应命中这次请求，reportedDuration:>13s 应排除
	assert.deepEqual((await page("duration:11107ms")).items.map(row => row.id), [tool.id]);
	assert.equal((await page("duration:>13s")).items.some(row => row.id === tool.id), false);
});

test("M0 Claude A2 G20 子代理复用原始调用 ID，外层成功和内层失败可独立追溯", async t => {
	const { trace, rows, page } = await replayFixture(t, claude, claudeDelegationFiles());
	const calls = rows.filter(row => row.kind === "tool");
	assert.deepEqual(calls.map(row => [row.attributes?.callId, row.title, row.outcome]),
		[["shared", "Agent", "success"], ["shared", "Bash", "failed"]]);
	const [outer, inner] = calls;
	assert.ok(outer && inner);
	assert.notEqual(outer.actor, inner.actor);
	assert.ok(trace.relations.some(link => link.from === outer.id && link.to === inner.actor &&
		link.kind === "contains" && link.confidence === "confirmed"));

	// V3 仍须在各自流内联合检索，外层请求不借用子代理输出
	assert.equal((await page("input:Explore output:child-failed")).total, 0);
	assert.deepEqual((await page("input:demo-child output:child-failed")).items.map(row => row.id), [inner.id, inner.companions?.[0]]);
});
