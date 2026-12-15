import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sampleClaude } from "../claude/fixture.js";
import type { IRecordLine } from "../replay/model.js";
import type { IChangeResult, IDirectory, ILoaded, ISearchResult } from "../web/protocol.js";
import { createApp } from "../web/server.js";
import { sampleHost } from "./fixture.js";

const outer = "11111111-1111-4111-8111-111111111111";
const inner = "22222222-2222-4222-8222-222222222222";

/**
 * 用真实 HTTP 接口检验三类入口、作用域、快照隔离和晚到的追加
 * @param t 用于清理测试服务器与数据
 */
async function hostApi(t: TestContext): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "insights-ued-"));
	const log = sampleHost(home, outer, inner);
	sampleClaude(home, inner);
	const server = createApp(home, home, home);
	/** 清理独立测试资源 */
	async function cleanup(): Promise<void> {
		const done = once(server, "close");
		server.close();
		server.closeAllConnections();
		await done;
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const base = "http://127.0.0.1:" + address.port;
	/**
	 * 确认未把敏感字段、历史配置或原始基线复制给浏览器
	 * @param path 站内接口
	 * @param status 预期状态码
	 */
	async function get<T>(path: string, status = 200): Promise<T> {
		const res = await fetch(base + path, { headers: { "X-Agent-Insights": "1" } });
		assert.equal(res.status, status, path);
		const body = await res.text();
		assert.doesNotMatch(body, /HIDDEN_/);
		return JSON.parse(body);
	}
	const origin = "/api/ued/sessions";
	const target = origin + "/claude~" + outer;
	const native = "/api/claude/sessions/" + inner;
	const list = await get<IDirectory>(origin);
	assert.ok(list.items.some((r) => r.id === "claude~" + outer && r.name.includes("变更调查")));
	const window = list.items.find((r) => r.child);
	assert.ok(window);
	const { replay, snapshot } = await get<ILoaded>(target);
	assert.equal(replay.provider, "ued");
	const entries = replay.rounds.flatMap((r) => r.entries);
	const call = entries.find((e) => e.key === "W1-3")!;
	assert.equal(call.status, "failed");
	assert.equal(entries.find((e) => e.key === "W1-4")?.status, "cancelled");
	assert.equal(entries.find((e) => e.key === "W1-11")?.status, "completed");
	assert.equal(replay.rounds.find((r) => r.kind === "load")?.entries.some((item) => item.key === "W1-11"), true);
	assert.ok(call.links?.some((link) => link.href.includes(inner)));
	assert.match(call.note!, /SDK/);
	assert.ok(call.lines.some((ref) => ref.source?.startsWith("N") && ref.line === 2 && ref.block === 1));
	assert.ok(call.lines.some((ref) => ref.location?.includes("batches[0]")));
	assert.ok(entries.some((e) => e.kind === "ued_watch" && !e.links));
	assert.ok(!call.lines.some((ref) => ref.source === "W1" && ref.line === 6));
	assert.deepEqual(call.lines.filter((ref) => ref.label.startsWith("权限")).map((ref) => ref.line), [4, 5]);
	const qs = "?snapshot=" + snapshot;
	const frame = await get<IRecordLine>(target + "/records/W1/3" + qs);
	assert.ok(frame.masked && frame.projected);
	assert.equal(JSON.parse(frame.raw).params.update.title, "Read left.ts");
	assert.equal((await get<ISearchResult>(target + "/search" + qs + "&q=W1:7")).matches[call.key], 7);
	await get(native + "/records/W1/3" + qs, 410);
	await get(target + "/records/W1/1234" + qs, 404);
	await get(target + "/records/..%2Fstate.json/1" + qs, 404);
	await get(origin + "/claude~nope", 404);
	const back = await get<ILoaded>(native);
	const items = back.replay.rounds.flatMap((r) => r.entries);
	assert.equal(items.filter((i) => i.key === "A-2-1").length, 1);
	const left = items.find((i) => i.key === "A-2-1")!;
	assert.ok(left.lines.some((l) => l.source === "W1" && l.line === 5));
	assert.ok(left.lines.some((l) => l.source === "W1" && l.line === 11));
	assert.equal(left.status, "已返回");
	assert.ok(!items.find((i) => i.key === "A-2-2")?.lines.some((l) => l.source));
	const byWindow = await get<ILoaded>(origin + "/" + window.id);
	assert.ok(byWindow.replay.rounds.some((r) => r.entries.some((e) => e.links?.some((l) => l.href.includes(outer)))));
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, false);
	appendFileSync(log, "unfinished");
	assert.equal((await get<IChangeResult>(target + "/changes" + qs)).changed, true);
	const next = await get<ILoaded>(target);
	assert.notEqual(next.snapshot, snapshot);
	await get(target + "/records/W1/3" + qs, 410);
}
test("UED 宿主与 Claude 原生双向取证，回放、文件和追加请求保持隔离", hostApi);

/**
 * Codex 窗口分块对应同一原生消息，首行冲突时保留协议但隔离后端
 * @param t 测试生命周期
 */
async function codex(t: TestContext): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "insights-ued-codex-"));
	const folder = join(home, "logs", "20261214T001200", "window-3");
	mkdirSync(folder, { recursive: true });
	mkdirSync(join(home, "sessions"));
	const raw = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + outer + ".jsonl");
	const rows = [
		{ type: "session_meta", payload: { id: outer } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "turn",
			item: { type: "AgentMessage", id: "msg", content: [{ type: "text", text: "你好" }] } } },
	];
	const content = rows.map((v) => JSON.stringify(v)).join("\n") + "\n";
	writeFileSync(raw, content);
	const prefix = "[00:12:01] [info] [renderer:3] [codex#abc] ← Notification 'session/update' params=";
	writeFileSync(join(folder, "acpProtocol.log"), ["你", "好"].map((text) => prefix + JSON.stringify({ sessionId: outer,
		update: { sessionUpdate: "agent_message_chunk", messageId: "msg", content: { type: "text", text } } })).join("\n") + "\n");
	const server = createApp(home, undefined, home);
	/** 释放服务和测试文件 */
	async function cleanup(): Promise<void> {
		const done = once(server, "close");
		server.close();
		server.closeAllConnections();
		await done;
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	/** 从纯日志深链打开，首屏等待该日志的索引 */
	async function read(): Promise<ILoaded> {
		const r = await fetch("http://127.0.0.1:" + (address as { port: number }).port + "/api/ued/sessions/codex~" + outer,
			{ headers: { "X-Agent-Insights": "1" } });
		assert.equal(r.status, 200);
		return r.json();
	}
	const visible = (await read()).replay.rounds[0]?.entries[0];
	assert.equal(visible?.text, "你好");
	assert.equal(visible?.lines.length, 3);
	assert.match(visible?.note ?? "", /拼接文本/);
	writeFileSync(raw, content.replace(outer, inner));
	const conflict = (await read()).replay.rounds[0]?.entries[0];
	assert.match(conflict?.note ?? "", /冲突/);
	assert.equal(conflict?.lines.length, 2);
}
test("UED 关联 Codex 分块消息，拒绝首行身份不符的原生文件", codex);
