import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ReadFailure } from "../shared/node/errors.js";
import { sourceStamp } from "../shared/node/source.js";
import { childStamp, loadClaudeSession, scanClaude } from "./source.js";

const sessionId = "aaaaaaaa-0000-0000-0000-000000000001";
const first = "a1111111111111111";
const second = "a2222222222222222";
const message = JSON.stringify({ type: "user", sessionId, version: "2.1.287", message: { content: "示例提问" } });

/** Claude Code 文件读取测试使用的临时目录和会话路径 */
interface IFixture {
	/** 当前测试创建的 Claude 配置目录 */
	home: string;

	/** 主会话文件的绝对路径 */
	path: string;

	/** 主会话对应的子代理目录 */
	sub: string;
}

/**
 * 创建主会话文件和空的子代理目录，返回测试所需的路径
 * @param t 管理临时文件生命周期的测试上下文
 */
function fixture(t: TestContext): IFixture {
	const home = mkdtempSync(join(tmpdir(), "insights-claude-source-"));

	/** 删除当前测试用例创建的临时目录 */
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
 * 生成主会话中以换行符结尾的工具调用记录
 * @param id 派发调用 ID，如 `call_demo01`
 * @param name 工具名称，仅 `Agent` 调用可与子代理关联
 */
function call(id: string, name = "Agent"): string {
	return JSON.stringify({ type: "assistant", sessionId, uuid: "dispatch-" + id,
		message: { content: [{ type: "tool_use", id, name }] } }) + "\n";
}

/**
 * 生成与指定派发消息对应的一行工具回执
 * @param id 回执引用的派发调用 ID，如 `call_demo01`
 * @param agentId 实际执行的子代理 ID，省略时模拟任务中止
 * @param sourceToolAssistantUUID 原始派发消息 ID，默认在调用 ID 前加上 `dispatch-`，如 `dispatch-call_demo01`
 */
function result(id: string, agentId?: string, sourceToolAssistantUUID = "dispatch-" + id): string {
	return JSON.stringify({ type: "user", sessionId, sourceToolAssistantUUID, toolUseResult: agentId ? { agentId } : "stopped",
		message: { content: [{ type: "tool_result", tool_use_id: id }] } }) + "\n";
}

/**
 * 写入子代理会话和可选元数据，返回会话文件路径
 * @param sub 子代理所在目录
 * @param agentId 子代理 ID，如 `demo01` 对应文件 `agent-demo01.jsonl`
 * @param toolUseId 元数据中关联主会话的派发调用 ID，如 `call_demo01`，省略时不创建元数据
 */
function child(sub: string, agentId: string, toolUseId?: string): string {
	const base = join(sub, "agent-" + agentId);

	// 将第二个代理标记为已被用户停止，私密描述用于检查读取结果是否泄露任务内容
	if (toolUseId) writeFileSync(base + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId,
		stoppedByUser: agentId === second, description: "PRIVATE_DESCRIPTION" }));
	writeFileSync(base + ".jsonl", JSON.stringify({ type: "user", agentId, sessionId, isSidechain: true }) + "\n");
	return base + ".jsonl";
}

/**
 * 验证字节偏移、文件版本和未写完的末行处理
 * @param t 测试资源
 */
function lines(t: TestContext): void {
	const { home, path } = fixture(t);
	const history = JSON.stringify({ type: "file-history-delta" });
	writeFileSync(path, message + "\r\n" + history + "\n");
	const before = sourceStamp(path);

	// 追加以不完整 UTF-8 字符结尾的 JSON 片段，模拟写入尚未完成
	appendFileSync(path, Buffer.from([123, 34, 228, 184]));
	const [source] = loadClaudeSession(home, sessionId, path);
	assert.equal(source.role, "main");
	assert.ok(!("meta" in source));
	assert.equal(source.label, "A");
	assert.equal(source.thread, sessionId);
	assert.equal(source.version, "2.1.287");
	assert.deepEqual(source.raw, [message, history]);
	assert.deepEqual(source.offsets, [0, Buffer.byteLength(message) + 2]);
	assert.notEqual(source.stamp, before);
	assert.equal(source.stamp, sourceStamp(path));

	// 补上换行后第三行已完整落盘，解析失败应明确报告行号
	appendFileSync(path, "\n");
	assert.throws(loadClaudeSession.bind(null, home, sessionId, path), { message: "json", line: 3 });
}

/**
 * 验证加载器拒绝身份不符、结构无效或内容为空的主会话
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

	// 缺少会话 ID 的文件历史记录可以随主会话读取，但无法独立证明文件归属
	writeFileSync(path, '{"type":"file-history-snapshot"}\n');
	assert.throws(load, /identity-conflict/);
	writeFileSync(path, message + "\n[]\n");
	assert.throws(load, { message: "shape", line: 2 });
	writeFileSync(path, "");
	assert.throws(load, /empty/);
}

/**
 * 验证子代理的派发顺序、用户停止标记和独立打开方式
 * @param t 测试资源
 */
