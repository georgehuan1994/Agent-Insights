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

	// 直接通过原生快照读取右侧的 ACP 通知、权限往返和文件批次，保持同一工具调用的证据唯一
	const nativeQs = "?snapshot=" + back.snapshot;
	assert.deepEqual(left.lines.filter(line => line.label.startsWith("UED 权限")).map(line => line.line), [4, 5]);
	const notification = await get<TDisplayLine>(native + "/records/W1/3" + nativeQs);
	const request = await get<TDisplayLine>(native + "/records/W1/4" + nativeQs);
	const response = await get<TDisplayLine>(native + "/records/W1/5" + nativeQs);
	assert.equal(JSON.parse(notification.raw).params.update.toolCallId, "read-left");
	assert.equal(JSON.parse(request.raw).params.toolCall.toolCallId, "read-left");
	assert.equal(JSON.parse(response.raw).result.outcome.outcome, "cancelled");
	const batches = left.lines.filter(line => line.location?.includes("batches[0]"));
	assert.equal(batches.length, 1);
	const batch = batches[0]!;
	const change = await get<TDisplayLine>(native + "/records/" + batch.source + "/" + batch.line + nativeQs);
	assert.equal(JSON.parse(change.raw).toolCallId, "read-left");

	// 原生内容块和独立窗口都应能返回外层宿主会话中的同一条工具调用
	const hostCall = "#/ued/sessions/claude~" + outer + "?at=W1%3A3";
	assert.equal(left.links?.find(link => link.href === hostCall)?.label, "查看 UED 诊断 · W1:3");
	assert.ok(left.links?.some(link => link.label === "权限 W1:4" && link.href.endsWith("?at=W1%3A4")));
	assert.ok(left.links?.some(link => link.label === "历史回放 W1:11" && link.href.endsWith("?at=W1%3A11")));
	assert.ok(left.links?.some(link => link.label === "文件批次 F1:2" && link.href === "#/ued/sessions/claude~" + inner + "?at=F1%3A2"));
	const byWindow = await get<ILoaded>(origin + "/" + window.id + "?branch=" + window.id);
	assert.ok(byWindow.replay.rounds.some((r) => r.entries.some((e) => e.links?.some((link) => link.href === hostCall))));

	// 即使追加的是未完成行，也要检测文件变化并使旧快照失效
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, false);
	appendFileSync(log, "unfinished");
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, true);
	const next = await get<ILoaded>(target);
	assert.notEqual(next.snapshot, snapshot);
	await get(target + "/records/W1/3" + qs, 410);

	// 模拟历史和窗口日志已清理但仍有按原生会话 ID 保存的文件批次
	sampleHost(home, inner, inner);
	writeFileSync(log, "");
	writeFileSync(join(home, "state.json"), "{}");
	const orphan = await get<ILoaded>(native);
	const edit = orphan.replay.rounds.flatMap(round => round.entries).find(item => item.key === "A-2-1");
	const tracking = "/ued/sessions/changes~" + inner;
	assert.ok(edit?.links?.some(link => link.href === "#" + tracking + "?at=F1%3A2"));
	const standalone = await get<ILoaded>("/api" + tracking);
	assert.equal(standalone.replay.rounds[0]?.entries[0]?.kind, "ued_change");
	const saved = await get<TDisplayLine>("/api" + tracking + "/records/F1/2?snapshot=" + standalone.snapshot);
	assert.equal(saved.location, "data.files[0].batches[0]");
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
		{ type: "session_meta", payload: { id: outer, source: "vscode", originator: "@agentclientprotocol/codex-acp" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "turn",
			item: { type: "AgentMessage", id: "msg", content: [{ type: "text", text: "你好" }] } } },
	];
	const content = rows.map((v) => JSON.stringify(v)).join("\n") + "\n";
	writeFileSync(raw, content);

	// 在宿主日志中把同一条消息拆成两帧，共用消息 ID
	const protocol = join(folder, "acpProtocol.log");
	const channel = "[00:12:01] [info] [renderer:3] [codex#abc] ";
	const prefix = channel + "← Notification 'session/update' params=";
	writeFileSync(protocol, ["你", "好"].map((text) => prefix + JSON.stringify({ sessionId: outer,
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
	const base = "http://127.0.0.1:" + address.port;
	const headers = { "X-Agent-Insights": "1" };

	/** 通过宿主会话直达链接读取 Codex 回放 */
	async function read(): Promise<ILoaded> {
		const r = await fetch(base + "/api/ued/sessions/codex~" + outer, { headers });
		assert.equal(r.status, 200);
		return r.json();
	}

	/** 查询当前 Codex 线程在原生目录中的来源标签 */
	async function client(): Promise<string | undefined> {
		const r = await fetch(base + "/api/sessions", { headers });
		assert.equal(r.status, 200);
		const directory: TDirectory<"codex"> = await r.json();
		return directory.items.find(item => item.id === outer)?.client;
	}

	// 直接打开仅见于日志的会话，等待首轮索引后核对两帧文本和原生消息
	const visible = (await read()).replay.rounds[0]?.entries[0];
	assert.equal(visible?.text, "你好");
	assert.equal(visible?.lines.length, 3);
	assert.match(visible?.note ?? "", /拼接文本/);

	// 返回 Codex 消息时沿用不带产品名的路由，定位到原生文件中的完整消息行
	assert.ok(visible?.links?.some((link) => link.href === "#/sessions/" + outer + "?at=A%3A3"));

	// 仅有宿主更新、加载旧会话、孤立响应或其他后端的新建记录，都不足以将通用 ACP 标成 UED
	const start = "→ Request 'session/new' (2) params={}";
	const result = `← Response 'session/new' (2) result={"sessionId":"${outer}"}`;
	const claude = channel.replace("codex", "claude-code");
	appendFileSync(protocol, [
		channel + `→ Request 'session/load' (1) params={"sessionId":"${outer}"}`,
		channel + "← Response 'session/load' (1) result={}",
		channel + result, claude + start, claude + result,
	].join("\n") + "\n");
	assert.equal(await client(), "Codex ACP");

	// 追加成对的新建往返后直接刷新原生目录，已有的桌面来源不受同一窗口的记录影响
	appendFileSync(protocol, channel + start + "\n" + channel + result + "\n");
	assert.equal(await client(), "UED");
	writeFileSync(raw, content.replace("@agentclientprotocol/codex-acp", ""));
	assert.equal(await client(), "UED");
	writeFileSync(raw, content.replace("@agentclientprotocol/codex-acp", "Codex Desktop"));
	assert.equal(await client(), "Codex Desktop");

	// 由桌面端创建的线程也可被 UED 接续，分块证据应挂在唯一的原生消息上
	const response = await fetch(base + "/api/sessions/" + outer, { headers });
	assert.equal(response.status, 200);
	const native: ILoaded = await response.json();
	const messages = native.replay.rounds.flatMap(round => round.entries).filter(item => item.kind === "AgentMessage");
	assert.equal(messages.length, 1);
	const message = messages[0]!;
	assert.deepEqual(message.lines.filter(line => line.source === "W1").map(line => line.line), [1, 2]);
	assert.ok(message.links?.some(link => link.label === "查看 UED 诊断 · W1:1"
		&& link.href === "#/ued/sessions/codex~" + outer + "?at=W1%3A1"));

	// 将文件首行改成另一会话的 ID，确认冲突时只保留两条宿主记录
	writeFileSync(raw, content.replace(outer, inner));
	const conflict = (await read()).replay.rounds[0]?.entries[0];
	assert.match(conflict?.note ?? "", /冲突/);
	assert.equal(conflict?.lines.length, 2);
}
test("UED 关联 Codex 分块消息，拒绝首行身份不符的原生文件", codex);
