import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { history, localStart, reconstruct } from "./reconstruct.js";
import { readSnapshot, ReadFailure } from "./rollout.js";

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
	const file = readSnapshot(plain).file;
	assert.deepEqual(readSnapshot(zipped).file, file);
	assert.equal(file.rows[0]?.end, Buffer.byteLength(header));
	assert.equal(file.rows[3]?.kind, "unknown");
	assert.doesNotMatch(JSON.stringify(file), /不可导出|未识别的私有类型/u);
	assert.equal(reconstruct(file).outputs.get(3)?.[0]?.line, 5);
}

/**
 * 对齐范围只取同类型、唯一、顺序正确且同一轮次内的调用
 * @param t 临时文件生命周期
 */
function pairings(t: TestContext): void {
	const file = readSnapshot(fixture(t, header + event(1, "task_started")
		+ call(2, "custom_tool_call", "A") + call(3, "function_call", "B")
		+ call(4, "function_call_output", "B") + call(5, "custom_tool_call_output", "A")
		+ call(6, "function_call_output") + call(7, "function_call", "C")
		+ call(8, "function_call_output", "C") + call(9, "function_call_output", "C")
		+ call(10, "custom_tool_call", "D") + call(11, "function_call_output", "D")
		+ call(12, "function_call", "E") + event(13, "task_complete")
		+ event(14, "task_started", "B") + call(15, "function_call_output", "E"))).file;
	const run = reconstruct(file);
	assert.equal(run.outputs.size, 3);
	assert.deepEqual(run.outputs.get(3), [file.rows[5]]);
	assert.deepEqual(run.outputs.get(4), [file.rows[4]]);
	assert.deepEqual(run.outputs.get(8), [file.rows[8], file.rows[9]]);
	assert.equal(run.turns.get("A")?.events[4]?.line, 7);
	assert.equal(run.turns.get("B")?.events[0]?.line, 16);
	assert.equal(run.turns.get("B")?.stop, undefined);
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
	const file = readSnapshot(sub).file;
	const run = reconstruct(file);
	assert.equal(file.thread, child);
	assert.equal(localStart(file), 6);
	assert.equal(run.turns.has("A"), false);
	assert.equal(run.turns.get("B")?.stop?.kind, "task_complete");
	assert.deepEqual(run.turns.get("B")?.events, []);
	assert.equal(reconstruct(readSnapshot(parent).file).turns.get("A")?.stop?.kind, "task_complete");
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
	const file = readSnapshot(fixture(t, log, child)).file;
	assert.equal(file.boundaryConflict, true);
	assert.equal(localStart(file), 0);
	assert.equal(reconstruct(file).turns.get("A")?.stop?.kind, "task_complete");
}

/**
 * 同线程回退后只共享精确的字节前缀，独立 fork 可再指向该物理分支
 * @param t 临时文件生命周期
 */
function branches(t: TestContext): void {
	const old = readSnapshot(fixture(t, header + event(1, "task_started") + event(2, "turn_aborted"))).file;
	const split = row(1, "session_meta", {
		id: root, history_base: { thread_id: root, end_ordinal_exclusive: 1, end_byte_offset: Buffer.byteLength(header) },
	});
	const newer = readSnapshot(fixture(t, split + event(2, "task_started", "B"), root + "_" + branch)).file;
	const fork = readSnapshot(fixture(t, row(2, "session_meta", {
		id: child, forked_from_id: root, history_base: {
			thread_id: branch, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(split),
		},
	}), child)).file;
	const sources = new Map([[root, [old]], [branch, [newer]], [child, [fork]]]);
	assert.deepEqual(history(fork, sources), [
		{ file: old, length: 1 }, { file: newer, length: 1 }, { file: fork, length: 1 },
	]);
	assert.equal(old.rows.length, 3);
	assert.equal(history(newer, new Map()), undefined);
	assert.equal(history(newer, new Map([[root, [old, old]]])), undefined);
	assert.ok(newer.base);
	newer.base.offset--;
	assert.equal(history(newer, sources), undefined);
	newer.base.offset++;
	newer.base.source = branch;
	assert.equal(history(newer, sources), undefined);
}

/**
 * 校验解析失败只暴露固定原因和行号
 * @param path 合成文件路径
 * @param reason 预期异常分类
 * @param line 预期物理行号，容器错误为 0
 */
function expectFailure(path: string, reason: string, line = 0): void {
	/** 读取预期被拒绝的文件 */
	function read(): void {
		readSnapshot(path);
	}
	assert.throws(read, new ReadFailure(reason, line));
}

/**
 * 冲突、损坏、截断与未知记录需不同处理
 * @param t 临时文件生命周期
 */
