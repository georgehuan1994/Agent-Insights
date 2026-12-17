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
 * 创建独立的 Claude Code 测试目录并注册清理函数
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
 * 在指定项目中写入主会话样本并返回文件路径
 * @param home 临时根目录
 * @param sessionId 用作文件名主体和记录默认值的会话 ID，正常样本使用 UUID
 * @param rows 按写入顺序排列的事件对象
 * @param project `projects` 下的单层目录名，如 `D--demo`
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
 * 验证会话目录能提取最新标题、初始工作目录和子代理信息
 * @param t 测试上下文
 */
function named(t: TestContext): void {
	const home = fixture(t);

	// 用大图和长回复隔开首问和改名记录，使两者落在不同的采样区间
	const path = save(home, main, [
		{ type: "queue-operation" },
		{ type: "user", cwd: "\\\\?\\E:\\work", entrypoint: "universe-editor", origin: { kind: "human" }, message: { content: [
			{ type: "image", source: { data: "x".repeat(180000) } }, { type: "text", text: "原始提问" },
		] } },
		{ type: "custom-title", customTitle: "旧标题" },
		{ type: "assistant", cwd: "E:\\changed", message: { content: "y".repeat(800000) } },
		{ type: "custom-title", customTitle: "尾部\n改名", entrypoint: "cli" },
		{ type: "ai-title", aiTitle: "自动生成" },
	]);

	// 子代理正文和任务描述含有私密标记，目录只应使用类型名和主会话的工作目录
	const sub = join(home, "projects", "E--work", main, "subagents");
	mkdirSync(sub, { recursive: true });
	const base = join(sub, "agent-" + agent);
	writeFileSync(base + ".jsonl", "PRIVATE_CHILD");
	writeFileSync(base + ".meta.json", JSON.stringify({ agentType: "Explore", toolUseId: "dispatch", description: "PRIVATE_DETAIL" }));
	const second = save(home, other, [{ type: "ai-title", aiTitle: "自动命名" }], "E--other");

	// 固定三个文件的修改时间，使预期排列顺序与文件枚举顺序无关
	utimesSync(second, 100, 100);
	utimesSync(path, 200, 200);
	utimesSync(base + ".jsonl", 150, 150);
	const { provider, items, degraded } = readClaudeCatalog(home);
	assert.equal(provider, "claude");
	assert.equal(degraded, false);
	assert.equal(items.length, 3);
	assert.equal(items[0]?.provider, "claude");
	assert.equal(items[0]?.child, false);
	assert.ok(!("parent" in items[0]));
	assert.equal(items[0]?.id, main);
	assert.equal(items[0]?.name, "尾部 改名");
	assert.equal(items[0]?.cwd, "E:\\work");
	assert.equal(items[0]?.client, "UED");
	assert.equal(items[0]?.updated, 200000);
	assert.equal(items[0]?.archived, false);
	assert.deepEqual(items[0]?.branches, [{ kind: "file", id: main, path }]);
	assert.equal(items[1]?.child, true);
	assert.equal(items[1]?.parent, main);
	assert.equal(items[1]?.id, main + "~" + agent);
	assert.equal(items[1]?.preferred, items[1]?.id);
	assert.deepEqual(items[1]?.branches, [{ kind: "file", id: main + "~" + agent, path: base + ".jsonl" }]);
	assert.equal(items[1]?.name, "Explore · abcdef");
	assert.equal(items[1]?.cwd, items[0]?.cwd);
	assert.equal(items[1]?.client, "UED");
	assert.equal(items[2]?.name, "自动命名");
	assert.equal(items[2]?.client, undefined);
	assert.doesNotMatch(JSON.stringify(items), /PRIVATE_/);
}

/**
 * 验证客户端标记只取当前会话主线的首次有效声明
 * @param t 测试上下文
 */
function entrypoints(t: TestContext): void {
	const home = fixture(t);

	// 同一文件混入其他会话、子代理、旁支和后续客户端的事件
	for (const [entrypoint, expected] of [
		["cli", "Claude CLI"], ["sdk-cli", "Claude CLI"], ["sdk-ts", "Claude SDK"], ["sdk-py", "Claude SDK"],
		["claude-desktop", "Claude Desktop"], ["claude-desktop-3p", "Claude Desktop"], ["claude-vscode", "VS Code"],
	]) {
		save(home, main, [
			{ type: "user", sessionId: other, entrypoint: "universe-editor" },
			{ type: "assistant", agentId: agent, entrypoint: "universe-editor" },
			{ type: "user", isSidechain: true, entrypoint: "universe-editor" },
			{ type: "user", entrypoint },
			{ type: "assistant", entrypoint: "universe-editor" },
		]);
		assert.equal(readClaudeCatalog(home).items[0]?.client, expected);
	}

	// 未知入口不公开原始值，也不借用后续客户端或按 human 推断为 CLI
	save(home, main, [
		{ type: "user", entrypoint: "PRIVATE_CLIENT" },
		{ type: "assistant", entrypoint: "cli" },
	]);
	save(home, other, [{ type: "user", origin: { kind: "human" } }]);
	const { items } = readClaudeCatalog(home);
	assert.equal(items.length, 2);
	for (const item of items) assert.equal(item.client, undefined);
	assert.doesNotMatch(JSON.stringify(items), /PRIVATE_CLIENT/);
}

