/** 合成的时间轴回放样本，摘要写在边界之后，记录时刻却更早 */
export const compactionSession = "123e4567-e89b-42d3-a456-426614174038";

/** 通过真实插件入口检查摘要、保留消息、未保留的中间记录和不完整引用 */
export function compactionLog() {
	const records = [
		{ type: "user", uuid: "u1", cwd: "D:\\demo", message: { content: "检查菜单关闭行为" } },
		{ type: "assistant", uuid: "a1", message: { id: "m1", stop_reason: "end_turn",
			usage: { input_tokens: 13_000, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, output_tokens: 120,
				context_window: 200_000 }, content: [{ type: "text", text: "已确认外层容器重复响应" }] } },
		{ type: "user", uuid: "u2", message: { content: "保留键盘操作" } },
		{ type: "system", uuid: "boundary", subtype: "compact_boundary", compactMetadata: {
			preTokens: 192_000, postTokens: 48_000, durationMs: 1_200, trigger: "auto", contextWindow: 200_000,
			preservedMessages: { uuids: ["u1", "u2", "unknown"] }, preservedSegment: { anchorUuid: "summary" }
		} },
		{ type: "queue-operation", operation: "dequeue" },
		{ type: "user", uuid: "summary", timestamp: "2026-01-02T03:04:02.500Z", isCompactSummary: true,
			message: { content: "已经定位重复点击。\n下一步检查焦点。\napi_key=sample-secret-value" } },
		{ type: "assistant", uuid: "a2", message: { id: "m2", stop_reason: "end_turn",
			usage: { input_tokens: 48_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20,
				context_window: 200_000 }, content: [{ type: "text", text: "已验证回归用例" }] } }
	];
	return records.map((row, i) => JSON.stringify({ sessionId: compactionSession, timestamp: "2026-01-02T03:04:0" + i + "Z", ...row })).join("\n") + "\n";
}
