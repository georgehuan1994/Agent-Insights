import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { ReadFailure } from "../shared/node/errors.js";
import { history, localStart, reconstruct } from "./reconstruct.js";
import { readSnapshot } from "./rollout.js";

const root = "00000000-0000-0000-0000-000000000001";
const child = "00000000-0000-0000-0000-000000000002";
const branch = "00000000-0000-0000-0000-000000000003";

/**
 * 将测试数据写入临时目录中符合 Codex 命名规则的文件
 * @param t 测试上下文
 * @param data 合成字节或文本
 * @param name 文件名中的逻辑线程 ID，可在其后追加下划线和物理文件 ID
 * @param suffix 追加到 `.jsonl` 之后的压缩后缀，如 `.zst`，留空时使用明文文件名
 * @returns 临时会话文件的路径
 */
function fixture(t: TestContext, data: string | Buffer, name = root, suffix = ""): string {
	const folder = mkdtempSync(join(tmpdir(), "agent-insights-"));

	/** 清理本次测试创建的临时目录 */
	function cleanup(): void {
		rmSync(folder, { recursive: true, force: true });
	}

	t.after(cleanup);
	const file = join(folder, "rollout-2026-01-01T00-00-00-" + name + ".jsonl" + suffix);
	writeFileSync(file, data);
	return file;
}

/**
 * 生成一条以换行符结尾的 JSONL 记录
 * @param ordinal 记录序号，分支可从非零值开始
 * @param type 外层记录类型，如 `event_msg`
 * @param payload 与记录类型对应的载荷
 */
function row(ordinal: number, type: string, payload: object): string {
	return JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", ordinal, type, payload }) + "\n";
}

/**
 * 构造指定轮次的开始、完成或中止事件
 * @param n 物理序号
 * @param type 轮次开始或结束的事件类型，如 `task_started`、`turn_aborted`
 * @param turn 轮次 ID
 */
function event(n: number, type: string, turn = "A"): string {
	return row(n, "event_msg", { type, turn_id: turn });
}

/**
 * 构造带有私密文本标记的工具调用或返回记录
 * @param n 物理序号
 * @param type 调用或返回类型，如 `function_call`、`function_call_output`
 * @param key 调用 ID，如 `call_demo01`，省略时模拟缺少标识的记录
 */
function call(n: number, type: string, key?: string): string {
	return row(n, "response_item", { type, call_id: key, input: "不可导出", output: "不可导出" });
}

const header = row(0, "session_meta", { id: root, title: "汉字" });

/**
 * 验证明文和 Zstandard 压缩文件生成相同的事件元数据及字节偏移
 * @param t 测试上下文
 */
function containers(t: TestContext): void {
	// 在调用与返回之间插入未知类型，检查行号连续且未知内容不会进入元数据
	const text = header + event(1, "task_started") + call(2, "function_call", "私有键")
		+ row(3, "未识别的私有类型", {}) + call(4, "function_call_output", "私有键") + event(5, "task_complete");
	const plain = fixture(t, text);
	const zipped = fixture(t, zstdCompressSync(Buffer.from(text)), root, ".zst");

	// 两种文件均按解压后的 UTF-8 字节数计算行末偏移
	const file = readSnapshot(plain).file;
	assert.deepEqual(readSnapshot(zipped).file, file);
	assert.equal(file.rows[0]?.end, Buffer.byteLength(header));
	assert.equal(file.rows[3]?.kind, "unknown");
	assert.doesNotMatch(JSON.stringify(file), /不可导出|未识别的私有类型/u);
	assert.equal(reconstruct(file).outputs.get(3)?.[0]?.line, 5);
}

/**
 * 验证工具调用与返回的协议、顺序和轮次匹配规则
 * @param t 测试上下文
 */