function malformed(t: TestContext): void {
	const partial = readSnapshot(fixture(t, header + event(1, "task_started") + '{"unfinished":')).file;
	assert.equal(partial.rows.at(-1)?.kind, "task_started");
	assert.equal(partial.rows.length, 2);
	expectFailure(fixture(t, header, child), "identity-conflict", 1);
	expectFailure(fixture(t, header + "不可导出\n"), "json", 2);
	expectFailure(fixture(t, header + event(5, "task_complete")), "ordinal", 2);
	expectFailure(fixture(t, header, root, ".zst"), "container");
	expectFailure(fixture(t, Buffer.from([40, 181, 47, 253, 10]), root, ".zst"), "zstd-frame");
	expectFailure(fixture(t, ""), "empty");
	expectFailure(fixture(t, header + row(1, "event_msg", { type: "item_completed" })), "shape", 2);
	expectFailure(fixture(t, header + row(1, "token_usage_record", { usage: [] })), "shape", 2);
}

/**
 * 显式归属允许条目晚到，终态冲突不能推断轮次已完成
 * @param t 临时文件生命周期
 */
function timing(t: TestContext): void {
	const log = header + event(1, "task_started") + event(2, "task_complete") + event(3, "task_started", "B")
		+ row(4, "event_msg", { type: "item_completed", turn_id: "A", thread_id: root,
			item: { type: "CommandExecution", exit_code: 0 } })
		+ event(5, "task_complete", "B") + event(6, "turn_aborted", "B");
	const { turns } = reconstruct(readSnapshot(fixture(t, log)).file);
	assert.equal(turns.get("A")?.stop?.line, 3);
	assert.equal(turns.get("A")?.events.at(-1)?.line, 5);
	assert.equal(turns.get("A")?.events.at(-1)?.exit, 0);
	assert.deepEqual(turns.get("B")?.events, []);
	assert.equal(turns.get("B")?.stop, undefined);
}

/**
 * 压缩末块截断时即使存在可解析前缀也拒绝整个文件
 * @param t 临时文件生命周期
 */
function cutFrames(t: TestContext): void {
	const part = zstdCompressSync(header);
	const rest = zstdCompressSync(event(1, "task_started") + row(2, "world_state", { value: "x".repeat(500_000) }));
	const whole = Buffer.concat([part, rest]);
	assert.equal(readSnapshot(fixture(t, whole, root, ".zst")).file.rows.length, 3);
	expectFailure(fixture(t, whole.subarray(0, -1), root, ".zst"), "zstd-frame");
}

/**
 * 在继承边界处区分根会话、直接父线程和当前线程
 * @param t 临时文件生命周期
 */
function boundaries(t: TestContext): void {
	const meta = row(0, "session_meta", {
		id: child, session_id: root, parent_thread_id: branch, subagent_history_start_ordinal: 2,
	});
	const start = event(2, "task_started");
	const inherited = meta + row(1, "token_usage_record", { thread_id: branch }) + start;
	const file = readSnapshot(fixture(t, inherited, child)).file;
	assert.equal(file.session, root);
	assert.equal(file.thread, child);
	assert.equal(file.parent, branch);
	assert.equal(localStart(file), 2);
	const conflict = meta + row(1, "token_usage_record", { thread_id: child }) + start;
	expectFailure(fixture(t, conflict, child), "boundary-conflict", 1);
}

/**
 * 旧 fork 未声明物理边界时独立保留本地记录
 * @param t 临时文件生命周期
 */
function copiedFork(t: TestContext): void {
	const common = event(1, "task_started") + call(2, "function_call", "same")
		+ call(3, "function_call_output", "same") + event(4, "task_complete");
	const parent = readSnapshot(fixture(t, header + common)).file;
	const fork = readSnapshot(fixture(t, row(0, "session_meta", { id: child, forked_from_id: root }) + common, child)).file;
	assert.equal(fork.fork, parent.thread);
	assert.equal(fork.base, undefined);
	assert.deepEqual(history(fork, new Map([[parent.id, [parent]]])), [{ file: fork, length: fork.rows.length }]);
	assert.equal(reconstruct(fork).outputs.get(3)?.[0]?.line, 4);
}

void test("旧 fork 缺少 history_base 时保留本地记录，不拼接父文件", copiedFork);
void test("token_usage_record 的线程身份仍参与子代理继承边界校验", boundaries);
void test("readSnapshot 对明文和 zstd 生成一致的结构投影与字节偏移", containers);
void test("Zstandard 支持连续帧并拒绝截断末块", cutFrames);
void test("reconstruct 配对逆序工具，保留无 ID、多结果和跨轮歧义", pairings);
void test("subagent 继承的中止不会覆盖父线程已完成的轮次", inherited);
void test("旧 rollout 的越界继承标记与本地条目冲突时保留轮次", oldBoundary);
void test("history 按物理 ID、排他序号与字节边界验证分支", branches);
void test("JSONL 坏行、截断、身份冲突与压缩异常分别处理", malformed);
void test("turn 结束后接纳有显式归属的条目并识别冲突终态", timing);