/**
 * 验证头部缺少来源时不会从尾部续接记录或异项目主会话猜测
 * @param t 测试上下文
 */
function missingClient(t: TestContext): void {
	const home = fixture(t);

	// 用超出采样上限的长回复隔开头部和尾部的接续事件
	save(home, main, [
		{ type: "user", cwd: "E:\\work" },
		{ type: "assistant", message: { content: "x".repeat(800000) } },
		{ type: "user", entrypoint: "cli" },
	]);
	save(home, other, [{ type: "user", entrypoint: "universe-editor" }], "copy");

	// 本项目仅有子代理文件，另一个项目恰好存在同名主文件
	const sub = join(home, "projects", "E--work", other, "subagents");
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(sub, "agent-" + agent + ".jsonl"), "");
	const { items } = readClaudeCatalog(home);
	assert.equal(items.length, 3);
	assert.equal(items.find(item => item.id === main)?.client, undefined);
	assert.equal(items.find(item => item.id === other)?.client, "UED");
	assert.equal(items.find(item => item.child)?.client, undefined);
}

/**
 * 验证跨块读取大图后仍优先采用用户自定义标题
 * @param t 测试上下文
 */
function large(t: TestContext): void {
	const home = fixture(t);

	// 让手动命名落在首问之后的下一块，并在文件末尾写入自动标题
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
 * 验证首问的筛选、敏感标题回退和长文本截断
 * @param t 测试上下文
 */
function preview(t: TestContext): void {
	const home = fixture(t);
	const origin = { kind: "human" };

	// 混入通知、摘要、工具回执和其他会话的标题，只有首个真人提问可用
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

	// 所有候选都命中遮盖规则时，目录应显示会话 ID 缩写
	save(home, main, [
		{ type: "user", origin, message: { content: "password=PRIVATE" } },
		{ type: "ai-title", aiTitle: "<system-reminder>PRIVATE" },
		{ type: "custom-title", customTitle: "access_token=PRIVATE" },
	]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "Claude Code · " + main.slice(0, 8));

	// 用旧版 turnOrigin 字段验证兼容性，省略号也计入长度上限
	save(home, main, [{ type: "user", turnOrigin: "human", message: { content: "长".repeat(140) } }]);
	assert.equal(readClaudeCatalog(home).items[0]?.name, "长".repeat(99) + "…");
}

/**
 * 验证空目录、非标准文件名和重复会话 ID 的处理
 * @param t 测试上下文
 */
function duplicates(t: TestContext): void {
	const home = fixture(t);
	assert.deepEqual(readClaudeCatalog(home).items, []);

	// 在两个项目中写入相同的会话 ID，预期仅保留一个无法选中分支的条目
	save(home, "random", []);
	save(home, main, [{ type: "custom-title", customTitle: "候选一", entrypoint: "cli" }]);
	save(home, main, [{ type: "custom-title", customTitle: "候选二", entrypoint: "universe-editor" }], "copy");
	const { items } = readClaudeCatalog(home);
	assert.equal(items.length, 1);
	assert.equal(items[0]?.preferred, undefined);
	assert.equal(items[0]?.client, undefined);
	assert.deepEqual(items[0]?.branches, []);
	assert.doesNotMatch(JSON.stringify(items), /候选/);

	// 子代理组合 ID 冲突时保留父项身份，但同样不能选中任何文件
	for (const project of ["E--work", "copy"]) {
		const sub = join(home, "projects", project, main, "subagents");
		mkdirSync(sub, { recursive: true });
		writeFileSync(join(sub, "agent-" + agent + ".jsonl"), "");
	}
	const child = readClaudeCatalog(home).items.find(item => item.child);
	assert.equal(child?.parent, main);
	assert.deepEqual(child.branches, []);
	assert.ok(!("preferred" in child));
}

void test("readClaudeCatalog 从头尾提取 cwd 和重命名，按 mtime 排序并区分独立子代理", named);
void test("readClaudeCatalog 按主线首次入口区分客户端并隐藏未知标记", entrypoints);
void test("readClaudeCatalog 不从尾部续接或跨项目主会话推断来源", missingClient);
void test("readClaudeCatalog 识别大图首问后的 custom-title 并优先于 ai-title", large);
void test("readClaudeCatalog 只提取首个 human 提问并屏蔽凭据", preview);
void test("readClaudeCatalog 在缺少目录或出现重复 UUID 时不猜测路径", duplicates);
