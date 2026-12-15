import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { localStart, reconstruct } from "./reconstruct.js";
import { findRollout, iterateLocalSession, loadSession } from "./source.js";

const root = "00000000-0000-0000-0000-000000000001";
const branch = "00000000-0000-0000-0000-000000000002";
const tip = "00000000-0000-0000-0000-000000000003";
const child = "00000000-0000-0000-0000-000000000004";
const peer = "00000000-0000-0000-0000-000000000005";

/**
 * 创建隔离的会话文件目录
 * @param t 测试上下文
 */
function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "agent-insights-source-"));

	/** 移除当前用例创建的临时目录 */
	function clear(): void {
		rmSync(dir, { recursive: true, force: true });
	}

	t.after(clear);
	return dir;
}

/**
 * 在日期目录下写入标准命名的明文或压缩会话文件
 * @param sessions 测试专用目录
 * @param id 文件名中的线程 ID，另有物理分支 ID 时用下划线连接两者
 * @param body 合成 JSONL
 * @param compressed 是否以 Zstandard 帧保存
 * @returns 写入的会话文件路径
 */
function fixture(sessions: string, id: string, body: string, compressed = false): string {
	const dir = join(sessions, "2026", "01", "01");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "rollout-2026-01-01T00-00-00-" + id + (compressed ? ".jsonl.zst" : ".jsonl"));
	writeFileSync(path, compressed ? zstdCompressSync(Buffer.from(body)) : body);
	return path;
}

/**
 * 生成带有首尾空格且未附加换行符的 JSONL 记录
 * @param ordinal 持久化序号
 * @param payload 合成载荷
 * @param type 外层类别
 */
function line(ordinal: number, payload: object, type = "session_meta"): string {
	return "  " + JSON.stringify({ ordinal, type, payload }) + " ";
}

/**
 * 构造指向父级物理文件的历史前缀引用
 * @param thread_id 提供历史前缀的物理文件 ID，如 `123e4567-e89b-12d3-a456-426614174001`
 * @param end_ordinal_exclusive 前缀结束序号，不含该序号
 * @param end_byte_offset 前缀解压后的字节数
 */
function base(thread_id: string, end_ordinal_exclusive: number, end_byte_offset: number): object {
	return { thread_id, end_ordinal_exclusive, end_byte_offset };
}

/**
 * 构造主线程中记录的子代理活动事件
 * @param ordinal 序号
 * @param agent_thread_id 活动涉及的代理线程 ID，如 `123e4567-e89b-12d3-a456-426614174002`
 * @param kind 活动原始类型，如 `started`、`interacted`、`completed`
 * @param owner 发起活动的线程 ID，默认为根线程
 */
function activity(ordinal: number, agent_thread_id: string, kind: string, owner = root): string {
	return line(ordinal, {
		type: "item_completed", thread_id: owner, item: { type: "SubAgentActivity", agent_thread_id, kind },
	}, "event_msg");
}

const head = line(0, { id: root, title: "测试换行\n中文" });

/**
 * 验证多层分支只保留继承范围内的完整记录和原始空白
 * @param t 测试上下文
 */
function branchView(t: TestContext): void {
	const sessions = folder(t);

	// 让两个父文件分别使用 CRLF 和 LF，按解压后的实际字节数记录分支切点
	const first = head + "\r\n";
	const second = line(1, { id: root, history_base: base(root, 1, Buffer.byteLength(first)) });
	const third = line(2, { id: tip, history_base: base(branch, 2, Buffer.byteLength(second + "\n")) });

	// 将子代理活动和坏行放在各自的切点之后，并为分支末端追加未写完的记录
	const a = fixture(sessions, root, first + activity(1, child, "started") + "\n", true);
	const b = fixture(sessions, root + "_" + branch, second + "\n无关分支的坏行\n");
	const c = fixture(sessions, tip, third + '\n{"unfinished":');

	// 被截去的活动指向损坏的子文件，加载当前分支时应跳过该活动
	fixture(sessions, child, "坏行\n");
	assert.equal(findRollout(sessions, tip), c);
	assert.throws(findRollout.bind(null, sessions, root), /duplicate-rollout/);

	// 按末端文件追溯物理分支，每份文件应只返回一行原文
	const files = loadSession(c, sessions);
	assert.equal(files.length, 3);
	for (const [n, file] of files.entries()) {
		assert.equal(file.role, "main");
		assert.equal(file.label, "ABC"[n]);
		assert.equal(file.path, [a, b, c][n]);
		assert.deepEqual(file.raw, [[head], [second], [third]][n]);
		assert.equal(file.file.rows.length, 1);
		assert.equal(file.file.rows[0]?.ordinal, n);
	}
}

