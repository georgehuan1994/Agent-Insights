import assert from "node:assert/strict";
import { test } from "node:test";
import { byActivity, type TClaudeSession, type TCodexSession } from "./catalog.js";

const main = "123e4567-e89b-12d3-a456-426614174000";

/** 核对 Codex 目录以活动时间为主，仅在时间相同时按逻辑线程 ID 排序 */
function threads(): void {
	const first: TCodexSession = {
		provider: "codex", id: main, name: "主线程", cwd: "", updated: 100, archived: false, child: false, branches: [],
	};
	const second = { ...first, id: "123e4567-e89b-12d3-a456-426614174001" };
	const latest = { ...first, id: "123e4567-e89b-12d3-a456-426614174002", updated: 200 };

	// 同一时刻的两项逆序插入，最近活动的线程使用最大的 ID
	assert.deepEqual([second, first, latest].sort(byActivity), [latest, first, second]);
	assert.equal(byActivity(first, first), 0);
}

/** 核对同一主会话下同时更新的 Claude Code 子代理按完整组合 ID 排序 */
function agents(): void {
	const first: TClaudeSession = {
		provider: "claude", id: main + "~demo01", name: "代理 B", cwd: "", updated: 100,
		archived: false, child: true, parent: main, branches: [],
	};
	const second = { ...first, id: main + "~demo02", name: "代理 A" };

	// 名称和插入顺序都与代理 ID 顺序相反
	assert.deepEqual([second, first].sort(byActivity), [first, second]);
}

test("Codex 原生目录按活动时间降序，同时间按逻辑线程 ID 升序", threads);
test("Claude Code 原生目录同时间按子代理组合 ID 升序", agents);
