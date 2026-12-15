import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { history, reconstruct } from "./reconstruct.js";
import { inspect, summarize, timeline } from "./report.js";
import { readRollout, ReadFailure } from "./rollout.js";

const root = "00000000-0000-0000-0000-000000000001";
const child = "00000000-0000-0000-0000-000000000002";
const branch = "00000000-0000-0000-0000-000000000003";

/**
 * 在测试独占的临时目录内建立标准命名的文件
 * @param t 测试上下文，负责回收
 * @param data 合成字节或文本
 * @param name 逻辑和物理 ID 段
 * @param suffix 压缩后缀
 */
function fixture(t: TestContext, data: string | Buffer, name = root, suffix = ""): string {
	const folder = mkdtempSync(join(tmpdir(), "agent-insights-"));
	/** 仅清理本次测试创建的临时目录 */
	function cleanup(): void {
		rmSync(folder, { recursive: true, force: true });
	}
	t.after(cleanup);
	const file = join(folder, "rollout-2026-01-01T00-00-00-" + name + ".jsonl" + suffix);
	writeFileSync(file, data);
	return file;
}

/**
 * 合成一个含换行的物理记录
 * @param ordinal 文件内序号
 * @param type 外层标签
 * @param payload 结构字段
 */
function row(ordinal: number, type: string, payload: object): string {
	return JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", ordinal, type, payload }) + "\n";
}

/**
 * 构造匿名轮次状态
 * @param n 物理序号
 * @param type 开始或终态
 * @param turn 轮次编号
 */
function event(n: number, type: string, turn = "A"): string {
	return row(n, "event_msg", { type, turn_id: turn });
}

/**
 * 构造工具声明或返回，正文用于检查脱敏
 * @param n 物理序号
 * @param type 调用或返回类型
 * @param key 缺失时模拟无 ID 的返回
 */
function call(n: number, type: string, key?: string): string {
	return row(n, "response_item", { type, call_id: key, input: "不可导出", output: "不可导出" });
}

const header = row(0, "session_meta", { id: root, title: "汉字" });

/**
 * 明文与 zstd 的投影及物理偏移应一致
 * @param t 临时文件生命周期
 */
function containers(t: TestContext): void {
	const text = header + event(1, "task_started") + call(2, "function_call", "私有键")
		+ row(3, "未识别的私有类型", {}) + call(4, "function_call_output", "私有键") + event(5, "task_complete");
	const plain = fixture(t, text);
	const zipped = fixture(t, zstdCompressSync(Buffer.from(text)), root, ".zst");
	const file = readRollout(plain);
	assert.deepEqual(readRollout(zipped), file);
	assert.equal(file.rows[0]?.end, Buffer.byteLength(header));
	assert.equal(file.rows[3]?.kind, "unknown");
	assert.doesNotMatch(JSON.stringify(timeline(file)), /不可导出|私有|00000000-/u);
	assert.equal(summarize(inspect([plain, plain])).counts.files, 1);
	const conflict = summarize(inspect([plain, zipped]));
	assert.equal(conflict.rejected["duplicate-rollout"], 2);
	assert.equal(conflict.counts.files, 0);
}

/**
 * 对齐范围只取同类型、唯一、顺序正确且同一轮次内的调用
 * @param t 临时文件生命周期
 */
function pairings(t: TestContext): void {
	const file = readRollout(fixture(t, header + event(1, "task_started")
		+ call(2, "custom_tool_call", "A") + call(3, "function_call", "B")
		+ call(4, "function_call_output", "B") + call(5, "custom_tool_call_output", "A")
		+ call(6, "function_call_output") + call(7, "function_call", "C")
		+ call(8, "function_call_output", "C") + call(9, "function_call_output", "C")
		+ call(10, "custom_tool_call", "D") + call(11, "function_call_output", "D")
		+ call(12, "function_call", "E") + event(13, "task_complete")
		+ event(14, "task_started", "B") + call(15, "function_call_output", "E")));
	const run = reconstruct(file);
	assert.equal(run.pairs.size, 2);
	assert.equal(run.pairs.get(3)?.line, 6);
	assert.equal(run.pairs.get(4)?.line, 5);
	assert.equal(run.anonymousResults, 1);
	assert.equal(run.multipleResults.get(8)?.length, 2);
	assert.equal(run.missingResults, 1);
	assert.equal(run.turns.get("B")?.stop, undefined);
	assert.match(JSON.stringify(timeline(file)), /"candidateLines":\[9,10\]/u);
}

