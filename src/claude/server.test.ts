import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "../web/server/index.js";
import type { IChangeResult, TDirectory, ILoaded, ISearchResult } from "../web/protocol.js";
import type { TDisplayLine } from "../shared/replay.js";
import { sampleClaude } from "./fixture.js";

/**
 * 通过 HTTP 接口验证跨产品快照隔离、分块定位和子代理更新
 * @param t 管理测试服务和合成文件的上下文
 */
async function api(t: TestContext): Promise<void> {
	const id = "11111111-1111-4111-8111-111111111111";
	const home = mkdtempSync(join(tmpdir(), "insights-dual-"));
	const server = createApp(home, home);

	/** 停止服务后清理本用例生成的目录 */
	async function cleanup(): Promise<void> {
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		}
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);

	// 在两个产品中使用相同的会话 UUID，检查后续请求是否仍按产品区分来源
	const sub = sampleClaude(home, id);
	mkdirSync(join(home, "sessions"));
	writeFileSync(join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + ".jsonl"), [
		JSON.stringify({ type: "session_meta", payload: { id } }),
		JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "first" } }),
	].join("\n") + "\n");
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const base = "http://127.0.0.1:" + address.port;
	const root = "/api/claude/sessions";
	const path = root + "/" + id;
	const codex = "/api/sessions/" + id;

	/**
	 * 请求本地测试接口并解析已核对状态码的 JSON 响应
	 * @param route 相对于测试服务器根地址的接口路径，如 `/api/claude/sessions`
	 * @param status 预期的 HTTP 状态码
	 */
	async function read<T>(route: string, status = 200): Promise<T> {
		const response = await fetch(base + route, { headers: { "X-Agent-Insights": "1" } });
		const body = await response.text();
		assert.equal(response.status, status, route);

		// 所有响应都不得包含原始记录中的私密标记
		assert.doesNotMatch(body, /HIDDEN_/);
		return JSON.parse(body);
	}

	// 目录只公开分支 ID，省略产品标记、文件路径和 Codex 当前线程
	const directory = await read<TDirectory<"claude">>(root);
	assert.equal(directory.degraded, false);
	assert.ok(!("current" in directory));
	assert.equal(directory.items[0]?.name, "核对工具");
	assert.equal(directory.items[0].client, "UED");
	assert.deepEqual(directory.items[0].branches, [id]);
	assert.ok(!("provider" in directory) && !("provider" in directory.items[0]));

	// 主会话的唯一文件可以默认打开，显式空分支仍要求重新选择
	assert.deepEqual(await read(path + "?branch=", 409), { error: "choose-branch" });

	// 先后加载同名会话，确认 Claude Code 时间线按调用 ID 关联乱序返回
	const other = await read<ILoaded>(codex);
	const data = await read<ILoaded>(path);
	assert.equal(data.replay.provider, "claude");
	assert.equal(data.replay.standaloneAgent, false);
	assert.equal(data.replay.rounds.length, 1);
	assert.equal(data.replay.rounds[0]?.entries[1]?.lines[1]?.line, 4);
	assert.equal(data.replay.rounds[0]?.entries[2]?.lines[1]?.line, 3);
	assert.equal(data.replay.rounds[0]?.entries[2]?.lines[0]?.raw, "");

	// 公开回放保留内容块下标，构造阶段的判别字段不进入响应
	const round = data.replay.rounds[0]!;
	const entry = round.entries[2]!;
	assert.equal(entry.lines[0]?.block, 2);
	assert.ok(!("role" in data.replay.files[0]!) && !("role" in round));
	assert.ok(!("origin" in entry) && !("sourceKind" in entry.lines[0]));

	// 按快照读取已遮盖的可见行，并拒绝隐藏行、非法路径和跨产品快照
	const query = "?snapshot=" + data.snapshot;
	const row = await read<TDisplayLine>(path + "/records/A/2" + query);
	assert.ok(row.masked);
	assert.ok(!("block" in row) && !("sourceKind" in row));
	assert.equal(JSON.parse(row.raw).message.content[2].id, "read-right");
	await read(path + "/records/A/5" + query, 404);
	await read(path + "/records/%2E%2E%2Fprojects/1" + query, 404);
	await read(path + "/records/A/2?snapshot=" + other.snapshot, 410);
	await read(codex + "/records/A/2" + query, 410);

	// 整行定位应命中两个调用，指定块号或调用 ID 时只命中相应条目
	const search = path + "/search" + query + "&q=";
	assert.deepEqual((await read<ISearchResult>(search + "A:2")).matches, { "A-2-1": 2, "A-2-2": 2 });
	for (const term of ["read-right", "A:2[2]", "L2[2]", "a ： L002[2]"]) {
		assert.deepEqual((await read<ISearchResult>(search + encodeURIComponent(term))).matches, { "A-2-2": 2 });
	}
	assert.deepEqual((await read<ISearchResult>(search + "HIDDEN_")).matches, {});

	// 显式的块号零、其他来源或不存在的行不能退回整行或普通文本匹配
	for (const term of ["A:2[0]", "W1:2", "L0"]) {
		assert.deepEqual((await read<ISearchResult>(search + term)).matches, {});
	}
	const check = path + "/changes" + query;
	assert.equal((await read<IChangeResult>(check)).changed, false);

	// 主文件没有写入，子代理文件与旁路元数据在首次读取后才产生
	mkdirSync(sub, { recursive: true });
	const child = { sessionId: id, agentId: "child", type: "user", isSidechain: true, message: { content: "子任务" } };
	writeFileSync(join(sub, "agent-child.jsonl"), JSON.stringify(child) + "\n");
	const meta = join(sub, "agent-child.meta.json");
	writeFileSync(meta, JSON.stringify({ toolUseId: "delegate" }));
	assert.equal((await read<IChangeResult>(check)).changed, true);
	const next = await read<ILoaded>(path);
	assert.equal(next.replay.files[1]?.label, "S1");
	assert.equal(next.replay.files[1]?.agent, "Agent · child");
	assert.equal(next.replay.rounds[0]?.entries.at(-1)?.peer, "child");

	// 刷新后的子代理以组合 ID 为分支，另用 parent 指向主会话
	const withAgent = await read<TDirectory<"claude">>(root);
	const childId = id + "~child";
	const agent = withAgent.items.find(item => item.id === childId);
	assert.ok(agent?.child);
	assert.equal(agent.parent, id);
	assert.equal(agent.client, "UED");
	assert.deepEqual(agent.branches, [childId]);
	assert.equal(agent.preferred, childId);

	// 子代理的文件不能用作主会话的候选
	await read(path + "?branch=" + childId, 404);

	// 独立打开子代理，核对来源数量并验证旧主会话快照失效
	const childPath = root + "/" + childId;
	const standalone = await read<ILoaded>(childPath + "?branch=" + childId);
	assert.equal(standalone.replay.standaloneAgent, true);
	assert.equal(standalone.replay.files.length, 1);
	assert.equal(standalone.replay.files[0]?.thread, "child");
	assert.ok(!("agent" in standalone.replay.files[0]));
	assert.equal(standalone.replay.rounds[0]?.entries[0]?.kind, "AgentTask");
	await read(path + "/records/A/2" + query, 410);

	// 只更新旁路元数据，独立快照应失效，主会话中的派发状态也应随之变化
	const changes = childPath + "/changes?snapshot=" + standalone.snapshot;
	assert.equal((await read<IChangeResult>(changes)).changed, false);
	writeFileSync(meta, JSON.stringify({ toolUseId: "delegate", stoppedByUser: true }));
	assert.equal((await read<IChangeResult>(changes)).changed, true);
	const last = await read<ILoaded>(path);
	assert.equal(last.replay.rounds[0]?.entries.at(-1)?.status, "子代理已被用户停止");

	// 另一项目出现同名主会话后，目录应保留条目并清空候选，空分支也应先报告无文件
	const copy = join(home, "projects", "copy");
	mkdirSync(copy);
	writeFileSync(join(copy, id + ".jsonl"), JSON.stringify({ type: "custom-title", sessionId: id, customTitle: "副本" }) + "\n");
	const refreshed = await read<TDirectory<"claude">>(root);
	const conflict = refreshed.items.find(item => item.id === id);
	assert.ok(conflict);
	assert.deepEqual(conflict.branches, []);
	assert.ok(!("preferred" in conflict));
	assert.deepEqual(await read(path + "?branch=", 404), { error: "not-found" });
	await read(path + "?branch=" + id, 404);
}

void test("Claude API 隔离同名 Codex 快照，按行与分块检索并发现延迟落盘的子代理", api);
