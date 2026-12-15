import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readClaudeCatalog } from "./catalog.js";

const main = "00000000-0000-0000-0000-000000000001";
const other = "00000000-0000-0000-0000-000000000002";
const agent = "a0123456789abcdef";

/**
 * 创建临时根目录，避免依赖本机用户数据
 * @param t 管理测试资源的上下文
 */
function fixture(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "insights-claude-list-"));
	/** 移除本测试的临时数据 */
	function cleanup(): void {
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	return home;
}

/**
 * 在指定项目下写入主流样本
 * @param home 临时根目录
 * @param sessionId 文件名与记录中的会话 ID
 * @param rows 不含换行符的事件对象
 * @param project 项目目录
 */
function save(home: string, sessionId: string, rows: object[], project = "E--work"): string {
	const dir = join(home, "projects", project);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, sessionId + ".jsonl");
	let content = "";
	for (const row of rows) content += JSON.stringify({ sessionId, ...row }) + "\n";
	writeFileSync(path, content);
	return path;
}

/**
 * 头部大图与尾部改名同时出现，按真实工作区分组并保持子流元数据边界
 * @param t 测试上下文
 */
function named(t: TestContext): void {
	const home = fixture(t);
	const path = save(home, main, [
		{ type: "queue-operation" },
		{ type: "user", cwd: "\\\\?\\E:\\work", origin: { kind: "human" }, message: { content: [
			{ type: "image", source: { data: "x".repeat(180000) } }, { type: "text", text: "原始提问" },
		] } },
		{ type: "custom-title", customTitle: "旧标题" },
		{ type: "assistant", cwd: "E:\\changed", message: { content: "y".repeat(800000) } },
		{ type: "custom-title", customTitle: "尾部\n改名" },
		{ type: "ai-title", aiTitle: "自动生成" },
	]);
	const sub = join(home, "projects", "E--work", main, "subagents");
	mkdirSync(sub, { recursive: true });
	const base = join(sub, "agent-" + agent);
	writeFileSync(base + ".jsonl", "PRIVATE_CHILD");
	writeFileSync(base + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId: "dispatch", description: "PRIVATE_DETAIL" }));
	const second = save(home, other, [{ type: "ai-title", aiTitle: "自动命名" }], "E--other");
	utimesSync(second, 100, 100);
	utimesSync(path, 200, 200);
	utimesSync(base + ".jsonl", 150, 150);
	const { items, degraded } = readClaudeCatalog(home);
	assert.equal(degraded, false);
	assert.equal(items.length, 3);
	assert.equal(items[0]?.id, main);
	assert.equal(items[0]?.name, "尾部 改名");
	assert.equal(items[0]?.cwd, "E:\\work");
	assert.equal(items[0]?.updated, 200000);
	assert.equal(items[0]?.archived, false);
	assert.deepEqual(items[0]?.branches, [{ id: main, path }]);
	assert.equal(items[1]?.child, true);
	assert.equal(items[1]?.parent, main);
	assert.equal(items[1]?.id, main + "~" + agent);
	assert.equal(items[1]?.preferred, items[1]?.id);
	assert.equal(items[1]?.name, "Explore · abcdef");
	assert.equal(items[1]?.cwd, items[0]?.cwd);
	assert.equal(items[2]?.name, "自动命名");
	assert.doesNotMatch(JSON.stringify(items), /PRIVATE_/);
}

/**
 * 首问中的图像跨越采样边界，后续手动命名仍优先于末尾自动命名
 * @param t 测试上下文
 */
function large(t: TestContext): void {
	const home = fixture(t);
	save(home, main, [
		{ type: "user", cwd: "E:\\work", origin: { kind: "human" }, message: { content: [
			{ type: "image", source: { data: "x".repeat(240000) } }, { type: "text", text: "原始提问" },
		] } },
		{ type: "assistant", message: { content: "y".repeat(50000) } },
		{ type: "custom-title", customTitle: "手动命名" },
		{ type: "assistant", message: { content: "y".repeat(800000) } },
		{ type: "ai-title", aiTitle: "自动命名" },
	]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "手动命名");
}

/**
 * 首问过滤通知、工具回执和压缩摘要，阻断凭据与其他会话的标题
 * @param t 测试上下文
 */
function preview(t: TestContext): void {
	const home = fixture(t);
	const origin = { kind: "human" };
	save(home, main, [
		{ type: "user", origin: { kind: "task-notification" }, message: { content: "通知" } },
		{ type: "user", origin, isCompactSummary: true, message: { content: "摘要" } },
		{ type: "user", origin, message: { content: [{ type: "text", text: "回执" }, { type: "tool_result" }] } },
		{ type: "user", origin, message: { content: "<local-command-stdout>输出" } },
		{ type: "user", origin, message: { content: [{ type: "text", text: "首个  提问" }] } },
		{ type: "user", origin, message: { content: "新的问题" } },
		{ type: "custom-title", sessionId: other, customTitle: "外部标题" },
	]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "首个 提问");
	save(home, main, [
		{ type: "user", origin, message: { content: "password=PRIVATE" } },
		{ type: "ai-title", aiTitle: "<system-reminder>PRIVATE" },
		{ type: "custom-title", customTitle: "access_token=PRIVATE" },
	]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "Claude Code · " + main.slice(0, 8));
	save(home, main, [{ type: "user", turnOrigin: "human", message: { content: "长".repeat(140) } }]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "长".repeat(99) + "…");
}

/**
 * 空目录、任意文件和重复会话 ID 均不得变成可选的错误路径
 * @param t 测试上下文
 */
function duplicates(t: TestContext): void {
	const home = fixture(t);
	assert.deepEqual(readClaudeCatalog(home).items, []);
	save(home, "random", []);
	save(home, main, [{ type: "custom-title", customTitle: "候选一" }]);
	save(home, main, [{ type: "custom-title", customTitle: "候选二" }], "copy");
	const { items } = readClaudeCatalog(home);
	assert.equal(items.length, 1);
	assert.equal(items[0]?.preferred, undefined);
	assert.deepEqual(items[0]?.branches, []);
	assert.doesNotMatch(JSON.stringify(items), /候选/);
}

void test("readClaudeCatalog 从头尾提取 cwd 和重命名，按 mtime 排序并区分独立子代理", named);
void test("readClaudeCatalog 识别大图首问后的 custom-title 并优先于 ai-title", large);
void test("readClaudeCatalog 只提取首个 human 提问并屏蔽凭据", preview);
void test("readClaudeCatalog 在缺少目录或出现重复 UUID 时不猜测路径", duplicates);
