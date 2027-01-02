import { replyTo } from "./fixtures/claude.js";
import { caption, readSource } from "./fixtures/source.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import claude from "../plugins/claude-code/index.ts";
import ued from "../plugins/ued/index.ts";

const { writeClaude, writeUed } = await import(new URL("../examples/demo/claude.mjs", import.meta.url).href);
const { measureTaa } = await import(new URL("../examples/demo/taa.mjs", import.meta.url).href);
const { withDemoTiming } = await import(new URL("../examples/demo/claude-timing.mjs", import.meta.url).href);

test("TAA 演示通过原生插件还原并行调查、授权后的失败复现和同命令复测", async t => {
	// 两个数据根独立生成，避免复用内存对象而漏掉宿主与原生记录的差异
	const root = mkdtempSync(join(tmpdir(), "insights-demo-claude-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const native = join(root, "claude");
	const host = join(root, "ued");
	writeClaude(native);
	writeUed(host);
	const { sessions } = await readSource(claude, native);
	assert.equal(sessions.length, 4);
	const entry = sessions.find(item => caption(claude, item.label).includes("TAA 拖影"))?.entries[0];
	assert.ok(entry);
	const { trace } = await readSource(claude, native, entry.id);
	const { trace: observed } = await readSource(ued, host, "claude~" + entry.id);
	assert.deepEqual(trace.diagnostics, []);
	assert.deepEqual(observed.diagnostics, []);

	// 首屏的读取上限与文件总行数来自不同记录，目录记忆应出现在读取之后
	const main = trace.entities.filter(item => item.actor === entry.id);
	const tools = main.filter(item => item.kind === "tool");
	const read = tools.find(item => caption(claude, item.label) === "Read" && item.attributes?.path === "/workspace/Renderer/src/TAAHistory.hlsli")!;
	assert.equal(read.attributes?.path, "/workspace/Renderer/src/TAAHistory.hlsli");
	assert.deepEqual([read.attributes?.offset, read.attributes?.limit, replyTo(trace, read).attributes?.readLineCount], [1, 80, 12]);
	assert.ok(main.some(item => item.attributes?.sourceType === "nested_memory" && item.start! > replyTo(trace, read).start!));

	// 主线的单帧读取后发先回，子代理也在相邻帧探针结束前开始搜索
	const dispatch = tools.find(item => caption(claude, item.label) === "Agent")!;
	const probe = tools.find(item => String(item.attributes?.command).includes("CaptureProbe"))!;
	const frame = tools.find(item => item.attributes?.path === "/workspace/Renderer/captures/Dock/1842.json")!;
	assert.ok(dispatch.start! < probe.start! && probe.start! < frame.start!);
	assert.ok(replyTo(trace, frame).start! < replyTo(trace, probe).start! && replyTo(trace, probe).start! < replyTo(trace, dispatch).start!);
	const child = trace.entities.find(item => item.kind === "agent")!;
	assert.ok(trace.relations.some(link => link.from.id === dispatch.id && link.to.id === child.id && link.kind === "contains"));
	const checks = trace.entities.filter(item => item.actor === child.id && item.kind === "tool");
	assert.equal(checks.length, JSON.parse(replyTo(trace, dispatch).evidence[0]!.raw!).receipt.totalToolUseCount);
	assert.ok(checks.some(item => item.start! > probe.start! && replyTo(trace, item).start! < replyTo(trace, probe).start!));
	assert.ok(checks.every(item => item.start! > dispatch.start! && replyTo(trace, item).start! < replyTo(trace, dispatch).start!));

	// 早期三轮对照相机、分辨率和帧图，后两轮先诊断、再按授权修改
	const questions = main.filter(item => item.kind === "message.user");
	assert.equal(questions.length, 5);
	assert.match(questions[0]!.text!, /先看码头回放的帧时间/);
	assert.match(questions.at(-2)!.text!, /先查原因，别改代码/);
	assert.equal(tools.filter(tool => tool.start! < questions.at(-2)!.start!).length, 6);
	const runs = tools.filter(item => String(item.attributes?.command).includes("ctest"));
	assert.deepEqual(runs.map(item => replyTo(trace, item)).map(item => [item.status, item.attributes?.exitCode]), [["failed", 8], ["success", 0]]);
	const [failed, passed] = runs;
	assert.equal(failed!.attributes?.command, passed!.attributes?.command);
	assert.notEqual(failed!.attributes?.callId, passed!.attributes?.callId);
	assert.equal(trace.revisions.length, 1);
	const change = trace.revisions[0]!;
	const edit = tools.find(item => item.id === change.entity)!;
	const permission = questions.at(-1)!;
	assert.ok(permission.start! < failed!.start! && replyTo(trace, failed!).start! < edit.start! && replyTo(trace, edit).start! < passed!.start!);
	assert.equal(change.before, replyTo(trace, read).attributes?.output);
	assert.match(change.patch!, /- +return prevUV \* ViewSize .*\n\+ +return prevUV \* PrevViewSize /);

	// 正式解码器只看到完成时的检查点。摘要和原文不得提前包含修改及复测
	const mark = main.find(row => row.kind === "compaction")!;
	assert.equal(mark.attributes?.compactionStage, "checkpoint");
	assert.equal(mark.end, undefined);
	assert.ok(mark.start! > replyTo(trace, failed!).start! && mark.start! < edit.start!);
	assert.match(mark.text!, /原版测试.*都失败，固定尺寸通过.*尚未修改代码/);
	assert.doesNotMatch(mark.text!, /复测通过|已经改成/);
	const diagnosis = main.find(row => row.text?.includes("下一帧两次渲染尺寸相同"))!;
	assert.deepEqual(trace.relations.filter(link => link.from.id === mark.id && link.kind === "plugin.claude.record.retains").map(link => link.to.id),
		[diagnosis.id, permission.id]);

	// UED 记录窗口本地时刻，合成时钟与原生 UTC 同步，子代理的工具仅在独立日志出现
	assert.deepEqual(observed.entities.filter(item => item.kind === "turn" && item.text).map(item => item.text),
		questions.map(item => item.text));
	const observations = observed.entities.filter(item => item.kind === "tool");
	assert.equal(observations.length, tools.length);
	for (const call of tools) {
		const result = replyTo(trace, call);
		const observation = observations.find(item => item.attributes?.toolCallId === call.attributes?.callId)!;
		assert.equal(call.duration, undefined);
		assert.ok(result.start! >= call.start!);
		assert.equal(result.attributes?.error, result.status === "failed");
		assert.equal(observation.start, call.start! % 86_400_000);
		assert.equal(observation.attributes?.status, result.status === "failed" ? "failed" : "completed");
		assert.equal(observation.attributes?.output, result.attributes?.output);
	}
});

test("只有演示入口能用同一主流的计时旁证扩展检查点，冲突或缺失时仍然显示原记录", async t => {
	const dir = mkdtempSync(join(tmpdir(), "insights-demo-clock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeClaude(dir);
	const demo = withDemoTiming(claude);
	const { sessions } = await readPlugin(claude, dir);
	const entry = sessions.find(row => "raw" in row.label && row.label.raw.includes("TAA 拖影"))!.entries[0]!;
	const options = { entryId: entry.id };
	const path = join(dir, entry.resource! + ".timing.json");
	const timing = JSON.parse(readFileSync(path, "utf8"));
	const native = (await readPlugin(claude, dir, options)).trace!;
	const original = native.entities.find(row => row.kind === "compaction")!;
	assert.equal(original.attributes?.compactionStage, "checkpoint");
	assert.equal(original.start, timing.end);

	// 同一实体只补充时间和证据，计量、身份及两条保留关系均不重复
	const extended = (await readPlugin(demo, dir, options)).trace!;
	const marks = extended.entities.filter(row => row.kind === "compaction");
	assert.equal(marks.length, 1);
	const mark = marks[0]!;
	assert.deepEqual([mark.id, mark.sequence, mark.text, mark.attributes?.retainedMessages],
		[original.id, original.sequence, original.text, original.attributes?.retainedMessages]);
	assert.equal(mark.evidence.length, original.evidence.length + 1);
	assert.equal(mark.evidence.at(-1)?.path, entry.resource! + ".timing.json");
	assert.deepEqual([mark.type, mark.attributes?.compactionStage, mark.start, mark.end], ["span", "interval", timing.start, timing.end]);
	assert.deepEqual(extended.measurements.map(row => [row.id, row.subject, row.at, row.value]),
		native.measurements.map(row => [row.id, row.subject, row.at, row.value]));
	assert.deepEqual(extended.measurements.filter(row => row.metric === "context.tokens").map(row => [row.subject, row.at?.ms]),
		[[mark.id, timing.end]]);

	// 不得按耗时或摘要时刻补齐错误的身份、倒置时间和不匹配的完成时间
	for (const patch of [{ sessionId: "other" }, { stream: "child" }, { boundaryUuid: "other" }, { start: timing.end + 1 },
		{ end: timing.end + 1 }, { start: timing.start + 1 }, undefined]) {
		if (patch) writeFileSync(path, JSON.stringify({ ...timing, ...patch }));
		else rmSync(path);
		const trace = (await readPlugin(demo, dir, options)).trace!;
		const point = trace.entities.find(row => row.id === original.id)!;
		assert.deepEqual([point.start, point.end, point.attributes?.compactionStage], [original.start, undefined, "checkpoint"]);
	}
});

test("只改变工具结果体量，影响在回执抵达后出现，压缩及子代理边界隔开独立内容", async t => {
	const dir = mkdtempSync(join(tmpdir(), "insights-demo-budget-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeClaude(dir);
	const { sessions } = await readSource(claude, dir);
	const entry = sessions.find(row => caption(claude, row.label).includes("TAA 拖影"))!.entries[0]!;
	const file = join(dir, entry.resource!);
	const main = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
	const call = main.find(row => row.toolUseResult?.agentId);
	const child = readFileSync(join(file.slice(0, -6), "subagents", "agent-" + call.toolUseResult.agentId + ".jsonl"), "utf8")
		.trim().split("\n").map(line => JSON.parse(line));

	// 在原始失败输出多加 300 字节，发起测试的输入和压缩后重建的窗口都应不变
	const before = main.find(row => row.compactMetadata).compactMetadata;
	const larger = structuredClone(main);
	const failed = larger.findIndex(row => row.toolUseResult?.exitCode === 8);
	larger[failed].message.content[0].content += "abc".repeat(100);
	measureTaa(larger);
	const after = larger.find(row => row.compactMetadata).compactMetadata;
	assert.equal(after.preTokens, before.preTokens + 100);
	assert.equal(after.postTokens, before.postTokens);
	assert.deepEqual(larger.map(row => row.message?.usage), main.map(row => row.message?.usage));

	// 子代理内部读取增加只影响其后续请求；交付给主助手的结论不变时不传递增量
	const last = child.at(-1).message;
	const previous = last.usage.input_tokens;
	child.findLast(row => row.toolUseResult).message.content[0].content += "xyz".repeat(50);
	measureTaa(child);
	assert.equal(last.usage.input_tokens, previous + 50);
	assert.equal(last.content[0].text, call.message.content[0].content);
	const inputs = main.map(row => row.message?.usage);
	measureTaa(main);
	assert.deepEqual(main.map(row => row.message?.usage), inputs);
});
