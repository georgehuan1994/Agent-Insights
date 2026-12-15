import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";

import { localStart, reconstruct } from "./reconstruct.js";
import { findRollout, loadLocalSession, loadSession } from "./source.js";

const root = "00000000-0000-0000-0000-000000000001";
const branch = "00000000-0000-0000-0000-000000000002";
const tip = "00000000-0000-0000-0000-000000000003";
const child = "00000000-0000-0000-0000-000000000004";
const peer = "00000000-0000-0000-0000-000000000005";

/**
 * 创建隔离的 sessions 目录
 * @param t 测试上下文
 */
function folder(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "agent-insights-source-"));
	/** 仅移除当前用例创建的目录 */
	function clear(): void {
		rmSync(dir, { recursive: true, force: true });
	}
	t.after(clear);
	return dir;
}

/**
 * 写入合成的标准文件名和内容
 * @param sessions 测试专用目录
 * @param id 文件名中的标识段
 * @param body 合成 JSONL
 * @param compressed 是否以 Zstandard 帧保存
 */
function fixture(sessions: string, id: string, body: string, compressed = false): string {
	const dir = join(sessions, "2026", "01", "01");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "rollout-2026-01-01T00-00-00-" + id + (compressed ? ".jsonl.zst" : ".jsonl"));
	writeFileSync(path, compressed ? zstdCompressSync(Buffer.from(body)) : body);
	return path;
}

/**
 * 生成不带行尾符的记录，检验查看器原样保留空白
 * @param ordinal 持久化序号
 * @param payload 合成载荷
 * @param type 外层类别
 */
function line(ordinal: number, payload: object, type = "session_meta"): string {
	return "  " + JSON.stringify({ ordinal, type, payload }) + " ";
}

/**
 * 合成一条物理前缀引用
 * @param thread_id 物理来源
 * @param end_ordinal_exclusive 排他截止序号
 * @param end_byte_offset 解压后的前缀长度
 */
function base(thread_id: string, end_ordinal_exclusive: number, end_byte_offset: number): object {
	return { thread_id, end_ordinal_exclusive, end_byte_offset };
}

/**
 * 构造父级引用的子代理活动
 * @param ordinal 序号
 * @param agent_thread_id 活动对象
 * @param kind 活动种类
 * @param owner 父级线程
 */
function activity(ordinal: number, agent_thread_id: string, kind: string, owner = root): string {
	return line(ordinal, {
		type: "item_completed", thread_id: owner, item: { type: "SubAgentActivity", agent_thread_id, kind },
	}, "event_msg");
}

const head = line(0, { id: root, title: "测试换行\n中文" });

/**
 * 多层物理引用仅保留有效字节，忽略被舍弃分支与截断尾行
 * @param t 测试上下文
 */
function branchView(t: TestContext): void {
	const sessions = folder(t);
	const first = head + "\r\n";
	const second = line(1, { id: root, history_base: base(root, 1, Buffer.byteLength(first)) });
	const third = line(2, { id: tip, history_base: base(branch, 2, Buffer.byteLength(second + "\n")) });
	const a = fixture(sessions, root, first + activity(1, child, "started") + "\n", true);
	const b = fixture(sessions, root + "_" + branch, second + "\n无关分支的坏行\n");
	const c = fixture(sessions, tip, third + '\n{"unfinished":');
	// 若读了原分支后面的 agent_started，就会错误地打开这个损坏文件
	fixture(sessions, child, "坏行\n");
	assert.equal(findRollout(sessions, tip), c);
	assert.throws(findRollout.bind(null, sessions, root), /duplicate-rollout/);
	const files = loadSession(c, sessions);
	assert.equal(files.length, 3);
	for (const [n, file] of files.entries()) {
		assert.equal(file.label, "ABC"[n]);
		assert.equal(file.path, [a, b, c][n]);
		assert.deepEqual(file.raw, [[head], [second], [third]][n]);
		assert.equal(file.file.rows.length, 1);
		assert.equal(file.file.rows[0]?.ordinal, n);
	}
	assert.equal(files[2]?.file.tail, 2);
}

/**
 * 用父级引用和子文件元数据共同验证关系
 * @param t 测试上下文
 */
function subagents(t: TestContext): void {
	const sessions = folder(t);
	const main = fixture(sessions, root, [head, activity(1, child, "started"), activity(2, peer, "interacted"),
		activity(3, child, "completed"), activity(4, tip, "started")].join("\n"));
	fixture(sessions, peer, line(0, { id: peer, parent_thread_id: tip }));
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
	assert.equal(sub.label, "S1");
	assert.equal(sub.path, path);
	assert.deepEqual(sub.raw, lines);
	assert.equal(localStart(sub.file), 2);
	const turns = reconstruct(sub.file).turns;
	assert.equal(turns.size, 1);
	assert.equal(turns.get("local")?.start.line, 3);
}

/**
 * 主分支的来源或边界无法唯一核对时拒绝拼接
 * @param t 测试上下文
 */
function broken(t: TestContext): void {
	const sessions = folder(t);
	const length = Buffer.byteLength(head + "\n");
	/**
	 * 用于替换末端元数据的合成来源
	 * @param id 指向的物理 ID
	 * @param offset 声明的字节偏移
	 * @param ordinal 新文件首个序号
	 */
	function view(id: string, offset: number, ordinal: number): void {
		const path = fixture(sessions, tip, line(ordinal, { id: tip, history_base: base(id, ordinal, offset) }));
		loadSession(path, sessions);
	}
	assert.throws(findRollout.bind(null, sessions, peer), /missing-rollout/);
	assert.throws(view.bind(null, root, length, 1), /missing-rollout/);
	assert.throws(view.bind(null, tip, length, 1), /invalid-history/);
	fixture(sessions, root, head + "\n");
	assert.throws(view.bind(null, root, length - 1, 1), /base-offset/);
	assert.throws(view.bind(null, root, length + 1, 1), /base-offset/);
	assert.throws(view.bind(null, root, length, 2), /invalid-history/);
	fixture(sessions, root, head + "\n", true);
	assert.throws(view.bind(null, root, length, 1), /duplicate-rollout/);
}

/**
 * 核对归档父文件与活跃末端混合的分支，坏子文件不遮蔽主文件事件
 * @param t 测试上下文
 */
function acrossFolders(t: TestContext): void {
	const home = folder(t);
	const sessions = join(home, "sessions");
	const archived = join(home, "archived_sessions");
	const basePath = fixture(archived, root, head + "\n", true);
	const next = line(1, { id: tip, history_base: base(root, 1, Buffer.byteLength(head + "\n")) });
	const active = fixture(sessions, tip, next + "\n" + activity(2, child, "started", tip));
	fixture(sessions, child, "bad JSONL\n");
	assert.equal(findRollout(sessions, root), basePath);
	const files = loadLocalSession(active, sessions);
	assert.equal(files.length, 2);
	assert.equal(files[0]?.path, basePath);
	assert.ok(files[1]?.stamp);
	assert.equal(files[1]?.file.rows[1]?.peer, child);
}

void test("loadLocalSession 能连接 archived_sessions 的历史前缀并跳过损坏子文件", acrossFolders);
void test("loadSession 沿 history_base 保留原始空白并截去未继承的记录", branchView);
void test("loadSession 去重直属子代理，忽略缺失文件与其他 peer 并保留行号", subagents);
void test("loadSession 拒绝缺失、重复、循环的来源与错误的 offset、ordinal", broken);
