import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ReplayCache } from "../web/cache.js";

const first = "00000000-0000-0000-0000-000000000001";
const second = "00000000-0000-0000-0000-000000000002";
const third = "00000000-0000-0000-0000-000000000003";
const fourth = "00000000-0000-0000-0000-000000000004";

/**
 * 每个用例使用独立临时目录和可释放的 Worker 缓存
 * @param t 当前用例
 */
function fixture(t: TestContext): [string, ReplayCache] {
	const root = mkdtempSync(join(tmpdir(), "insights-cache-"));
	mkdirSync(join(root, "sessions"));
	const cache = new ReplayCache(root);
	/** 仅清理本用例的临时文件和解析线程 */
	async function dispose(): Promise<void> {
		await cache.close();
		rmSync(root, { recursive: true, force: true });
	}
	t.after(dispose);
	return [root, cache];
}

/**
 * 使用真实行号和独立正文构造测试数据，避免读取本机 Codex
 * @param home 隔离的测试目录
 * @param id 逻辑线程 ID
 * @param branch 同一线程的另一份物理文件
 */
function sample(home: string, id: string, branch = ""): string {
	const path = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + (branch ? "_" + branch : "") + ".jsonl");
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
	return path;
}

/**
 * 检查跨线程、私密行与不可见内容无法通过记录或检索接口获取
 * @param t 当前用例
 */
async function records(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const path = sample(root, first);
	const { replay, snapshot } = await cache.load(first, path);
	const call = replay.rounds[0]?.entries[1];
	assert.equal(call?.kind, "function_call");
	assert.equal(call.lines[0]?.raw, "");
	assert.equal(call.lines[1]?.raw, "");
	assert.equal(call.lines[0]?.masked, true);
	assert.equal(JSON.stringify(replay).includes("ReturnValue"), false);
	const covered = await cache.record(first, snapshot, "A", 3);
	assert.doesNotMatch(covered.raw, /hidden-value/);
	assert.equal(JSON.parse((await cache.record(first, snapshot, "A", 4)).raw).payload.output, "测试 ReturnValue");
	assert.deepEqual(await cache.search(first, snapshot, "Hidden-"), {});
	assert.deepEqual(await cache.search(first, snapshot, "returnvalue"), { "A-3": 4 });
	assert.deepEqual(await cache.search(first, snapshot, " A：L4 "), { "A-3": 4 });
	assert.deepEqual(await cache.search(first, snapshot, "L3"), { "A-3": 3 });
	assert.deepEqual(await cache.search(first, snapshot, "S1:3"), {});
	await assert.rejects(cache.record(first, snapshot, "A", 1), /not-found/);
	await assert.rejects(cache.record(first, snapshot, "A", 5), /not-found/);
	await assert.rejects(cache.record(first, snapshot, "../A", 4), /not-found/);
	await assert.rejects(cache.record(second, snapshot, "A", 4), /expired/);
}

/**
 * 验证热读取、文件追加和不同分支的快照一致性
 * @param t 当前用例
 */
async function updating(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const path = sample(root, first);
	const other = sample(root, first, second);
	const before = await cache.load(first, path);
	assert.equal((await cache.load(first, path)).snapshot, before.snapshot);
	const fork = await cache.load(first, other);
	assert.notEqual(fork.snapshot, before.snapshot);
	assert.equal(await cache.changes(first, before.snapshot), false);
	appendFileSync(path, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t" } }) + "\n");
	assert.equal(await cache.changes(first, before.snapshot), true);
	assert.equal(await cache.changes(first, fork.snapshot), false);
	await assert.rejects(cache.record(first, before.snapshot, "A", 6), /not-found/);
	const after = await cache.load(first, path);
	assert.notEqual(before.snapshot, after.snapshot);
	await assert.rejects(cache.record(first, before.snapshot, "A", 4), /expired/);
	assert.equal((await cache.record(first, after.snapshot, "A", 6)).line, 6);
	assert.equal(await cache.changes(first, fork.snapshot), false);
	appendFileSync(path, "INVALID_RECORD\n");
	await assert.rejects(cache.load(first, path), /invalid-source/);
	assert.equal((await cache.record(first, after.snapshot, "A", 6)).line, 6);
}

/**
 * 校验逐个加载子文件不会遗漏父级条目或错误纳入历史前缀
 * @param t 当前用例
 */
async function children(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const path = sample(root, first);
	appendFileSync(path, JSON.stringify({ type: "event_msg", payload: {
		type: "item_completed", thread_id: first, turn_id: "t",
		item: { type: "SubAgentActivity", kind: "started", agent_thread_id: second },
	} }) + "\n");
	const child = sample(root, second);
	writeFileSync(child, [
		JSON.stringify({ type: "session_meta", ordinal: 0,
			payload: { id: second, parent_thread_id: first, subagent_history_start_ordinal: 2 } }),
		JSON.stringify({ type: "event_msg", ordinal: 1, payload: { type: "task_started", turn_id: "inherited" } }),
		JSON.stringify({ type: "event_msg", ordinal: 2, payload: { type: "task_started", turn_id: "sub" } }),
	].join("\n") + "\n");
	const { replay, snapshot } = await cache.load(first, path);
	assert.equal(replay.files[1]?.first, 3);
	assert.equal(replay.rounds[1]?.id, "sub");
	assert.equal((await cache.record(first, snapshot, "A", 6)).line, 6);
	await assert.rejects(cache.record(first, snapshot, "S1", 2), /not-found/);
	assert.deepEqual(await cache.search(first, snapshot, "S1:3"), { "S1-3": 3 });
	assert.equal(await cache.changes(first, snapshot), false);
	appendFileSync(child, '{"ordinal":3');
	assert.equal(await cache.changes(first, snapshot), true);
}

/**
 * 同时订阅一次解析，取消其中一个请求不影响另一个
 * @param t 当前用例
 */
async function cancellation(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const path = sample(root, first);
	const controller = new AbortController();
	const one = cache.load(first, path, controller.signal);
	const two = cache.load(first, path);
	controller.abort();
	await assert.rejects(one, /aborted/);
	assert.equal((await two).replay.rounds.length, 1);
	await assert.rejects(cache.load(first, path, controller.signal), /aborted/);
	const single = new AbortController();
	const last = cache.load(second, sample(root, second), single.signal);
	single.abort();
	await assert.rejects(last, /aborted/);
	await cache.close();
	await assert.rejects(cache.load(first, path), /expired/);
}

/**
 * 检查近期读过的原文会提升 LRU 优先级，并且失效 ID 不会指向新任务
 * @param t 当前用例
 */
async function limits(t: TestContext): Promise<void> {
	const [root, cache] = fixture(t);
	const a = await cache.load(first, sample(root, first));
	const b = await cache.load(second, sample(root, second));
	await cache.load(third, sample(root, third));
	await cache.record(first, a.snapshot, "A", 3);
	await cache.load(fourth, sample(root, fourth));
	await assert.rejects(cache.changes(second, b.snapshot), /expired/);
	assert.equal(await cache.changes(first, a.snapshot), false);
}

test("ReplayCache 仅按授权快照检索已遮盖可见行与关联结果", records);
test("ReplayCache 文件更新替换旧快照，损坏文件不覆盖已读快照", updating);
test("ReplayCache 检查子代理变更且不保留继承前缀", children);
test("ReplayCache 取消单一请求不影响其他 Worker 使用者", cancellation);
test("ReplayCache 使用 LRU 淘汰旧快照并拒绝旧 ID", limits);
