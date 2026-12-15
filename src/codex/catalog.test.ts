import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { readCatalog, type ISessionInfo } from "./catalog.js";
import { iterateLocalSession, sourceStamp } from "./source.js";

const main = "00000000-0000-0000-0000-000000000001";
const branch = "00000000-0000-0000-0000-000000000002";
const child = "00000000-0000-0000-0000-000000000003";
const guardian = "00000000-0000-0000-0000-000000000004";
const missing = "00000000-0000-0000-0000-000000000005";

/**
 * 每个用例有自己的 Codex 根目录和归档目录
 * @param t 测试资源的生命周期
 */
function fixture(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "insights-catalog-"));
	/** 清理本次用例创建的临时目录 */
	function cleanup(): void {
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	mkdirSync(join(home, "sessions"));
	mkdirSync(join(home, "archived_sessions"));
	return home;
}

/**
 * 制造合法文件名，文件体故意设置为损坏数据以验证列表阶段无需解析
 * @param home 临时根目录
 * @param id 线程或物理分支标记
 * @param folder 目录名
 * @param suffix 目标后缀
 */
function stub(home: string, id: string, folder = "sessions", suffix = ".jsonl"): string {
	const path = join(home, folder, "rollout-2026-01-01T00-00-00-" + id + suffix);
	writeFileSync(path, "BROKEN_ROLLOUT");
	return path;
}

/**
 * 定位预期存在的会话
 * @param items 列表结果
 * @param id 线程 ID
 */
function lookup(items: ISessionInfo[], id: string): ISessionInfo {
	for (const item of items) if (item.id === id) return item;
	throw new Error("目标会话未列出");
}

/**
 * 数据库与名称、磁盘索引对照，多物理分支按标准文件名定位
 * @param t 测试上下文
 */
function metadata(t: TestContext): void {
	const home = fixture(t);
	stub(home, main);
	const selected = stub(home, main + "_" + branch, "sessions", ".jsonl.zst");
	stub(home, child);
	stub(home, guardian);
	const db = new DatabaseSync(join(home, "state_5.sqlite"));
	try {
		db.exec("CREATE TABLE threads(id,name,title,cwd,rollout_path,archived,recency_at_ms,source,has_user_event);"
			+ " CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id);");
		const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,0)");
		insert.run(main, "主会话", "PRIVATE_TITLE", "\\\\?\\E:\\work", "E:\\moved\\" + basename(selected, ".zst"), 0, 6000, "vscode");
		insert.run(child, null, "子会话", "", "", 0, 5000, "vscode");
		insert.run(guardian, null, "审查", "", "", 0, 4000, '{"subagent":"guardian_review"}');
		insert.run(missing, null, "password=PRIVATE_PASSWORD", "", selected, 1, 3000, "vscode");
		db.prepare("INSERT INTO thread_spawn_edges VALUES(?,?)").run(main, child);
	} finally {
		db.close();
	}
	const list = readCatalog(home);
	assert.equal(list.degraded, false);
	assert.equal(list.items.length, 4);
	const top = list.items[0]!;
	assert.equal(top.id, main);
	assert.equal(top.cwd, "E:\\work");
	assert.equal(top.preferred, branch);
	assert.equal(top.branches.length, 2);
	assert.equal(lookup(list.items, child).parent, main);
	assert.equal(lookup(list.items, child).child, true);
	assert.equal(lookup(list.items, guardian).child, true);
	assert.equal(lookup(list.items, missing).archived, true);
	assert.deepEqual(lookup(list.items, missing).branches, []);
	assert.doesNotMatch(JSON.stringify(list), /PRIVATE_|BROKEN_ROLLOUT/);
}

/**
 * 数据库损坏时仍显示索引中的最后一个有效标题，防止误选冲突分支
 * @param t 测试上下文
 */
function fallback(t: TestContext): void {
	const home = fixture(t);
	writeFileSync(join(home, "state_5.sqlite"), "damaged");
	writeFileSync(join(home, "session_index.jsonl"), [
		JSON.stringify({ id: main, thread_name: "旧" }),
		JSON.stringify({ id: main, thread_name: "当前\n会话" }),
		JSON.stringify({ id: "../invalid", thread_name: "不可用" }),
		'{"unfinished":',
	].join("\n"));
	stub(home, main, "archived_sessions");
	stub(home, main + "_" + branch, "archived_sessions");
	const ambiguous = readCatalog(home);
	assert.equal(ambiguous.degraded, true);
	assert.equal(ambiguous.items.length, 1);
	assert.equal(ambiguous.items[0]?.name, "当前 会话");
	assert.equal(ambiguous.items[0]?.archived, true);
	assert.equal(ambiguous.items[0]?.preferred, undefined);
	assert.equal(ambiguous.items[0]?.branches.length, 2);
	stub(home, main, "archived_sessions", ".jsonl.zst");
	stub(home, main + "_" + branch, "archived_sessions", ".jsonl.zst");
	assert.deepEqual(readCatalog(home).items[0]?.branches, []);
}

/**
 * 验证只允许服务端枚举的普通文件，替换为目录链接后重新核对失败
 * @param t 测试上下文
 */
function restricted(t: TestContext): void {
	const home = fixture(t);
	const sessions = join(home, "sessions");
	/**
	 * 消费迭代器以触发文件读取和格式校验
	 * @param candidate 待验证的会话路径
	 */
	function read(candidate: string): void {
		Array.from(iterateLocalSession(candidate, sessions));
	}
	const outside = join(home, "outside");
	mkdirSync(outside);
	const file = stub(home, main, "outside");
	const linked = join(sessions, "2026");
	symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
	assert.equal(readCatalog(home).items.length, 0);
	assert.throws(read.bind(null, file), /missing-rollout/);
	assert.throws(read.bind(null, join(linked, basename(file))), /missing-rollout/);
	const path = stub(home, main);
	assert.throws(read.bind(null, file), /missing-rollout/);
	assert.throws(read.bind(null, path), /json|empty/);
	const before = sourceStamp(path);
	assert.ok(before);
	appendFileSync(path, "\n");
	assert.notEqual(sourceStamp(path), before);
	assert.equal(sourceStamp(linked), "");
}

void test("readCatalog 通过 SQLite 关系和文件名关联压缩分支、子代理及缺失文件", metadata);
void test("readCatalog 在 DB 降级时容忍残行且不推断重复物理 ID", fallback);
void test("iterateLocalSession 拒绝越界与符号链接并识别 JSONL 追加", restricted);
