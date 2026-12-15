import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ReadFailure } from "../codex/rollout.js";
import { sourceStamp } from "../codex/source.js";
import { childStamp, loadClaudeSession, scanClaude } from "./source.js";

const sessionId = "aaaaaaaa-0000-0000-0000-000000000001";
const first = "a1111111111111111";
const second = "a2222222222222222";
const message = JSON.stringify({ type: "user", sessionId, version: "2.1.287", message: { content: "示例提问" } });

interface IFixture {
	/** 当前测试创建的 Claude 配置目录 */
	home: string;
	/** 主流绝对路径 */
	path: string;
	/** 主会话对应的子代理目录 */
	sub: string;
}

/**
 * 创建独立的主会话与空子目录
 * @param t 管理临时文件生命周期
 */
function fixture(t: TestContext): IFixture {
	const home = mkdtempSync(join(tmpdir(), "insights-claude-source-"));
	/** 仅清理当前用例的临时目录 */
	function cleanup(): void {
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	const project = join(home, "projects", "E--test");
	const path = join(project, sessionId + ".jsonl");
	const sub = join(project, sessionId, "subagents");
	mkdirSync(sub, { recursive: true });
	writeFileSync(path, message + "\n");
	return { home, path, sub };
}

/**
 * 生成主流中的工具调用
 * @param id 派发 ID
 * @param name 工具名称
 */
function call(id: string, name = "Agent"): string {
	return JSON.stringify({ type: "assistant", sessionId, uuid: "dispatch-" + id,
		message: { content: [{ type: "tool_use", id, name }] } }) + "\n";
}

/**
 * 生成可能乱序回来的结果
 * @param id 派发 ID
 * @param agentId 实际执行的代理 ID
 * @param sourceToolAssistantUUID 原始派发消息 ID
 */
function result(id: string, agentId?: string, sourceToolAssistantUUID = "dispatch-" + id): string {
	return JSON.stringify({ type: "user", sessionId, sourceToolAssistantUUID, toolUseResult: agentId ? { agentId } : "stopped",
		message: { content: [{ type: "tool_result", tool_use_id: id }] } }) + "\n";
}

/**
 * 写入子代理与独立元数据
 * @param sub 子代理所在目录
 * @param agentId 子代理 ID
 * @param toolUseId 关联派发键，省略时不创建元数据
 */
function child(sub: string, agentId: string, toolUseId?: string): string {
	const base = join(sub, "agent-" + agentId);
	if (toolUseId) writeFileSync(base + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId,
		stoppedByUser: agentId === second, description: "PRIVATE_DESCRIPTION" }));
	writeFileSync(base + ".jsonl", JSON.stringify({ type: "user", agentId, sessionId, isSidechain: true }) + "\n");
	return base + ".jsonl";
}

/**
 * 核对换行、字节偏移、写到一半的多字节字符和变更标记
 * @param t 测试资源
 */
function lines(t: TestContext): void {
	const { home, path } = fixture(t);
	const history = JSON.stringify({ type: "file-history-delta" });
	writeFileSync(path, message + "\r\n" + history + "\n");
	const before = sourceStamp(path);
	appendFileSync(path, Buffer.from([123, 34, 228, 184]));
	const [source] = loadClaudeSession(home, sessionId, path);
	assert.ok(source);
	assert.equal(source.label, "A");
	assert.equal(source.thread, sessionId);
	assert.equal(source.version, "2.1.287");
	assert.deepEqual(source.raw, [message, history]);
	assert.deepEqual(source.offsets, [0, Buffer.byteLength(message) + 2]);
	assert.notEqual(source.stamp, before);
	assert.equal(source.stamp, sourceStamp(path));
	appendFileSync(path, "\n");
	assert.throws(loadClaudeSession.bind(null, home, sessionId, path), { message: "json", line: 3 });
}

/**
 * 主流采用严格身份校验，不能拼接其他会话或子代理
 * @param t 测试资源
 */
function broken(t: TestContext): void {
	const { home, path } = fixture(t);
	const load = loadClaudeSession.bind(null, home, sessionId, path);
	for (const row of [
		{ type: "assistant", sessionId: "other" }, { type: "user", sessionId, agentId: first }, { type: "user" },
	]) {
		writeFileSync(path, message + "\n" + JSON.stringify(row));
		assert.throws(load, { message: "identity-conflict", line: 2 });
	}
	writeFileSync(path, '{"type":"file-history-snapshot"}\n');
	assert.throws(load, /identity-conflict/);
	writeFileSync(path, message + "\n[]\n");
	assert.throws(load, { message: "shape", line: 2 });
	writeFileSync(path, "");
	assert.throws(load, /empty/);
}

/**
 * 依据实际派发顺序编号，用户中断仍有独立关联证据
 * @param t 测试资源
 */
