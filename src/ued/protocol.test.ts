import assert from "node:assert/strict";
import test from "node:test";
import { parseProtocol } from "./protocol.js";

const host = "[01:02:03.4] [info] [protocol:test] [claude-code#1] ";
const send = host + "→ ";
const receive = host + "← ";
const update = receive + `Notification 'session/update' params={"sessionId":"outer","update":{"sessionUpdate":"tool_call","toolCallId":"t"}}`;
const prompt = send + `Request 'session/prompt' (2) params={"sessionId":"outer"}`;
const end = receive + `Response 'session/prompt' (2) in 12ms result={"stopReason":"end_turn"}`;
const init = receive + `Notification '_claude/sdkMessage' params={"sessionId":"outer","message":{"type":"system","subtype":"init","session_id":"inner"}}`;

/** 物理位置独立于换行宽度、字符数和解析结果 */
function physicalRows(): void {
	const first = "\uFEFF" + send + `Notification 'UNKNOWN' [session=short] params={"text":"中文 params=结果"}\r\n`;
	const bad = receive + "Notification 'broken' params={\n\n";
	const last = receive + "<large frame 123456 bytes elided>\n";
	const rows = parseProtocol(first + bad + last + update + "\n");
	assert.equal(rows.length, 5);
	assert.equal(rows[0]?.method, "UNKNOWN");
	assert.equal(rows[0]?.session, undefined);
	assert.equal(rows[0]?.time, 3723400);
	assert.equal(rows[0]?.data.text, "中文 params=结果");
	assert.equal(rows[1]?.offset, Buffer.byteLength(first));
	assert.equal(rows[1]?.gap, "invalid");
	assert.equal(rows[2]?.type, "Gap");
	assert.equal(rows[3]?.gap, "elided");
	assert.equal(rows[4]?.line, 5);
	assert.equal(rows[4]?.offset, Buffer.byteLength(first + bad + last));
	assert.equal(rows[4]?.tool, "t");
	assert.deepEqual(parseProtocol(""), []);
}
test("parseProtocol 保留 UNKNOWN、缺口和 UTF-8 字节位置", physicalRows);

/** 同号反向权限不能抢走外层尚未完成的请求 */
function reverseRpc(): void {
	const request = receive + `Request 'session/request_permission' (2) params={"sessionId":"outer","toolCall":{"toolCallId":"t"},"options":[{"optionId":"once"}]}`;
	const decision = send + `Response 'session/prompt' (2) in ?ms result={"outcome":{"outcome":"selected","optionId":"once"}}`;
	const events = [prompt, request, decision.replace("once", "missing"), decision, update];
	assert.equal(parseProtocol(events.join("\n"))[4]?.phase, undefined);
	const rows = parseProtocol([...events, end.replace("session/prompt", "?")].join("\n"));
	assert.equal(rows[0]?.pair, 6);
	assert.equal(rows[1]?.pair, 4);
	assert.equal(rows[2]?.pair, undefined);
	assert.equal(rows[3]?.method, "session/request_permission");
	assert.equal(rows[3]?.originalMethod, "session/prompt");
	assert.equal(rows[3]?.tool, "t");
	assert.equal(rows[3]?.session, "outer");
	assert.equal(rows[4]?.phase, "prompt");
	assert.equal(rows[4]?.phaseCandidate, true);
	assert.equal(rows[5]?.originalMethod, "?");
	assert.equal(rows[5]?.phaseStart, 1);
	assert.equal(rows[5]?.duration, 12);
}
test("parseProtocol 双向同号 RPC 按应答结构配对，候选区间需收到完整响应", reverseRpc);

