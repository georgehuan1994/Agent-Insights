import assert from "node:assert/strict";
import test from "node:test";
import { parseProtocol } from "./protocol.js";

/** 测试窗口中 Claude Code 连接的固定日志头 */
const host = "[01:02:03.4] [info] [protocol:test] [claude-code#1] ";

/** 宿主发送协议帧的前缀 */
const send = host + "→ ";

/** 宿主接收协议帧的前缀 */
const receive = host + "← ";

/** 外层会话中的工具调用通知 */
const update = receive + `Notification 'session/update' params={"sessionId":"outer","update":{"sessionUpdate":"tool_call","toolCallId":"t"}}`;

/** 由宿主发起的提问请求 */
const prompt = send + `Request 'session/prompt' (2) params={"sessionId":"outer"}`;

/** 结束提问区间的正常响应 */
const end = receive + `Response 'session/prompt' (2) in 12ms result={"stopReason":"end_turn"}`;

/** 为外层会话声明内层会话 ID 的 SDK 初始化通知 */
const init = receive + `Notification '_claude/sdkMessage' params={"sessionId":"outer","message":{"type":"system","subtype":"init","session_id":"inner"}}`;

/** 验证协议解析保留每条记录的物理行号和 UTF-8 字节偏移 */
function physicalRows(): void {
	// 组合字节顺序标记、多字节字符和不同换行符，使字符下标与字节位置不同
	const first = "\uFEFF" + send + `Notification 'UNKNOWN' [session=short] params={"text":"中文 params=结果"}\r\n`;
	const bad = receive + "Notification 'broken' params={\n\n";
	const last = receive + "<large frame 123456 bytes elided>\n";
	const rows = parseProtocol(first + bad + last + update + "\n");

	// 未知方法和正文中的字段名应保留，日志头的缩写不能代替完整会话 ID
	assert.equal(rows.length, 5);
	assert.equal(rows[0]?.type, "Notification");
	assert.equal(rows[0]?.method, "UNKNOWN");
	assert.equal(rows[0]?.session, undefined);
	assert.equal(rows[0]?.time, 3723400);
	assert.equal(rows[0]?.data.text, "中文 params=结果");

	// 损坏行、空行和被省略的大帧各占一个物理位置
	assert.equal(rows[1]?.offset, Buffer.byteLength(first));
	assert.equal(rows[1]?.type, "Gap");
	assert.equal(rows[1]?.gap, "invalid");
	assert.equal(rows[2]?.type, "Gap");
	assert.equal(rows[3]?.type, "Gap");
	assert.equal(rows[3]?.gap, "elided");
	assert.equal(rows[4]?.type, "Notification");
	assert.equal(rows[4]?.line, 5);
	assert.equal(rows[4]?.offset, Buffer.byteLength(first + bad + last));
	assert.equal(rows[4]?.tool, "t");
	assert.deepEqual(parseProtocol(""), []);
}
test("parseProtocol 保留 UNKNOWN、缺口和 UTF-8 字节位置", physicalRows);

/** 验证请求和响应的编号约束以及不同帧类别允许的正文字段 */
function frameKinds(): void {
	// 缺少编号的请求或响应、正文字段不符的帧均不能参加配对
	const rows = parseProtocol([prompt.replace(" (2)", ""), end.replace(" (2)", ""), prompt.replace("params=", "result="),
		end.replace("result=", "params="), update.replace("params=", "error="), update, update.replace(" params=", " (002) params=")].join("\n"));
	assert.deepEqual(rows.map((f) => f.type), ["Gap", "Gap", "Gap", "Gap", "Gap", "Notification", "Notification"]);
	assert.ok(rows.slice(0, 5).every((f) => f.type === "Gap" && f.gap === "invalid" && !("pair" in f)));

	// 通知无论是否带编号都能独立展示，保留编号的原始拼写
	assert.equal(rows[5]?.type, "Notification");
	assert.equal(rows[5].id, undefined);
	assert.equal(rows[6]?.type, "Notification");
	assert.equal(rows[6].id, "002");
}
test("parseProtocol 校验帧编号和正文字段，通知允许省略编号", frameKinds);