function links(t: TestContext): void {
	const { home, path, sub } = fixture(t);

	// 让回执顺序和文件名顺序与派发顺序相反，并让被停止的任务省略回执中的代理 ID
	appendFileSync(path, call("y") + call("x") + result("x", first) + result("y"));
	const a = child(sub, first, "x");
	const b = child(sub, second, "y");
	const files = scanClaude(home);
	const main = files.find(file => file.kind === "main");
	assert.ok(main && !("agentId" in main));
	const agent = files.find(file => file.path === a);
	assert.equal(agent?.kind, "agent");
	assert.equal(agent.agentId, first);

	// 附属子代理必须带有显示名和一整组已核验的派发元数据
	const [root, stopped, normal] = loadClaudeSession(home, sessionId, path);
	assert.equal(root.role, "main");
	assert.equal(root.label, "A");
	assert.equal(stopped?.role, "agent");
	assert.equal(stopped.label, "S1");
	assert.equal(stopped.path, b);
	assert.equal(stopped.meta.toolUseId, "y");
	assert.equal(stopped.meta.stoppedByUser, true);
	assert.equal(normal?.role, "agent");
	assert.equal(normal.label, "S2");
	assert.equal(normal.path, a);
	assert.equal(normal.thread, first);
	assert.equal(normal.agent, "Explore · 111111");
	assert.equal(normal.meta.metaPath, a.slice(0, -6) + ".meta.json");
	assert.equal(normal.meta.metaStamp, sourceStamp(normal.meta.metaPath));
	assert.doesNotMatch(JSON.stringify(normal), /PRIVATE_DESCRIPTION/);

	// 独立打开同一子文件后，它应成为当前回放的首个来源
	const [direct] = loadClaudeSession(home, sessionId + "~" + first, a);
	assert.equal(direct.role, "standalone");
	assert.equal(direct.label, "A");
	assert.equal(direct.thread, first);
	assert.ok(!("agent" in direct));
	assert.equal(direct.meta?.toolUseId, "x");
	assert.deepEqual(direct.meta, normal.meta);
}

/**
 * 验证加载器如何处理派发冲突和损坏的子代理文件
 * @param t 测试资源
 */
function conflicts(t: TestContext): void {
	const { home, path, sub } = fixture(t);
	const load = loadClaudeSession.bind(null, home, sessionId, path);
	const a = child(sub, first);
	appendFileSync(path, call("x"));
	assert.equal(load().length, 1);

	// 派发元数据缺失时只允许单独打开子文件
	const [direct] = loadClaudeSession(home, sessionId + "~" + first, a);
	assert.equal(direct.role, "standalone");
	assert.equal(direct.meta, undefined);

	// 补齐元数据后逐一制造重复、错序和归属冲突，主会话仍应可读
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

	// 将文件内的代理 ID 改为另一个代理，随主会话加载时跳过，单独打开时报告错误
	writeFileSync(a, JSON.stringify({ type: "user", sessionId, agentId: second }) + "\n");
	assert.equal(load().length, 1);
	assert.throws(loadClaudeSession.bind(null, home, sessionId + "~" + first, a), /identity-conflict/);

	// 两个子文件声明同一个派发键时无法唯一确定跳转目标
	child(sub, first, "x");
	child(sub, second, "x");
	assert.equal(load().length, 1);
}

/**
 * 验证会话路径必须与目录枚举出的唯一来源一致
 * @param t 测试资源
 */
function paths(t: TestContext): void {
	const { home, path } = fixture(t);
	const other = join(home, "outside");
	mkdirSync(other);
	const external = join(other, sessionId + ".jsonl");
	writeFileSync(external, message + "\n");

	// 即使外部文件同名且能经项目目录联接访问，也不能将它作为会话来源
	const junction = join(home, "projects", "linked");
	symlinkSync(other, junction, process.platform === "win32" ? "junction" : "dir");
	assert.equal(scanClaude(home).length, 1);
	assert.throws(loadClaudeSession.bind(null, home, sessionId, external), ReadFailure);
	assert.throws(loadClaudeSession.bind(null, home, sessionId, join(junction, sessionId + ".jsonl")), ReadFailure);
	assert.throws(loadClaudeSession.bind(null, home, "../" + sessionId, path), ReadFailure);

	// 两个真实项目包含同名文件时，调用方提供路径也无法消除 ID 歧义
	const duplicate = join(home, "projects", "copy");
	mkdirSync(duplicate);
	writeFileSync(join(duplicate, sessionId + ".jsonl"), message + "\n");
	assert.throws(loadClaudeSession.bind(null, home, sessionId, path), ReadFailure);
}

/**
 * 验证子代理目录版本能反映候选文件的增删与元数据变化
 * @param t 测试资源
 */
function changes(t: TestContext): void {
	const { home, path, sub } = fixture(t);
	const empty = childStamp(path);
	assert.ok(empty);

	// 无关文件不影响版本，新增子代理文件才应触发变化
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

	// 将真实目录替换为指向原目录的联接，确认缓存不会继续沿用其版本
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