/**
 * 子文件携带的父级中止记录不能覆盖父级真实成功
 * @param t 临时文件生命周期
 */
function inherited(t: TestContext): void {
	const parent = fixture(t, header + event(1, "task_started") + event(2, "task_complete"));
	const sub = fixture(t, row(0, "session_meta", {
		id: child, session_id: root, parent_thread_id: root, forked_from_id: root, subagent_history_start_ordinal: 6,
	}) + row(1, "session_meta", { id: root }) + event(2, "task_started") + call(3, "function_call", "X")
	+ row(4, "compacted", {}) + event(5, "turn_aborted") + row(6, "event_msg", { type: "thread_settings_applied" })
	+ event(7, "task_started", "B") + event(8, "task_complete", "B"), child);
	const a = summarize(inspect([parent, sub]));
	const b = summarize(inspect([sub, parent]));
	assert.deepEqual(a, b);
	assert.equal(a.counts.completed, 2);
	assert.equal(a.counts.aborted, 0);
	assert.equal(a.counts.inheritedStarts, 1);
	assert.equal(a.counts.inheritedCalls, 1);
	assert.equal(a.counts.inheritedCompactions, 1);
	assert.equal(readRollout(sub).thread, child);
}

/**
 * 旧文件的边界覆盖整份本地执行时保留直接证据
 * @param t 临时文件生命周期
 */
function oldBoundary(t: TestContext): void {
	const log = row(0, "session_meta", { id: child, parent_thread_id: root, subagent_history_start_ordinal: 4 })
		+ event(1, "task_started") + row(2, "event_msg", {
			type: "item_completed", thread_id: child, turn_id: "A", item: { type: "UserMessage" },
		}) + event(3, "task_complete");
	const summary = summarize(inspect([fixture(t, log, child)]));
	assert.equal(summary.counts.boundaryConflicts, 1);
	assert.equal(summary.counts.boundaryConflictStarts, 1);
	assert.equal(summary.counts.completed, 1);
}

/**
 * 同线程回退后只共享精确的字节前缀，独立 fork 可再指向该物理分支
 * @param t 临时文件生命周期
 */
function branches(t: TestContext): void {
	const old = readRollout(fixture(t, header + event(1, "task_started") + event(2, "turn_aborted")));
	const split = row(1, "session_meta", {
		id: root, history_base: { thread_id: root, end_ordinal_exclusive: 1, end_byte_offset: Buffer.byteLength(header) },
	});
	const newer = readRollout(fixture(t, split + event(2, "task_started", "B"), root + "_" + branch));
	const fork = readRollout(fixture(t, row(2, "session_meta", {
		id: child, forked_from_id: root, history_base: {
			thread_id: branch, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(split),
		},
	}), child));
	const sources = new Map([[root, [old]], [branch, [newer]], [child, [fork]]]);
	assert.deepEqual(history(fork, sources), [
		{ file: old, length: 1 }, { file: newer, length: 1 }, { file: fork, length: 1 },
	]);
	assert.equal(old.rows.length, 3);
	assert.equal(history(newer, new Map()), undefined);
	assert.ok(newer.base);
	newer.base.offset--;
	assert.equal(history(newer, sources), undefined);
	newer.base.offset++;
	newer.base.source = branch;
	assert.equal(history(newer, sources), undefined);
}

/**
 * 冲突、损坏、截断与未知记录需不同处理
 * @param t 临时文件生命周期
 */
function malformed(t: TestContext): void {
	const partial = readRollout(fixture(t, header + event(1, "task_started") + '{"unfinished":'));
	assert.equal(partial.tail, 3);
	assert.equal(partial.rows.length, 2);
	const bad = inspect([
		fixture(t, header, child), fixture(t, header + "不可导出\n"), fixture(t, header + event(5, "task_complete")),
		fixture(t, header, root, ".zst"), fixture(t, Buffer.from([40, 181, 47, 253, 10]), root, ".zst"),
		fixture(t, ""), fixture(t, header + row(1, "event_msg", { type: "item_completed" })),
	]);
	assert.equal(bad.files.length, 0);
	for (const failure of bad.failures) {
		assert.ok(failure instanceof ReadFailure);
		assert.doesNotMatch(failure.message, /不可导出|00000000-/u);
	}
	assert.deepEqual(summarize(bad).rejected, {
		"identity-conflict": 1, json: 1, ordinal: 1, container: 1, "zstd-frame": 1, empty: 1, shape: 1,
	});
}

/**
 * 显式轮次允许晚到，压缩用量不依赖邻接
 * @param t 临时文件生命周期
 */