function pairings(t: TestContext): void {
	// 让 A 和 B 的返回顺序颠倒，为 C 设置多个结果，为 D 和 E 分别制造协议和轮次冲突
	const file = readSnapshot(fixture(t, header + event(1, "task_started")
		+ call(2, "custom_tool_call", "A") + call(3, "function_call", "B")
		+ call(4, "function_call_output", "B") + call(5, "custom_tool_call_output", "A")
		+ call(6, "function_call_output") + call(7, "function_call", "C")
		+ call(8, "function_call_output", "C") + call(9, "function_call_output", "C")
		+ call(10, "custom_tool_call", "D") + call(11, "function_call_output", "D")
		+ call(12, "function_call", "E") + event(13, "task_complete")
		+ event(14, "task_started", "B") + call(15, "function_call_output", "E"))).file;

	// 只有前三个调用能够配对，C 的两个返回必须按物理顺序保留
	const run = reconstruct(file);
	assert.equal(run.outputs.size, 3);
	assert.deepEqual(run.outputs.get(3), [file.rows[5]]);
	assert.deepEqual(run.outputs.get(4), [file.rows[4]]);
	assert.deepEqual(run.outputs.get(8), [file.rows[8], file.rows[9]]);
	const orphan = run.turns.get("A")?.events[4];
	assert.equal(orphan?.kind, "function_call_output");
	assert.equal(orphan.line, 7);
	assert.equal(orphan.ref, undefined);
	assert.equal(run.turns.get("B")?.events[0]?.line, 16);
	assert.equal(run.turns.get("B")?.stop, undefined);
}

/**
 * 验证子代理的继承记录与父线程的实际执行结果相互独立
 * @param t 测试上下文
 */
