import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostDirectory, validId } from "./catalog.js";
import { identifier } from "./identifier.js";

/** 验证协议对象标识与目录中的单个会话 ID 各自的字符和长度限制 */
function idRules(): void {
	// 工具和消息 ID 可包含分隔符，目录索引不能把这些值当作单个会话 ID
	const compound = "call_demo01:part.2~a-b";
	assert.equal(identifier(compound), compound);
	assert.equal(validId(compound), false);

	// 两种标识分别保留 256 和 140 个字符的上限，超长时不截断
	const limit = "x".repeat(256);
	assert.equal(identifier(limit), limit);
	assert.equal(validId(limit.slice(0, 140)), true);
	assert.equal(validId(limit.slice(0, 141)), false);
	for (const invalid of [limit + "a", "", " a", "a/b", "a\nb", "〔内容已遮盖〕", 1, null]) {
		assert.equal(identifier(invalid), undefined);
	}
}
test("UED 关联标识和单个会话 ID 使用独立校验规则", idRules);

/** 验证宿主会话仅按最近活动时间降序排列，同一时间保留插入顺序 */
function activityOrder(): void {
	const home = mkdtempSync(join(tmpdir(), "insights-history-"));

	// 同时间的记录按打乱的 ID 顺序写入，中间插入时间更晚的会话
	const entries = [
		{ agentId: "codex", sessionIdOnAgent: "demo02", lastUsedAt: 100 },
		{ agentId: "codex", sessionIdOnAgent: "demo03", lastUsedAt: 200 },
		{ agentId: "codex", sessionIdOnAgent: "demo01", lastUsedAt: 100 },
		{ agentId: "codex", sessionIdOnAgent: "demo04", lastUsedAt: 100 },
	];
	writeFileSync(join(home, "state.json"), JSON.stringify({ "acp.sessionHistory": { entries } }));
	const directory = new HostDirectory(home);
	try {
		assert.deepEqual(directory.catalog().items.map((item) => item.id), ["codex~demo03", "codex~demo02", "codex~demo01", "codex~demo04"]);
	} finally {
		directory.close();
		rmSync(home, { recursive: true, force: true });
	}
}
test("UED 目录按最近活动时间降序，同时间保留插入顺序", activityOrder);

/** 验证待索引、空窗口和不可读窗口在目录刷新前后均可区分 */
async function windowStates(): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "insights-window-"));
	const run = "20260102T030405";
	const empty = "window~" + run + "~window-1";
	const failed = "window~" + run + "~window-2";

	// 两个窗口的日志都为空，第二个文件有额外的硬链接，读取时应被拒绝
	for (const name of ["window-1", "window-2"]) {
		const folder = join(home, "logs", run, name);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "acpProtocol.log"), "");
	}
	linkSync(join(home, "logs", run, "window-2", "acpProtocol.log"), join(home, "alias.log"));
	const directory = new HostDirectory(home);
	try {
		// 线程结果返回前，窗口已可打开但没有可用的会话列表
		const pending = directory.sources("ued:" + empty).logs[0];
		assert.equal(pending?.state, "pending");
		assert.ok(!("sessions" in pending));
		assert.ok(directory.catalog().items.every((item) => item.kind === "window" && item.run === run && item.name.includes("未索引")));

		// 只有成功索引的空窗口才携带空数组
		await directory.ready();
		const ready = directory.sources("ued:" + empty).logs[0];
		assert.equal(ready?.state, "ready");
		assert.deepEqual(ready.sessions, []);
		const unreadable = directory.sources("ued:" + failed).logs[0];
		assert.equal(unreadable?.state, "failed");
		assert.ok(!("sessions" in unreadable));

		// 改变状态文件触发刷新，复用未变化的日志时仍要保留失败状态
		writeFileSync(join(home, "state.json"), "{}");
		const rows = directory.catalog().items;
		assert.match(rows.find((item) => item.id === empty)!.name, /0 个会话/);
		assert.match(rows.find((item) => item.id === failed)!.name, /不可读/);
	} finally {
		directory.close();
		rmSync(home, { recursive: true, force: true });
	}
}
test("UED 窗口索引区分待处理、成功但为空和读取失败", windowStates);
