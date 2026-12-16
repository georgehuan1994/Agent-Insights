import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sampleClaude } from "../claude/fixture.js";
import type { TDisplayLine } from "../shared/replay.js";
import type { IChangeResult, TDirectory, ILoaded, ISearchResult } from "../web/protocol.js";
import { createApp } from "../web/server/index.js";
import { sampleHost } from "./fixture.js";

/** 测试窗口中的宿主会话 ID */
const outer = "11111111-1111-4111-8111-111111111111";

/** 由 SDK 初始化映射到的原生会话 ID */
const inner = "22222222-2222-4222-8222-222222222222";

/**
 * 通过 HTTP 接口验证宿主、窗口和 Claude Code 回放间的关联与快照隔离
 * @param t 管理测试服务器和临时数据的上下文
 */
async function hostApi(t: TestContext): Promise<void> {
	// 在同一临时根目录生成可通过 SDK 会话 ID 互相核对的宿主和原生记录
	const home = mkdtempSync(join(tmpdir(), "insights-ued-"));
	const log = sampleHost(home, outer, inner);
	sampleClaude(home, inner);
	const server = createApp(home, home, home);

	/** 关闭测试服务器及其连接并删除临时数据 */
	async function cleanup(): Promise<void> {
		const done = once(server, "close");
		server.close();
		server.closeAllConnections();
		await done;
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);

	// 在本机的空闲端口启动测试服务
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const base = "http://127.0.0.1:" + address.port;

	/**
	 * 请求本地接口，校验状态码并解析 JSON 响应
	 * @param path 相对于测试服务地址的接口路径，如 `/api/ued/sessions/claude~11111111-1111-4111-8111-111111111111`
	 * @param status 预期状态码
	 */
	async function get<T>(path: string, status = 200): Promise<T> {
		const res = await fetch(base + path, { headers: { "X-Agent-Insights": "1" } });
		assert.equal(res.status, status, path);

		// 检查完整响应，确保配置、原始提问、工具参数和基线未发送给浏览器
		const body = await res.text();
		assert.doesNotMatch(body, /HIDDEN_/);
		return JSON.parse(body);
	}
	const origin = "/api/ued/sessions";
	const target = origin + "/claude~" + outer;
	const native = "/api/claude/sessions/" + inner;

	// 在目录中同时查找外层会话和独立窗口入口
	const list = await get<TDirectory<"ued">>(origin);
	assert.equal(list.degraded, false);
	assert.ok(!("current" in list));
	assert.ok(list.items.some((r) => r.id === "claude~" + outer && r.name.includes("变更调查")));
	const window = list.items.find((r) => r.child);
	assert.ok(window);
	assert.equal(window.cwd, "20261215T101500");
	assert.deepEqual(window.branches, [window.id]);
	assert.ok(!("kind" in window || "run" in window || "provider" in window));

	// 两个来源均已启用，使用真实存在的会话 ID 检查相似目录前缀仍被拒绝
	await get(origin + "-extra/claude~" + outer, 404);
	await get("/api/claude/sessions-extra/" + inner, 404);

	// 宿主会话只有一个分支，显式传空值需重新选择，关联的窗口键也不能代替会话键
	assert.deepEqual(await get(target + "?branch=", 409), { error: "choose-branch" });
	await get(target + "?branch=" + window.id, 404);

	// 从宿主入口区分实际工具失败、权限取消和历史展示的完成状态
	const { replay, snapshot } = await get<ILoaded>(target);
	assert.equal(replay.provider, "ued");
	const entries = replay.rounds.flatMap((r) => r.entries);

	// 目录键沿用原有的 thread 字段，内部来源和事件标识不进入 HTTP 响应
	assert.equal(replay.files.find((file) => file.label === "W1")?.thread, window.id);
	assert.equal(replay.files.find((file) => file.label === "F1")?.thread, "claude~" + outer);
	assert.ok(replay.files.every((file) => !("role" in file || "window" in file || "key" in file)));
	assert.ok(replay.rounds.every((round) => !("role" in round)));
	assert.ok(entries.every((item) => !("origin" in item) && item.lines.every((line) => !("sourceKind" in line))));

	// 分别检查工具调用、权限请求和历史回放的状态
	const call = entries.find((e) => e.key === "W1-3")!;
	assert.equal(call.status, "failed");
	assert.equal(entries.find((e) => e.key === "W1-4")?.status, "cancelled");
	assert.equal(entries.find((e) => e.key === "W1-11")?.status, "completed");
	assert.equal(replay.rounds.find((r) => r.kind === "load")?.entries.some((item) => item.key === "W1-11"), true);

	// 宿主调用应能跳到同一窗口行和 SDK 映射的原生内容块，定位参数只编码一次
	assert.ok(call.links?.some((link) => link.href === "#/ued/sessions/" + window.id + "?at=W1%3A3"));
	assert.ok(call.links?.some((link) => link.href === "#/claude/sessions/" + inner + "?at=A%3A2%5B1%5D"));

	// 核对原生内容块和保存批次，文件监听项不能冒充工具调用
	assert.match(call.note!, /SDK/);
	assert.ok(call.lines.some((ref) => ref.source?.startsWith("N") && ref.line === 2 && ref.block === 1));
	assert.ok(call.lines.some((ref) => ref.location?.includes("batches[0]")));
	assert.ok(entries.some((e) => e.kind === "ued_watch" && !e.links));

	// 只给调用附加对应的权限往返，排除同区间的用量通知
	assert.ok(!call.lines.some((ref) => ref.source === "W1" && ref.line === 6));
	assert.deepEqual(call.lines.filter((ref) => ref.label.startsWith("权限")).map((ref) => ref.line), [4, 5]);

	// 按快照读取已遮盖的协议帧，并通过更新行检索所属工具条目
	const qs = "?snapshot=" + snapshot;
	const frame = await get<TDisplayLine>(target + "/records/W1/3" + qs);
	assert.ok(frame.masked && frame.projected);
	assert.ok(!("sourceKind" in frame));
	assert.equal(JSON.parse(frame.raw).params.update.title, "Read left.ts");
	assert.equal((await get<ISearchResult>(target + "/search" + qs + "&q=W1:7")).matches[call.key], 7);

	// 拒绝跨会话快照、越界行号、伪造的来源路径和不存在的会话
	await get(native + "/records/W1/3" + qs, 410);
	await get(target + "/records/W1/1234" + qs, 404);
	await get(target + "/records/..%2Fstate.json/1" + qs, 404);
	await get(origin + "/claude~nope", 404);

	// 反向查看原生回放，附加宿主证据后仍需保留原生状态和调用数量
	const back = await get<ILoaded>(native);
	const items = back.replay.rounds.flatMap((r) => r.entries);
	assert.equal(items.filter((i) => i.key === "A-2-1").length, 1);
	const left = items.find((i) => i.key === "A-2-1")!;
	assert.ok(left.lines.some((l) => l.source === "W1" && l.line === 5));
	assert.ok(left.lines.some((l) => l.source === "W1" && l.line === 11));
	assert.equal(left.status, "已返回");
	assert.ok(!items.find((i) => i.key === "A-2-2")?.lines.some((l) => l.source));

	// 原生内容块和独立窗口都应能返回外层宿主会话中的同一条工具调用
	const hostCall = "#/ued/sessions/claude~" + outer + "?at=W1%3A3";
	assert.ok(left.links?.some((link) => link.href === hostCall));
	const byWindow = await get<ILoaded>(origin + "/" + window.id + "?branch=" + window.id);
	assert.ok(byWindow.replay.rounds.some((r) => r.entries.some((e) => e.links?.some((link) => link.href === hostCall))));

	// 即使追加的是未完成行，也要检测文件变化并使旧快照失效
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, false);
	appendFileSync(log, "unfinished");
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, true);
	const next = await get<ILoaded>(target);
	assert.notEqual(next.snapshot, snapshot);
	await get(target + "/records/W1/3" + qs, 410);
}
test("UED 宿主与 Claude 原生双向取证，回放、文件和追加请求保持隔离", hostApi);