/** 同一个外层会话发生 SDK 切换后只影响当前连接后续证据 */
function scopedInit(): void {
	const rows = parseProtocol([prompt, init, update, init.replace("inner", "next"), update,
		update.replace("#1", "#2"), update.replace("outer", "other"), end,
		send + "Request 'initialize' (0) params={}", update].join("\n"));
	assert.equal(rows[0]?.inner, undefined);
	assert.equal(rows[2]?.inner, "inner");
	assert.equal(rows[2]?.innerLine, 2);
	assert.equal(rows[4]?.inner, "next");
	assert.equal(rows[5]?.inner, undefined);
	assert.equal(rows[5]?.phase, undefined);
	assert.equal(rows[6]?.inner, undefined);
	assert.equal(rows[7]?.innerLine, 4);
	assert.equal(rows[7]?.phaseStart, 1);
	assert.equal(rows[9]?.inner, undefined);
}
test("parseProtocol 按 channel、session 和 init 所在物理行隔离 SDK 映射", scopedInit);

/** 闭合前不能认定回填，重叠的交互不强制选择 */
function intervals(): void {
	const load = send + `Request 'session/load' (1) params={"sessionId":"outer"}`;
	const result = receive + "Response 'session/load' (1) result={}";
	const rows = parseProtocol([load, update, prompt, update, result, update, end, update,
		load.replace("/load", "/resume"), update, result.replace("/load", "/resume"),
		load, update, receive + "Response 'session/load' (1) ERROR error={}"].join("\n"));
	assert.equal(rows[1]?.phase, "load");
	assert.equal(rows[3]?.phase, "ambiguous");
	assert.equal(rows[3]?.phaseStart, undefined);
	assert.equal(rows[5]?.phaseStart, 3);
	assert.equal(rows[7]?.phase, undefined);
	assert.equal(rows[9]?.phase, "resume");
	assert.equal(rows[12]?.phase, undefined);
	assert.equal(rows[13]?.pair, 12);
	assert.equal(parseProtocol([load, load, result].join("\n"))[2]?.pair, undefined);
}
test("parseProtocol 区分 load、resume、重叠 prompt 和失败响应", intervals);

/** 创建结果回填外层会话，反向询问的响应与权限分开 */
function newSession(): void {
	const events = [send + "Request 'session/new' (1) params={}",
		receive + `Response 'session/new' (1) result={"sessionId":"outer"}`,
		receive + `Request 'elicitation/create' (1) params={"sessionId":"outer","toolCallId":"t"}`,
		send + `Response '?' (1) result={"action":"accept","content":{}}`];
	const rows = parseProtocol(events.join("\n").replaceAll("claude-code#", "codex#"));
	assert.equal(rows[0]?.session, "outer");
	assert.equal(rows[0]?.backend, "codex");
	assert.equal(rows[3]?.method, "elicitation/create");
	assert.equal(rows[3]?.session, "outer");
	assert.equal(rows[3]?.tool, "t");
}
test("parseProtocol 从 session/new 反填 ID 并分辨 elicitation/create", newSession);

/** 受限内容在返回结构前遮盖，未知但正常的字段仍可对照 */
function safeData(): void {
	const data = { env: { TEST: "private" }, authStatus: { account: "private" }, instructions: "private", content: [
		{ type: "text", text: "visible" }, { type: "audio", data: "private" }, { type: "image", data: "private" },
		{ type: "text", text: "<instructions source='test'>private" }, { nested: JSON.stringify({ password: "private" }) },
		{ role: "developer", content: "private" }, { blob: "private" }, { authorization: "private" },
	] };
	const rows = parseProtocol([receive + "Notification 'example' params=" + JSON.stringify(data),
		update.replace("tool_call", "agent_thought_chunk").replace('"t"', '"private"')].join("\n"));
	assert.equal(rows[0]?.masked, true);
	assert.equal(rows[1]?.masked, true);
	assert.deepEqual(rows[1]?.data.update, { sessionUpdate: "agent_thought_chunk" });
	assert.match(JSON.stringify(rows), /visible/);
	assert.doesNotMatch(JSON.stringify(rows), /private/);
}
test("parseProtocol 遮盖 ACP 思考、附件、开发者指令和凭据", safeData);
