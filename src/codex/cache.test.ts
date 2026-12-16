import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TSelectedTarget } from "../shared/catalog.js";
import { ReplayCache } from "../web/server/cache.js";

const first = "00000000-0000-0000-0000-000000000001";
const second = "00000000-0000-0000-0000-000000000002";
const third = "00000000-0000-0000-0000-000000000003";
const fourth = "00000000-0000-0000-0000-000000000004";

/**
 * 创建隔离的会话目录和回放缓存
 * @param t 测试上下文
 * @returns 测试根目录与该目录下的回放缓存
 */
function fixture(t: TestContext): [string, ReplayCache] {
	const root = mkdtempSync(join(tmpdir(), "insights-cache-"));
	mkdirSync(join(root, "sessions"));
	const cache = new ReplayCache(root);

	/** 关闭缓存中的解析线程并删除本用例的临时目录 */
	async function dispose(): Promise<void> {
		await cache.close();
		rmSync(root, { recursive: true, force: true });
	}

	t.after(dispose);
	return [root, cache];
}

/** 缓存测试中可直接追加记录的 Codex 文件目标 */
type TSample = TSelectedTarget & {
	/** 样本所属产品 */
	provider: "codex";
};

/**
 * 写入包含工具调用、返回和私密字段的测试会话
 * @param home 隔离的测试目录
 * @param id 写入文件名和首行的逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @param branch 追加到文件名的物理分支 ID，如 `123e4567-e89b-12d3-a456-426614174001`，留空时沿用线程 ID
 * @returns 包含逻辑线程 ID 和已写入物理分支的加载目标
 */
function sample(home: string, id: string, branch = ""): TSample {
	const path = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + (branch ? "_" + branch : "") + ".jsonl");

	// 在首行、可见调用和隐藏的推理记录中分别放置可识别的私密标记
	const lines = [
		{ type: "session_meta", payload: { id, base_instructions: "hidden-header" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
		{ type: "response_item", payload: { type: "function_call", name: "tool", call_id: "xyz", arguments: "{}",
			encrypted_content: "hidden-value" } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "xyz", output: "测试 ReturnValue" } },
		{ type: "response_item", payload: { type: "reasoning", encrypted_content: "hidden-reasoning" } },
	];
	let raw = "";
	for (const line of lines) raw += JSON.stringify(line) + "\n";
	writeFileSync(path, raw);
	return { provider: "codex", id, branch: { kind: "file", id: branch || id, path } };
}

/**
 * 验证快照中的原文读取和搜索都受线程归属及可见范围限制
 * @param t 测试上下文
 */
async function records(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const target = sample(root, first);
	const { replay, snapshot } = await cache.load(target);

	// 初始回放中的行引用保留遮盖状态，完整返回内容需按行读取
	const call = replay.rounds[0]?.entries[1];
	assert.equal(call?.kind, "function_call");
	assert.equal(call.lines[0]?.raw, "");
	assert.equal(call.lines[1]?.raw, "");
	assert.equal(call.lines[0]?.masked, true);
	assert.equal(JSON.stringify(replay).includes("ReturnValue"), false);

	// 按行查询保留可见返回值，同时遮盖调用中的私密字段
	const covered = await cache.record(first, snapshot, "A", 3);
	assert.doesNotMatch(covered.raw, /hidden-value/);
	assert.equal(JSON.parse((await cache.record(first, snapshot, "A", 4)).raw).payload.output, "测试 ReturnValue");

	// 文本和行号都可定位到同一条调用的不同原始行
	assert.deepEqual(await cache.search(first, snapshot, "Hidden-"), {});
	assert.deepEqual(await cache.search(first, snapshot, "returnvalue"), { "A-3": 4 });
	assert.deepEqual(await cache.search(first, snapshot, " A：L4 "), { "A-3": 4 });
	assert.deepEqual(await cache.search(first, snapshot, "L3"), { "A-3": 3 });
	assert.deepEqual(await cache.search(first, snapshot, "S1:3"), {});

	// 拒绝查询隐藏行和无效来源，也拒绝跨线程使用当前快照
	await assert.rejects(cache.record(first, snapshot, "A", 1), /not-found/);
	await assert.rejects(cache.record(first, snapshot, "A", 5), /not-found/);
	await assert.rejects(cache.record(first, snapshot, "../A", 4), /not-found/);
	await assert.rejects(cache.record(second, snapshot, "A", 4), /expired/);
}

/**
 * 验证文件追加前后的快照更新和同线程分支隔离
 * @param t 测试上下文
 */