/**
 * 验证主分支只加载经子文件确认的直属子代理
 * @param t 测试上下文
 */
function subagents(t: TestContext): void {
	const sessions = folder(t);

	// 同一子代理被多次提及，其余两个对象分别隶属其他线程或缺少文件
	const main = fixture(sessions, root, [head, activity(1, child, "started"), activity(2, peer, "interacted"),
		activity(3, child, "completed"), activity(4, tip, "started")].join("\n"));
	fixture(sessions, peer, line(0, { id: peer, parent_thread_id: tip }));

	// 保留一条继承记录，让子代理本地轮次从第三行开始
	const lines = [
		line(0, { id: child, parent_thread_id: root, subagent_history_start_ordinal: 2 }),
		line(1, { type: "task_started", turn_id: "inherited" }, "event_msg"),
		line(2, { type: "task_started", turn_id: "local" }, "event_msg"),
	];
	const path = fixture(sessions, child, lines.join("\r\n"));
	const files = loadSession(main, sessions);
	assert.equal(files.length, 2);
	const sub = files[1];
	assert.ok(sub);
	assert.equal(sub.role, "agent");
	assert.equal(sub.label, "S1");
	assert.equal(sub.path, path);
	assert.deepEqual(sub.raw, lines);

	// 原文保留全部物理行，但重建轮次时只使用从边界开始的本地记录
	assert.equal(localStart(sub.file), 2);
	const turns = reconstruct(sub.file).turns;
	assert.equal(turns.size, 1);
	assert.equal(turns.get("local")?.start.line, 3);
}

/**
 * 验证来源缺失、引用成环或前缀边界错误时拒绝拼接分支
 * @param t 测试上下文
 */
function broken(t: TestContext): void {
	const sessions = folder(t);
	const length = Buffer.byteLength(head + "\n");

	/**
	 * 按给定的历史引用写入末端文件并尝试加载分支
	 * @param id 指向的物理 ID
	 * @param offset 声明的字节偏移
	 * @param ordinal 新文件首个序号
	 */
	function view(id: string, offset: number, ordinal: number): void {
		const path = fixture(sessions, tip, line(ordinal, { id: tip, history_base: base(id, ordinal, offset) }));
		loadSession(path, sessions);
	}

	// 先验证缺失的来源以及末端文件对自身的引用
	assert.throws(findRollout.bind(null, sessions, peer), /missing-rollout/);
	assert.throws(view.bind(null, root, length, 1), /missing-rollout/);
	assert.throws(view.bind(null, tip, length, 1), /invalid-history/);

	// 父文件就绪后分别制造字节位置过早、越界和序号不连续的情况
	fixture(sessions, root, head + "\n");
	assert.throws(view.bind(null, root, length - 1, 1), /base-offset/);
	assert.throws(view.bind(null, root, length + 1, 1), /base-offset/);
	assert.throws(view.bind(null, root, length, 2), /invalid-history/);

	// 压缩文件和明文文件共用物理 ID 时无法确定唯一来源
	fixture(sessions, root, head + "\n", true);
	assert.throws(view.bind(null, root, length, 1), /duplicate-rollout/);
}

/**
 * 验证活跃分支能引用归档父文件，并在子文件损坏时保留主线程活动
 * @param t 测试上下文
 */
function acrossFolders(t: TestContext): void {
	const home = folder(t);
	const sessions = join(home, "sessions");
	const archived = join(home, "archived_sessions");

	// 归档中的压缩父文件提供前缀，活跃目录内的末端文件再指向损坏的子文件
	const basePath = fixture(archived, root, head + "\n", true);
	const next = line(1, { id: tip, history_base: base(root, 1, Buffer.byteLength(head + "\n")) });
	const active = fixture(sessions, tip, next + "\n" + activity(2, child, "started", tip));
	fixture(sessions, child, "bad JSONL\n");
	assert.equal(findRollout(sessions, root), basePath);

	// 子文件不可读时仍应返回两个主链文件和发起子代理活动的记录
	const files = [...iterateLocalSession(active, sessions)];
	assert.equal(files.length, 2);
	assert.equal(files[0]?.path, basePath);
	assert.ok(files[1]?.stamp);
	const started = files[1]?.file.rows[1];
	assert.equal(started?.kind, "agent_started");
	assert.equal(started.peer, child);
}

void test("iterateLocalSession 能连接 archived_sessions 的历史前缀并跳过损坏子文件", acrossFolders);
void test("loadSession 沿 history_base 保留原始空白并截去未继承的记录", branchView);
void test("loadSession 去重直属子代理，忽略缺失文件与其他 peer 并保留行号", subagents);
void test("loadSession 拒绝缺失、重复、循环的来源与错误的 offset、ordinal", broken);