/** 验证正文顶层仍需是对象，嵌套字段无效时可继续查找其他工具标识 */
function payloadShape(): void {
	const prefix = receive + "Notification 'session/update' params=";
	const body = { update: [{ toolCallId: "other" }], toolCall: null, toolCallId: "call_demo01:part.2~a-b" };
	const rows = parseProtocol([null, [], body].map((value) => prefix + JSON.stringify(value)).join("\n"));

	// 前两帧保留为缺口，第三帧忽略数组和空值，按原有顺序回退到正文中的工具 ID
	assert.equal(rows[0]?.type, "Gap");
	assert.equal(rows[1]?.type, "Gap");
	assert.equal(rows[2]?.type, "Notification");
	assert.equal(rows[2].tool, body.toolCallId);
}
test("parseProtocol 区分无效正文和缺少可用嵌套字段的对象", payloadShape);

/** 验证双向同号请求的响应配对和标签校正 */
function reverseRpc(): void {
	// 让权限请求和提问请求共用编号，并将权限响应误标为提问响应
	const request = receive + `Request 'session/request_permission' (2) params={"sessionId":"outer","toolCall":{"toolCallId":"t"},"options":[{"optionId":"once"}]}`;
	const decision = send + `Response 'session/prompt' (2) in ?ms result={"outcome":{"outcome":"selected","optionId":"once"}}`;

	// 先发送不在选项中的选择，再发送有效选择，外层提问仍未闭合
	const events = [prompt, request, decision.replace("once", "missing"), decision, update];
	const pending = parseProtocol(events.join("\n"))[4];
	assert.equal(pending?.type, "Notification");
	assert.equal(pending.phase, undefined);

	// 补齐外层响应后才可确认提问区间，两个方向的请求各自配对
	const rows = parseProtocol([...events, end.replace("session/prompt", "?")].join("\n"));
	assert.equal(rows[0]?.type, "Request");
	assert.equal(rows[1]?.type, "Request");
	assert.equal(rows[2]?.type, "Response");
	assert.equal(rows[0]?.pair, 6);
	assert.equal(rows[1]?.pair, 4);
	assert.equal(rows[2]?.pair, undefined);

	// 校正方法时保留原始标签，并从请求补回工具和会话标识
	assert.equal(rows[3]?.type, "Response");
	assert.equal(rows[3]?.method, "session/request_permission");
	assert.equal(rows[3]?.originalMethod, "session/prompt");
	assert.equal(rows[3]?.tool, "t");
	assert.equal(rows[3]?.session, "outer");
	assert.equal(rows[4]?.type, "Notification");
	assert.equal(rows[4]?.phase, "prompt");
	assert.equal(rows[4]?.phaseCandidate, true);
	assert.equal(rows[5]?.type, "Response");
	assert.equal(rows[5]?.originalMethod, "?");
	assert.equal(rows[5]?.phaseStart, 1);
	assert.equal(rows[5]?.duration, 12);
}
test("parseProtocol 双向同号 RPC 按应答结构配对，候选区间需收到完整响应", reverseRpc);

/** 验证 SDK 会话映射按连接、外层会话和初始化位置隔离 */
function scopedInit(): void {
	// 在同一会话切换 SDK 标识，再插入其他连接、会话和重新初始化的帧
	const rows = parseProtocol([prompt, init, update, init.replace("inner", "next"), update,
		update.replace("#1", "#2"), update.replace("outer", "other"), end,
		send + "Request 'initialize' (0) params={}", update].join("\n"));

	// 初始化只影响同一连接和会话中此后出现的记录
	assert.ok(rows.every((row) => row.type !== "Gap"));
	assert.equal(rows[0]?.inner, undefined);
	assert.equal(rows[2]?.inner, "inner");
	assert.equal(rows[2]?.innerLine, 2);
	assert.equal(rows[4]?.inner, "next");
	assert.equal(rows[5]?.inner, undefined);
	assert.equal(rows[5]?.phase, undefined);
	assert.equal(rows[6]?.inner, undefined);
	assert.equal(rows[7]?.innerLine, 4);
	assert.equal(rows[7]?.phaseStart, 1);

	// 连接重置后不能继承旧的内层会话
	assert.equal(rows[9]?.inner, undefined);
}
test("parseProtocol 按 channel、session 和 init 所在物理行隔离 SDK 映射", scopedInit);