/**
 * 验证宿主分块消息与 Codex 原生记录的关联及身份冲突处理
 * @param t 管理测试服务器和临时数据的上下文
 */
async function codex(t: TestContext): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "insights-ued-codex-"));
	const folder = join(home, "logs", "20261214T001200", "window-3");
	mkdirSync(folder, { recursive: true });
	mkdirSync(join(home, "sessions"));

	// 原生记录用一条完整的助手消息作为比对依据
	const raw = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + outer + ".jsonl");
	const rows = [
		{ type: "session_meta", payload: { id: outer } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "turn",
			item: { type: "AgentMessage", id: "msg", content: [{ type: "text", text: "你好" }] } } },
	];
	const content = rows.map((v) => JSON.stringify(v)).join("\n") + "\n";
	writeFileSync(raw, content);

	// 在宿主日志中把同一条消息拆成两帧，共用消息 ID
	const prefix = "[00:12:01] [info] [renderer:3] [codex#abc] ← Notification 'session/update' params=";
	writeFileSync(join(folder, "acpProtocol.log"), ["你", "好"].map((text) => prefix + JSON.stringify({ sessionId: outer,
		update: { sessionUpdate: "agent_message_chunk", messageId: "msg", content: { type: "text", text } } })).join("\n") + "\n");
	const server = createApp(home, undefined, home);

	/** 关闭测试服务器及其连接并删除临时数据 */
	async function cleanup(): Promise<void> {
		const done = once(server, "close");
		server.close();
		server.closeAllConnections();
		await done;
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);

	// 使用独立的本地端口，避免与其他用例共享服务器状态
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");

	/** 通过宿主会话直达链接读取 Codex 回放 */
	async function read(): Promise<ILoaded> {
		const r = await fetch("http://127.0.0.1:" + (address as {
			/** 测试服务器实际监听的本地端口号 */
			port: number
		}).port + "/api/ued/sessions/codex~" + outer,
			{ headers: { "X-Agent-Insights": "1" } });
		assert.equal(r.status, 200);
		return r.json();
	}

	// 直接打开仅见于日志的会话，等待首轮索引后核对两帧文本和原生消息
	const visible = (await read()).replay.rounds[0]?.entries[0];
	assert.equal(visible?.text, "你好");
	assert.equal(visible?.lines.length, 3);
	assert.match(visible?.note ?? "", /拼接文本/);

	// 返回 Codex 消息时沿用不带产品名的路由，定位到原生文件中的完整消息行
	assert.ok(visible?.links?.some((link) => link.href === "#/sessions/" + outer + "?at=A%3A3"));

	// 将文件首行改成另一会话的 ID，确认冲突时只保留两条宿主记录
	writeFileSync(raw, content.replace(outer, inner));
	const conflict = (await read()).replay.rounds[0]?.entries[0];
	assert.match(conflict?.note ?? "", /冲突/);
	assert.equal(conflict?.lines.length, 2);
}
test("UED 关联 Codex 分块消息，拒绝首行身份不符的原生文件", codex);
