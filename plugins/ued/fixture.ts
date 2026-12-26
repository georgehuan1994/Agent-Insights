import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 创建包含会话历史、协议日志和文件变更的临时 UED 数据集
 * @param root 临时 UED 目录
 * @param outer 宿主记录及变更索引共用的外层会话 ID，如 `demo01`
 * @param inner SDK 初始化通知中与原生文件名对应的会话 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @returns 生成的窗口协议日志路径，相对临时目录为 `logs\20261215T101500\window-1\acpProtocol.log`
 */
export function sampleHost(root: string, outer: string, inner: string): string {
	const folder = join(root, "logs", "20261215T101500", "window-1");
	mkdirSync(folder, { recursive: true });
	const log = join(folder, "acpProtocol.log");

	// 会话可保留提问的公开部分，不带出凭据和无关配置
	const state = { entries: [{ sessionIdOnAgent: outer, title: "变更调查", firstPrompt: "核对配置 password=HIDDEN_PROMPT",
		cwd: "C:/test", agentId: "claude-code", lastUsedAt: Date.now() }] };
	writeFileSync(join(root, "state.json"), JSON.stringify({ "acp.sessionHistory": state, config: "HIDDEN_SETTINGS" }));

	// 为同一连接分别构造宿主发送和接收的帧头
	const prefix = "[10:15:12] [info] [renderer:1] [claude-code#demo] ";
	const send = prefix + "→ ";
	const receive = prefix + "← ";
	const common = { sessionId: outer };
	const toolCallId = "read-left";
	const notify = receive + "Notification 'session/update' params=";

	// 用同一个工具 ID 关联工具声明、权限请求和文件变更
	const call = notify + JSON.stringify({ ...common, update: { toolCallId, sessionUpdate: "tool_call",
		status: "pending", _meta: { claudeCode: { toolName: "Read" } }, title: "Read left.ts", rawInput: { password: "HIDDEN_ARG" } } });

	// 用 SDK 初始化通知建立外层会话与原生会话的映射
	const init = receive + "Notification '_claude/sdkMessage' params=" + JSON.stringify({
		...common, message: { session_id: inner, type: "system", subtype: "init" },
	});

	// 让双向请求使用相同编号，并在历史加载中再次出现同一工具调用
	writeFileSync(log, [
		send + "Request 'session/prompt' (1) params=" + JSON.stringify(common), init, call,
		receive + "Request 'session/request_permission' (1) params=" + JSON.stringify({ ...common, toolCall: { toolCallId } }),
		send + "Response 'session/prompt' (1) in 3ms result=" + JSON.stringify({ outcome: { outcome: "cancelled" } }),
		notify + JSON.stringify({ ...common, update: { sessionUpdate: "usage_update", used: 25 } }),
		notify + JSON.stringify({ ...common, update: { toolCallId, sessionUpdate: "tool_call_update", status: "failed" } }),
		receive + "Response '?' (1) in ?ms result=" + JSON.stringify({ stopReason: "end_turn" }),
		send + "Request 'session/load' (2) params=" + JSON.stringify(common), init, call.replace("pending", "completed"),
		receive + "Response 'session/load' (2) in 3ms result={}",
	].join("\n") + "\n");

	// 按外层会话摘要写入变更索引，同时保留工具创建和文件监听两类记录
	const scope = join(root, "session-changes", "test", "sessions");
	mkdirSync(scope, { recursive: true });
	const name = createHash("sha256").update(outer).digest("hex").slice(0, 32);
	const files = [{ origin: "agent", path: "left.ts", baseline: "mode=dev\npassword=HIDDEN_BASELINE", batchCount: 1, batches: [
		{ toolCallId, created: true, hunks: [] },
	] }, { origin: "watched", path: "other.ts", batchCount: 0, batches: [] }];
	writeFileSync(join(scope, name + ".json"), JSON.stringify({ data: { schemaVersion: 3, sessionId: outer, files } }));
	return log;
}