/** 验证会话阶段的划分和重叠区间的歧义标记 */
function intervals(): void {
	const load = send + `Request 'session/load' (1) params={"sessionId":"outer"}`;
	const result = receive + "Response 'session/load' (1) result={}";

	// 让历史加载与交互区间交叠，再分别模拟恢复连接和加载失败
	const rows = parseProtocol([load, update, prompt, update, result, update, end, update,
		load.replace("/load", "/resume"), update, result.replace("/load", "/resume"),
		load, update, receive + "Response 'session/load' (1) ERROR error={}"].join("\n"));

	// 重叠区域无法指定唯一请求，加载结束后只剩交互区间
	assert.ok(rows.every((row) => row.type !== "Gap"));
	assert.equal(rows[1]?.phase, "load");
	assert.equal(rows[3]?.phase, "ambiguous");
	assert.equal(rows[3]?.phaseStart, undefined);
	assert.equal(rows[5]?.phaseStart, 3);
	assert.equal(rows[7]?.phase, undefined);
	assert.equal(rows[9]?.phase, "resume");

	// 失败响应可以配对但不能建立加载区间，重复请求号也不能强行配对
	assert.equal(rows[12]?.phase, undefined);
	assert.equal(rows[13]?.type, "Response");
	assert.equal(rows[13]?.pair, 12);
	const duplicate = parseProtocol([load, load, result].join("\n"))[2];
	assert.equal(duplicate?.type, "Response");
	assert.equal(duplicate.pair, undefined);
}
test("parseProtocol 区分 load、resume、重叠 prompt 和失败响应", intervals);

/** 验证新建会话的 ID 回填和反向询问的响应识别 */
function newSession(): void {
	// 创建响应给出新会话 ID，随后由后端沿反方向发起同号询问
	const events = [send + "Request 'session/new' (1) params={}",
		receive + `Response 'session/new' (1) result={"sessionId":"outer"}`,
		receive + `Request 'elicitation/create' (1) params={"sessionId":"outer","toolCallId":"t"}`,
		send + `Response '?' (1) result={"action":"accept","content":{}}`];
	const rows = parseProtocol(events.join("\n").replaceAll("claude-code#", "codex#"));
	assert.equal(rows[0]?.type, "Request");
	assert.equal(rows[0]?.session, "outer");
	assert.equal(rows[0]?.backend, "codex");

	// 根据返回的操作识别询问响应，并补齐会话和工具标识
	assert.equal(rows[3]?.type, "Response");
	assert.equal(rows[3]?.method, "elicitation/create");
	assert.equal(rows[3]?.session, "outer");
	assert.equal(rows[3]?.tool, "t");
}
test("parseProtocol 从 session/new 反填 ID 并分辨 elicitation/create", newSession);

/** 在同一帧中混合敏感值和可读内容，验证独立替换和字段位置 */
function safeData(): void {
	const data = {
		env: { TEST: "demo", API_KEY: "HIDDEN_ENV" }, headers: { Accept: "text/plain", Authorization: "Bearer HIDDEN_AUTH" },
		authStatus: { account: "demo" }, instructions: "普通说明", nextPageToken: "page-2", signature: "signed", blob: "版本说明",
		content: [
			{ type: "text", text: "A".repeat(310) }, { type: "audio", data: "HIDDEN_AUDIO" }, { type: "image", data: "HIDDEN_IMAGE" },
			{ type: "text", text: "<instructions source='test'>可读说明" }, { nested: JSON.stringify({ password: "HIDDEN_KEY", name: "保留" }) },
			{ role: "developer", content: "开发者说明" }, { encrypted_content: "HIDDEN_PAYLOAD" },
			{ resource: { uri: "file:///sample.png", blob: "HIDDEN_BINARY" } }, { type: "redacted_thinking", text: "HIDDEN_CIPHER" },
		],
	};
	const thought = { sessionId: "outer", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "对比两个文件" } } };
	const rows = parseProtocol([receive + "Notification 'example' params=" + JSON.stringify(data),
		receive + "Notification 'session/update' params=" + JSON.stringify(thought)].join("\n"));
	assert.equal(rows[0]?.masked, true);
	assert.equal(rows[1]?.masked, false);
	assert.deepEqual(rows[1]?.data.update, thought.update);
	const result = rows[0]!.data;
	assert.deepEqual(result.env, { TEST: "demo", API_KEY: "〔内容已遮盖〕" });
	assert.equal((result.headers as typeof data.headers).Accept, "text/plain");
	assert.equal(result.nextPageToken, "page-2");
	assert.equal(result.signature, "signed");
	assert.equal(result.blob, "版本说明");
	assert.deepEqual(result.authStatus, data.authStatus);
	assert.equal(result.instructions, data.instructions);
	const content = result.content as typeof data.content;
	for (const index of [0, 3, 5]) assert.deepEqual(content[index], data.content[index]);
	assert.match(content[4]!.nested!, /保留/);
	assert.doesNotMatch(JSON.stringify(rows), /HIDDEN_/);
}
test("ACP 按值遮盖凭据，保留环境、请求头、分页标识、长文本和带角色的正文", safeData);
