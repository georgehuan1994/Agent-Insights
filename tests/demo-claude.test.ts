import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDecoder } from "@agent-insights/testing";
import { decoder as claude } from "../plugins/claude-code/index.ts";
import { decoder as ued } from "../plugins/ued/index.ts";

const { writeClaude, writeUed } = await import(new URL("../examples/demo/claude.mjs", import.meta.url).href);

test("TAA 演示通过原生插件还原并行调查、授权后的失败复现和同命令复测", async t => {
	// 两个数据根独立生成，避免复用内存对象而漏掉宿主与原生记录的差异
	const root = mkdtempSync(join(tmpdir(), "insights-demo-claude-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const native = join(root, "claude");
	const host = join(root, "ued");
	writeClaude(native);
	writeUed(host);
	const { sessions } = await readDecoder(claude, native);
	assert.equal(sessions.length, 4);
	const entry = sessions.find(item => item.title.includes("TAA 拖影"))?.entries[0];
	assert.ok(entry);
	const { trace } = await readDecoder(claude, native, entry.id);
	const { trace: observed } = await readDecoder(ued, host, "claude~" + entry.id);
	assert.deepEqual(trace.diagnostics, []);
	assert.deepEqual(observed.diagnostics, []);

	// 首屏的读取上限与文件总行数来自不同记录，目录记忆应出现在读取之后
	const main = trace.entities.filter(item => item.actor === entry.id);
	const tools = main.filter(item => item.kind === "tool");
	const read = tools.find(item => item.title === "Read")!;
	assert.equal(read.attributes?.path, "/workspace/Renderer/src/TAAHistory.hlsli");
	assert.deepEqual([read.attributes?.offset, read.attributes?.limit, read.attributes?.readLineCount], [1, 80, 12]);
	assert.ok(main.some(item => item.attributes?.sourceType === "nested_memory" && item.start! > read.end!));

	// 主线的单帧读取后发先回，子代理也在相邻帧探针结束前开始搜索
	const dispatch = tools.find(item => item.title === "Agent")!;
	const probe = tools.find(item => String(item.attributes?.command).includes("CaptureProbe"))!;
	const frame = tools.find(item => item.attributes?.path === "/workspace/Renderer/captures/Dock/1842.json")!;
	assert.ok(dispatch.start! < probe.start! && probe.start! < frame.start!);
	assert.ok(frame.end! < probe.end! && probe.end! < dispatch.end!);
	const child = trace.entities.find(item => item.kind === "agent")!;
	assert.ok(trace.relations.some(link => link.from === dispatch.id && link.to === child.id && link.kind === "contains"));
	const checks = trace.entities.filter(item => item.actor === child.id && item.kind === "tool");
	assert.equal(checks.length, dispatch.attributes?.totalToolUseCount);
	assert.ok(checks.some(item => item.start! > probe.start! && item.end! < probe.end!));
	assert.ok(checks.every(item => item.start! > dispatch.start! && item.end! < dispatch.end!));

	// 首轮只调查，授权后先复现，再修改唯一的采样公式并复测
	const questions = main.filter(item => item.kind === "message.user");
	assert.equal(questions.length, 2);
	const runs = tools.filter(item => String(item.attributes?.command).includes("ctest"));
	assert.deepEqual(runs.map(item => [item.outcome, item.attributes?.exitCode]), [["failed", 8], ["success", 0]]);
	const [failed, passed] = runs;
	assert.equal(failed!.attributes?.command, passed!.attributes?.command);
	assert.notEqual(failed!.attributes?.callId, passed!.attributes?.callId);
	assert.equal(trace.revisions.length, 1);
	const change = trace.revisions[0]!;
	const edit = tools.find(item => item.id === change.entity)!;
	assert.ok(questions[1]!.start! < failed!.start! && failed!.end! < edit.start! && edit.end! < passed!.start!);
	assert.equal(change.before, read.attributes?.output);
	assert.match(change.patch!, /- +return prevUV \* ViewSize .*\n\+ +return prevUV \* PrevViewSize /);

	// UED 记录窗口本地时刻，合成时钟与原生 UTC 同步，子代理的工具仅在独立日志出现
	const observations = observed.entities.filter(item => item.kind === "tool");
	assert.equal(observations.length, tools.length);
	for (const call of tools) {
		const result = main.find(item => item.attributes?.callEntity === call.id)!;
		const observation = observations.find(item => item.attributes?.toolCallId === call.attributes?.callId)!;
		assert.equal(call.duration, result.start! - call.start!);
		assert.equal(result.attributes?.error, call.outcome === "failed");
		assert.equal(observation.start, call.start! % 86_400_000);
		assert.equal(observation.attributes?.status, call.outcome === "failed" ? "failed" : "completed");
		assert.equal(observation.attributes?.output, result.attributes?.output);
	}
});