function inherited(t: TestContext): void {
	const parent = fixture(t, header + event(1, "task_started") + event(2, "task_complete"));

	// 父线程实际已完成，子文件中的继承前缀却含同一轮次的中止记录
	const sub = fixture(t, row(0, "session_meta", {
		id: child, session_id: root, parent_thread_id: root, forked_from_id: root, subagent_history_start_ordinal: 6,
	}) + row(1, "session_meta", { id: root }) + event(2, "task_started") + call(3, "function_call", "X")
	+ row(4, "compacted", {}) + event(5, "turn_aborted") + row(6, "event_msg", { type: "thread_settings_applied" })
	+ event(7, "task_started", "B") + event(8, "task_complete", "B"), child);

	// 子线程只重建边界之后的轮次 B，父线程的轮次 A 仍保持原来的完成状态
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
 * 验证旧版继承边界与子线程本地记录冲突时仍能重建轮次
 * @param t 测试上下文
 */
function oldBoundary(t: TestContext): void {
	// 把继承起点设置在最后一条记录之后，同时在前缀中写入明确属于子线程的消息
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
 * 验证同线程回退和跨线程分叉组成的多层历史
 * @param t 测试上下文
 */
function branches(t: TestContext): void {
	// 同一线程回退后只继承旧文件的首行，保留旧文件本身的全部记录
	const old = readSnapshot(fixture(t, header + event(1, "task_started") + event(2, "turn_aborted"))).file;
	const split = row(1, "session_meta", {
		id: root, history_base: { thread_id: root, end_ordinal_exclusive: 1, end_byte_offset: Buffer.byteLength(header) },
	});
	const newer = readSnapshot(fixture(t, split + event(2, "task_started", "B"), root + "_" + branch)).file;

	// 新线程通过物理 ID 引用回退后的分支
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

	// 来源缺失或重复时，不能从候选文件中推测实际父级
	assert.equal(history(newer, new Map()), undefined);
	assert.equal(history(newer, new Map([[root, [old, old]]])), undefined);

	// 分别将切点提前一个字节和将父级改成自身，确认两种引用均被拒绝
	assert.ok(newer.base);
	newer.base.offset--;
	assert.equal(history(newer, sources), undefined);
	newer.base.offset++;
	newer.base.source = branch;
	assert.equal(history(newer, sources), undefined);
}

/**
 * 校验文件读取失败时返回的错误类别和物理行号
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
 * 验证解析器对末行截断、记录损坏及文件身份冲突的处理
 * @param t 测试上下文
 */
function malformed(t: TestContext): void {
	// 未换行的末行可能仍在写入，前面的完整记录应可用
	const partial = readSnapshot(fixture(t, header + event(1, "task_started") + '{"unfinished":')).file;
	assert.equal(partial.rows.at(-1)?.kind, "task_started");
	assert.equal(partial.rows.length, 2);

	// 首行身份、完整坏行和不连续序号分别对应不同的错误类别和行号
	expectFailure(fixture(t, header, child), "identity-conflict", 1);
	expectFailure(fixture(t, header + "不可导出\n"), "json", 2);
	expectFailure(fixture(t, header + event(5, "task_complete")), "ordinal", 2);

	// 检查扩展名与容器不一致、压缩帧损坏和空文件的诊断
	expectFailure(fixture(t, header, root, ".zst"), "container");
	expectFailure(fixture(t, Buffer.from([40, 181, 47, 253, 10]), root, ".zst"), "zstd-frame");
	expectFailure(fixture(t, ""), "empty");

	// 条目和用量字段结构异常时都应报告具体的物理行号
	expectFailure(fixture(t, header + row(1, "event_msg", { type: "item_completed" })), "shape", 2);
	expectFailure(fixture(t, header + row(1, "token_usage_record", { usage: [] })), "shape", 2);
}

/**
 * 验证晚到事件的轮次归属和冲突终态的处理
 * @param t 测试上下文
 */
function timing(t: TestContext): void {
	// 在轮次 B 开始后写入显式属于 A 的命令，再为 B 同时写入完成和中止记录
	const log = header + event(1, "task_started") + event(2, "task_complete") + event(3, "task_started", "B")
		+ row(4, "event_msg", { type: "item_completed", turn_id: "A", thread_id: root,
			item: { type: "CommandExecution", exit_code: 0 } })
		+ event(5, "task_complete", "B") + event(6, "turn_aborted", "B");
	const { turns } = reconstruct(readSnapshot(fixture(t, log)).file);
	assert.equal(turns.get("A")?.stop?.line, 3);
	const command = turns.get("A")?.events.at(-1);
	assert.equal(command?.kind, "CommandExecution");
	assert.equal(command.line, 5);
	assert.equal(command.exit, 0);
	assert.deepEqual(turns.get("B")?.events, []);
	assert.equal(turns.get("B")?.stop, undefined);
}

/**
 * 验证连续压缩帧的完整读取和末块截断检测
 * @param t 测试上下文
 */
function cutFrames(t: TestContext): void {
	// 第一帧能够单独解码，第二帧包含较长的多块数据
	const part = zstdCompressSync(header);
	const rest = zstdCompressSync(event(1, "task_started") + row(2, "world_state", { value: "x".repeat(500_000) }));
	const whole = Buffer.concat([part, rest]);
	assert.equal(readSnapshot(fixture(t, whole, root, ".zst")).file.rows.length, 3);

	// 移除最后一个字节后必须拒绝整份文件，防止只返回首帧造成历史缺失
	expectFailure(fixture(t, whole.subarray(0, -1), root, ".zst"), "zstd-frame");
}

/**
 * 验证根会话、父线程和子线程的身份与继承边界
 * @param t 测试上下文
 */
function boundaries(t: TestContext): void {
	const meta = row(0, "session_meta", {
		id: child, session_id: root, parent_thread_id: branch, subagent_history_start_ordinal: 2,
	});
	const start = event(2, "task_started");

	// 继承范围内允许出现父线程的用量记录
	const inherited = meta + row(1, "token_usage_record", { thread_id: branch }) + start;
	const file = readSnapshot(fixture(t, inherited, child)).file;
	assert.equal(file.session, root);
	assert.equal(file.thread, child);
	assert.equal(file.parent, branch);
	assert.equal(localStart(file), 2);

	// 只把用量记录的归属改成子线程，就能证明继承边界覆盖了本地活动
	const conflict = meta + row(1, "token_usage_record", { thread_id: child }) + start;
	expectFailure(fixture(t, conflict, child), "boundary-conflict", 1);

	// 即使新版条目类型尚未识别，完成事件提供的执行线程也能证明边界冲突
	const unknown = row(1, "event_msg", { type: "item_completed", thread_id: child, item: { type: "FutureItem" } });
	expectFailure(fixture(t, meta + unknown + start, child), "boundary-conflict", 1);
}

/**
 * 验证未声明物理前缀的旧版分叉独立使用本地记录
 * @param t 测试上下文
 */
function copiedFork(t: TestContext): void {
	// 两份文件中写入相同的调用记录，仅通过逻辑分叉字段声明关系
	const common = event(1, "task_started") + call(2, "function_call", "same")
		+ call(3, "function_call_output", "same") + event(4, "task_complete");
	const parent = readSnapshot(fixture(t, header + common)).file;
	const fork = readSnapshot(fixture(t, row(0, "session_meta", { id: child, forked_from_id: root }) + common, child)).file;
	assert.equal(fork.fork, parent.thread);
	assert.equal(fork.base, undefined);

	// 缺少物理前缀引用时不拼接父文件，直接在分叉内部匹配调用和返回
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
