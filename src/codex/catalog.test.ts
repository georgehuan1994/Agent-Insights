import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import type { TCodexSession } from "../shared/catalog.js";
import { sourceStamp } from "../shared/node/source.js";
import { readCatalog } from "./catalog.js";
import { iterateLocalSession } from "./source.js";

const main = "00000000-0000-0000-0000-000000000001";
const branch = "00000000-0000-0000-0000-000000000002";
const child = "00000000-0000-0000-0000-000000000003";
const guardian = "00000000-0000-0000-0000-000000000004";
const missing = "00000000-0000-0000-0000-000000000005";

/**
 * 创建包含普通会话和归档会话目录的临时 Codex 根目录
 * @param t 测试上下文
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
 * 创建符合会话命名规则的占位文件
 * @param home 临时根目录
 * @param id 文件名中的线程 ID，可在其后追加下划线和物理分支 ID
 * 双 ID 的标识段如 `123e4567-e89b-12d3-a456-426614174000_123e4567-e89b-12d3-a456-426614174001`
 * @param folder 相对测试根目录的子目录名，如 `archived_sessions`
 * @param suffix 含格式扩展名的完整后缀，如 `.jsonl.zst`
 * @returns 占位文件的路径
 */
function stub(home: string, id: string, folder = "sessions", suffix = ".jsonl"): string {
	const path = join(home, folder, "rollout-2026-01-01T00-00-00-" + id + suffix);

	// 写入无法解析的正文，验证目录枚举只需要文件名和元数据
	writeFileSync(path, "BROKEN_ROLLOUT");
	return path;
}

/**
 * 按线程 ID 查找预期存在的会话条目
 * @param items 列表结果
 * @param id 线程 ID
 */
function lookup(items: TCodexSession[], id: string): TCodexSession {
	for (const item of items) if (item.id === id) return item;
	throw new Error("目标会话未列出");
}

/**
 * 验证会话目录合并状态库记录和文件信息后的分支选择及线程归类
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

		// 状态库保留迁移前的未压缩路径，磁盘上的目标已改为压缩文件
		insert.run(main, "主会话", "PRIVATE_TITLE", "\\\\?\\E:\\work", "E:\\moved\\" + basename(selected, ".zst"), 0, 6000, "vscode");

		// 分别构造有父子关系的子代理、仅有来源标记的审查线程和缺少文件的归档会话
		insert.run(child, null, "子会话", "", "", 0, 5000, "vscode");
		insert.run(guardian, null, "审查", "", "", 0, 4000, '{"subagent":"guardian_review"}');
		insert.run(missing, null, "password=PRIVATE_PASSWORD", "", selected, 1, 3000, "vscode");
		db.prepare("INSERT INTO thread_spawn_edges VALUES(?,?)").run(main, child);
	} finally {
		db.close();
	}

	// 目录应合并同一线程的两个分支，并根据旧文件名选中迁移后的分支
	const list = readCatalog(home);
	assert.equal(list.provider, "codex");
	assert.equal(list.degraded, false);
	assert.equal(list.items.length, 4);
	const top = list.items[0]!;
	assert.equal(top.provider, list.provider);
	assert.equal(top.id, main);
	assert.equal(top.cwd, "E:\\work");
	assert.equal(top.preferred, branch);
	assert.equal(top.branches.length, 2);
	assert.deepEqual(top.branches.find((file): boolean => file.id === top.preferred), { kind: "file", id: branch, path: selected });

	// 核对两种子线程的归类，确认缺失文件仍可列出且私密内容不会进入列表
	assert.equal(lookup(list.items, child).parent, main);
	assert.equal(lookup(list.items, child).child, true);
	assert.equal(lookup(list.items, guardian).child, true);
	assert.equal(lookup(list.items, missing).archived, true);
	assert.deepEqual(lookup(list.items, missing).branches, []);
	assert.equal(lookup(list.items, missing).preferred, undefined);
	assert.doesNotMatch(JSON.stringify(list), /PRIVATE_|BROKEN_ROLLOUT/);
}

/**
 * 验证状态库损坏时的名称回退、归档识别和分支冲突处理
 * @param t 测试上下文
 */
function fallback(t: TestContext): void {
	const home = fixture(t);
	writeFileSync(join(home, "state_5.sqlite"), "damaged");

	// 混入重复命名、无效 ID 和残行，检查最后一个有效名称能否保留
	writeFileSync(join(home, "session_index.jsonl"), [
		JSON.stringify({ id: main, thread_name: "旧" }),
		JSON.stringify({ id: main, thread_name: "当前\n会话" }),
		JSON.stringify({ id: "../invalid", thread_name: "不可用" }),
		'{"unfinished":',
	].join("\n"));

	// 同一线程的两个分支均已归档，缺少数据库指向时不应默认选择其中一个
	stub(home, main, "archived_sessions");
	stub(home, main + "_" + branch, "archived_sessions");
	const ambiguous = readCatalog(home);
	assert.equal(ambiguous.degraded, true);
	assert.equal(ambiguous.items.length, 1);
	assert.equal(ambiguous.items[0]?.name, "当前 会话");
	assert.equal(ambiguous.items[0]?.archived, true);
	assert.equal(ambiguous.items[0]?.preferred, undefined);
	assert.equal(ambiguous.items[0]?.branches.length, 2);

	// 再加入同 ID 的压缩副本，使两个物理分支都无法唯一定位
	stub(home, main, "archived_sessions", ".jsonl.zst");
	stub(home, main + "_" + branch, "archived_sessions", ".jsonl.zst");
	assert.deepEqual(readCatalog(home).items[0]?.branches, []);
}

/**
 * 验证会话文件的目录范围限制和文件版本检测
 * @param t 测试上下文
 */
function restricted(t: TestContext): void {
	const home = fixture(t);
	const sessions = join(home, "sessions");

	/**
	 * 读取指定路径的完整会话以触发来源和格式校验
	 * @param candidate 待验证的会话路径
	 */
	function read(candidate: string): void {
		Array.from(iterateLocalSession(candidate, sessions));
	}

	// 在会话目录内创建指向外部目录的链接，验证真实路径和链接路径都不能入选
	const outside = join(home, "outside");
	mkdirSync(outside);
	const file = stub(home, main, "outside");
	const linked = join(sessions, "2026");
	symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
	assert.equal(readCatalog(home).items.length, 0);
	assert.throws(read.bind(null, file), /missing-rollout/);
	assert.throws(read.bind(null, join(linked, basename(file))), /missing-rollout/);

	// 加入同名的普通文件，确认只有枚举得到的路径能进入正文解析阶段
	const path = stub(home, main);
	assert.throws(read.bind(null, file), /missing-rollout/);
	assert.throws(read.bind(null, path), /json|empty/);

	// 追加内容应更新普通文件版本，目录链接应始终没有版本标识
	const before = sourceStamp(path);
	assert.ok(before);
	appendFileSync(path, "\n");
	assert.notEqual(sourceStamp(path), before);
	assert.equal(sourceStamp(linked), "");
}

void test("readCatalog 通过 SQLite 关系和文件名关联压缩分支、子代理及缺失文件", metadata);
void test("readCatalog 在 DB 降级时容忍残行且不推断重复物理 ID", fallback);
void test("iterateLocalSession 拒绝越界与符号链接并识别 JSONL 追加", restricted);