async function updating(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const target = sample(root, first);
	const other = sample(root, first, second);

	// 同一文件重复读取复用快照，同一线程的另一分支单独缓存
	const before = await cache.load(target);
	assert.equal((await cache.load(target)).snapshot, before.snapshot);
	const fork = await cache.load(other);
	assert.notEqual(fork.snapshot, before.snapshot);
	assert.equal(await cache.changes(first, before.snapshot), false);

	// 仅原分支检测到追加，旧快照尚不可见新行
	appendFileSync(target.branch.path, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t" } }) + "\n");
	assert.equal(await cache.changes(first, before.snapshot), true);
	assert.equal(await cache.changes(first, fork.snapshot), false);
	await assert.rejects(cache.record(first, before.snapshot, "A", 6), /not-found/);

	// 重新加载后替换对应分支的旧快照
	const after = await cache.load(target);
	assert.notEqual(before.snapshot, after.snapshot);
	await assert.rejects(cache.record(first, before.snapshot, "A", 4), /expired/);
	assert.equal((await cache.record(first, after.snapshot, "A", 6)).line, 6);
	assert.equal(await cache.changes(first, fork.snapshot), false);

	// 追加损坏的记录使刷新失败，上次成功的快照仍可用
	appendFileSync(target.branch.path, "INVALID_RECORD\n");
	await assert.rejects(cache.load(target), /invalid-source/);
	assert.equal((await cache.record(first, after.snapshot, "A", 6)).line, 6);
}

/**
 * 验证子代理快照的继承边界、行号定位和变更检测
 * @param t 测试上下文
 */
async function children(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const target = sample(root, first);
	appendFileSync(target.branch.path, JSON.stringify({ type: "event_msg", payload: {
		type: "item_completed", thread_id: first, turn_id: "t",
		item: { type: "SubAgentActivity", kind: "started", agent_thread_id: second },
	} }) + "\n");

	// 将继承轮次放在第 2 行，让子代理自己的轮次从第 3 行开始
	const child = sample(root, second).branch.path;
	writeFileSync(child, [
		JSON.stringify({ type: "session_meta", ordinal: 0,
			payload: { id: second, parent_thread_id: first, subagent_history_start_ordinal: 2 } }),
		JSON.stringify({ type: "event_msg", ordinal: 1, payload: { type: "task_started", turn_id: "inherited" } }),
		JSON.stringify({ type: "event_msg", ordinal: 2, payload: { type: "task_started", turn_id: "sub" } }),
	].join("\n") + "\n");

	// 父级活动可以访问，子文件只开放本地行并保留原始行号
	const { replay, snapshot } = await cache.load(target);
	assert.equal(replay.files[1]?.first, 3);
	assert.equal(replay.rounds[1]?.id, "sub");
	assert.equal((await cache.record(first, snapshot, "A", 6)).line, 6);
	await assert.rejects(cache.record(first, snapshot, "S1", 2), /not-found/);
	assert.deepEqual(await cache.search(first, snapshot, "S1:3"), { "S1-3": 3 });
	assert.equal(await cache.changes(first, snapshot), false);

	// 即使子文件只新增半行，元数据也足以触发变更提示
	appendFileSync(child, '{"ordinal":3');
	assert.equal(await cache.changes(first, snapshot), true);
}

/**
 * 验证取消共享解析中的单个请求只影响该请求
 * @param t 测试上下文
 */
async function cancellation(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const target = sample(root, first);

	// 两个请求同时等待同一文件，取消首个请求后另一个仍可完成
	const controller = new AbortController();
	const one = cache.load(target, controller.signal);
	const two = cache.load(target);
	controller.abort();
	await assert.rejects(one, /aborted/);
	assert.equal((await two).replay.rounds.length, 1);
	await assert.rejects(cache.load(target, controller.signal), /aborted/);

	// 单独取消另一份文件的唯一请求，再确认缓存关闭后拒绝新请求
	const single = new AbortController();
	const last = cache.load(sample(root, second), single.signal);
	single.abort();
	await assert.rejects(last, /aborted/);
	await cache.close();
	await assert.rejects(cache.load(target), /expired/);
}

/**
 * 验证缓存按最近使用顺序淘汰快照并拒绝已失效的标识
 * @param t 测试上下文
 */
async function limits(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const a = await cache.load(sample(root, first));
	const b = await cache.load(sample(root, second));
	await cache.load(sample(root, third));

	// 缓存满时访问首个快照，使第二个快照在下一次加载时被淘汰
	await cache.record(first, a.snapshot, "A", 3);
	await cache.load(sample(root, fourth));
	await assert.rejects(cache.changes(second, b.snapshot), /expired/);
	assert.equal(await cache.changes(first, a.snapshot), false);
}

test("ReplayCache 仅按授权快照检索已遮盖可见行与关联结果", records);
test("ReplayCache 文件更新替换旧快照，损坏文件不覆盖已读快照", updating);
test("ReplayCache 检查子代理变更且不保留继承前缀", children);
test("ReplayCache 取消单一请求不影响其他 Worker 使用者", cancellation);
test("ReplayCache 使用 LRU 淘汰旧快照并拒绝旧 ID", limits);