function links(t: TestContext): void {
	const { home, path, sub } = fixture(t);
	appendFileSync(path, call("y") + call("x") + result("x", first) + result("y"));
	const a = child(sub, first, "x");
	const b = child(sub, second, "y");
	const [root, stopped, normal] = loadClaudeSession(home, sessionId, path);
	assert.equal(root?.label, "A");
	assert.equal(stopped?.label, "S1");
	assert.equal(stopped?.path, b);
	assert.equal(stopped?.toolUseId, "y");
	assert.equal(stopped?.stoppedByUser, true);
	assert.equal(normal?.label, "S2");
	assert.equal(normal?.path, a);
	assert.equal(normal?.thread, first);
	assert.equal(normal?.agent, "Explore · 111111");
	assert.ok(normal?.metaPath);
	assert.equal(normal.metaStamp, sourceStamp(normal.metaPath));
	assert.doesNotMatch(JSON.stringify(normal), /PRIVATE_DESCRIPTION/);
	const [direct] = loadClaudeSession(home, sessionId + "~" + first, a);
	assert.equal(direct?.label, "A");
	assert.equal(direct?.thread, first);
	assert.equal(direct?.agent, undefined);
	assert.equal(direct?.toolUseId, "x");
}

/**
 * 关联证据矛盾或缺失时只保留主流，独立选择损坏的子流时明确报错
 * @param t 测试资源
 */
function conflicts(t: TestContext): void {
	const { home, path, sub } = fixture(t);
	const load = loadClaudeSession.bind(null, home, sessionId, path);
	const a = child(sub, first);
	appendFileSync(path, call("x"));
	assert.equal(load().length, 1);
	child(sub, first, "x");
	for (const rows of [
		call("x") + call("x"), call("x", "Read") + call("x"), call("x") + result("x", second),
		call("x") + result("x", first, "other"), result("x", first) + call("x"),
		call("x") + result("x", first) + result("x", first), call("unrelated"),
	]) {
		writeFileSync(path, message + "\n" + rows);
		assert.equal(load().length, 1);
	}
	writeFileSync(path, message + "\n" + call("x"));
	assert.equal(load().length, 2);
	writeFileSync(a, JSON.stringify({ type: "user", sessionId, agentId: second }) + "\n");
	assert.equal(load().length, 1);
	assert.throws(loadClaudeSession.bind(null, home, sessionId + "~" + first, a), /identity-conflict/);
	child(sub, first, "x");
	child(sub, second, "x");
	assert.equal(load().length, 1);
}

/**
 * 同名外部文件、任意传入的路径和项目目录联接均不能绕过枚举
 * @param t 测试资源
 */
function paths(t: TestContext): void {
	const { home, path } = fixture(t);
	const other = join(home, "outside");
	mkdirSync(other);
	const external = join(other, sessionId + ".jsonl");
	writeFileSync(external, message + "\n");
	const junction = join(home, "projects", "linked");
	symlinkSync(other, junction, process.platform === "win32" ? "junction" : "dir");
	assert.equal(scanClaude(home).length, 1);
	assert.throws(loadClaudeSession.bind(null, home, sessionId, external), ReadFailure);
	assert.throws(loadClaudeSession.bind(null, home, sessionId, join(junction, sessionId + ".jsonl")), ReadFailure);
	assert.throws(loadClaudeSession.bind(null, home, "../" + sessionId, path), ReadFailure);
	const duplicate = join(home, "projects", "copy");
	mkdirSync(duplicate);
	writeFileSync(join(duplicate, sessionId + ".jsonl"), message + "\n");
	assert.throws(loadClaudeSession.bind(null, home, sessionId, path), ReadFailure);
}

/**
 * 缓存只跟踪候选 JSONL 和元数据文件，不跟随替换后的目录联接
 * @param t 测试资源
 */
function changes(t: TestContext): void {
	const { home, path, sub } = fixture(t);
	const empty = childStamp(path);
	assert.ok(empty);
	writeFileSync(join(sub, "other.txt"), "ignored");
	assert.equal(childStamp(path), empty);
	const a = child(sub, first, "x");
	const ready = childStamp(path);
	assert.notEqual(ready, empty);
	assert.equal(childStamp(a), "");
	const meta = a.slice(0, -6) + ".meta.json";
	appendFileSync(meta, "\n");
	const updated = childStamp(path);
	assert.notEqual(updated, ready);
	rmSync(meta);
	assert.notEqual(childStamp(path), updated);
	rmSync(a);
	assert.equal(childStamp(path), empty);
	const other = join(home, "replaced");
	renameSync(sub, other);
	assert.equal(childStamp(path), "");
	symlinkSync(other, sub, process.platform === "win32" ? "junction" : "dir");
	assert.equal(childStamp(path), "");
}

void test("childStamp 检测子流新增与 meta 变化，忽略其他文件和目录联接", changes);
void test("loadClaudeSession 保留 UTF-8 字节位置并只容忍缺少换行的末尾残行", lines);
void test("loadClaudeSession 拒绝空文件、无效行和 sessionId 或 agentId 冲突", broken);
void test("loadClaudeSession 按 toolUseId 关联乱序回执和用户中断的子流", links);
void test("loadClaudeSession 跳过损坏、重复和派发证据冲突的 Agent 子流", conflicts);
void test("scanClaude 与 loadClaudeSession 排除路径越界、目录链接和歧义 ID", paths);