function timing(t: TestContext): void {
	const log = header + event(1, "task_started") + row(2, "token_usage_record", {
		thread_id: root, turn_id: "A", response_id: "R", usage: { total_tokens: 50 },
	}) + row(3, "event_msg", { type: "token_count" }) + row(4, "compacted", { compaction_response_id: "R" })
		+ event(5, "task_complete") + event(6, "task_started", "B")
		+ row(7, "event_msg", { type: "item_completed", turn_id: "A", thread_id: root,
			item: { type: "CommandExecution", exit_code: 0 } })
		+ event(8, "task_complete", "B") + event(9, "turn_aborted", "B");
	const run = reconstruct(readRollout(fixture(t, log)));
	assert.equal(run.compactionLinks.get(5), 3);
	assert.equal(run.turns.get("A")?.late, 1);
	assert.equal(run.turns.get("A")?.events.at(-1)?.exit, 0);
	assert.equal(run.turns.get("B")?.stop, undefined);
	assert.equal(run.conflictingEnds, 1);
	assert.equal(run.unlinkedEnds, 2);
}

/**
 * 压缩末块截断时即使存在可解析前缀也不输出部分统计
 * @param t 临时文件生命周期
 */
function cutFrames(t: TestContext): void {
	const part = zstdCompressSync(header);
	const rest = zstdCompressSync(event(1, "task_started") + row(2, "world_state", { value: "x".repeat(500_000) }));
	const whole = Buffer.concat([part, rest]);
	assert.equal(readRollout(fixture(t, whole, root, ".zst")).rows.length, 3);
	const result = inspect([fixture(t, whole.subarray(0, -1), root, ".zst")]);
	assert.equal(result.files.length, 0);
	assert.equal(result.failures[0]?.message, "zstd-frame");
}

/**
 * 用同一子线程中两个不同的根轮次验证跨级归属
 * @param t 临时文件生命周期
 */
function roots(t: TestContext): void {
	const log = row(0, "session_meta", { id: child, session_id: root, parent_thread_id: branch })
		+ event(1, "task_started")
		+ row(2, "token_usage_record", { turn_id: "A", thread_id: child, root_turn_id: "P" })
		+ event(3, "task_complete")
		+ event(4, "task_started", "B")
		+ row(5, "token_usage_record", { turn_id: "B", thread_id: child, root_turn_id: "Q" })
		+ row(6, "token_usage_record", { turn_id: "B", thread_id: root, root_turn_id: "P" })
		+ event(7, "task_complete", "B");
	const file = readRollout(fixture(t, log, child));
	const run = reconstruct(file);
	assert.equal(file.session, root);
	assert.equal(file.thread, child);
	assert.equal(file.parent, branch);
	assert.deepEqual(run.turns.get("A")?.roots, new Set(["P"]));
	assert.deepEqual(run.turns.get("B")?.roots, new Set(["Q"]));
	assert.equal(run.unplaced, 1);
}

/**
 * 旧 fork 未声明边界时只标共同键，不丢弃来源
 * @param t 临时文件生命周期
 */
function copiedFork(t: TestContext): void {
	const common = event(1, "task_started") + call(2, "function_call", "same")
		+ call(3, "function_call_output", "same") + event(4, "task_complete");
	const parent = fixture(t, header + common);
	const fork = fixture(t, row(0, "session_meta", { id: child, forked_from_id: root }) + common, child);
	const { counts } = summarize(inspect([parent, fork]));
	assert.equal(counts.starts, 2);
	assert.equal(counts.copiedForkStarts, 1);
	assert.equal(counts.calls, 2);
	assert.equal(counts.copiedForkCalls, 1);
}

void test("旧 fork 仅标记与源文件重合的调用和轮次", copiedFork);
void test("root_turn_id 从显式归属的响应中恢复，区分父线程和根会话", roots);
void test("readRollout 对明文和 zstd 生成一致的安全投影并隔离重复来源", containers);
void test("Zstandard 支持连续帧并拒绝截断末块", cutFrames);
void test("reconstruct 配对逆序工具，保留无 ID、多结果和跨轮歧义", pairings);
void test("subagent 继承的中止不会覆盖父线程已完成的轮次", inherited);
void test("旧 rollout 的越界继承标记与本地条目冲突时保留轮次", oldBoundary);
void test("history 按物理 ID、排他序号与字节边界验证分支", branches);
void test("JSONL 坏行、截断、身份冲突与压缩异常分别处理", malformed);
void test("turn 结束后接纳有显式归属的条目并识别冲突终态", timing);
