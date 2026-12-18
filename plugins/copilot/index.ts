import { definePlugin, type PluginContext, type SessionDescriptor } from "@agent-insights/sdk";
import { open, string } from "./events.js";

/**
 * 清理目录预览中的控制符，拒绝把带凭据的提问用作标题
 * @param value 用户提问或显式会话标题
 */
function caption(value: unknown) {
	const title = string(value)?.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title || /(?:api[_-]?key|password|access_token|authorization|cookie)["']?\s*[:=]|(?:sk|ghp|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}|PRIVATE KEY/i.test(title)) return;
	return title.length > 100 ? title.slice(0, 99) + "…" : title;
}

/**
 * 按 SDK 的实际会话目录列出日志，VS Code 和命令行续用同一份记录时只出现一次
 * @param ctx Copilot 配置根目录的只读服务
 */
async function* discover(ctx: PluginContext): AsyncGenerator<SessionDescriptor> {
	for await (const file of ctx.files.glob("session-state/*/events.jsonl")) {
		const id = file.key.split("/")[1]!;
		let title, prompt, workspace, producer, notice;
		let verified = false;
		try {
			// 目录只读有限前缀，大日志的最后一行可能被截断，完整性检查留到打开时
			const head = await ctx.files.text(file.key, 128 * 1024);
			for (const raw of head.split("\n")) {
				if (!raw.trim()) continue;
				const event = JSON.parse(raw);
				if (!verified) {
					if (event?.type !== "session.start") break;
					if (event.data?.sessionId !== id) {
						notice = "会话标识与 SDK 目录不符";
						break;
					}
					verified = true;
					producer = string(event.data.producer);
					workspace = string(event.data.context?.cwd);
				} else if (event?.type === "session.start") break;
				if (event?.type === "session.title_changed") title = caption(event.data?.title);
				if (event?.type === "user.message" && !event.agentId) prompt ??= caption(event.data?.content);
			}
		} catch {
			ctx.signal.throwIfAborted();
		}

		// 通用 SDK 生产者无法证明启动界面，只有显式标记才细分客户端
		const client = producer === "vscode-copilot-migration" ? "VS Code" : producer === "copilot-cli" ? "Copilot CLI" : "GitHub Copilot";
		yield { id, title: title ?? prompt ?? id, workspace, client, updatedAt: file.mtime,
			entries: verified ? [{ id, resource: file.key }] : [], notice: verified ? undefined : notice ?? "无法核验 Copilot 事件日志头" };
	}
}

export default definePlugin({
	id: "copilot", name: "GitHub Copilot", apiVersion: 1, version: "1.0.0", source: { discover, open },
	contributes: {
		fields: ["toolName", "toolCallId", "model", "turnId", "requestId", "eventId", "agentId", "producer"]
			.map(id => ({ id, title: id, type: "string", searchable: true })),
		columns: [{ id: "tool", title: "工具", field: "toolName" }],
		inspectors: [{ id: "source", title: "Copilot SDK", type: "properties", fields: ["eventId", "turnId", "toolCallId", "requestId", "agentId"] }],
		metrics: [
			{ id: "tokens.input", title: "输入", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.output", title: "输出", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.cached", title: "缓存读取", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "copilot.contextOutput", title: "上下文输出", unit: "token", mode: "delta", aggregation: "sum" },
		],
		tracks: [{ id: "output", title: "输出 Token", type: "counter", metric: "tokens.output" },
			{ id: "context", title: "上下文输出", type: "counter", metric: "copilot.contextOutput" }],
	},
});
