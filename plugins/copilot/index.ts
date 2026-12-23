import pluginPackage from "./package.json" with { type: "json" };
import { translations } from "./translations.js";
import { definePlugin, type IEntryPoint, type IPluginContext, type ISessionDescriptor } from "@agent-insights/sdk";
import { caption } from "./caption.js";
import { open as openSdk, string } from "./events.js";
import { discoverLocal, openLocal } from "./local.js";
import { visible } from "./sdk-display.js";

/**
 * 按原始文件发现 SDK 与 VS Code 本地会话，同一份 SDK 日志只列一次
 * @param ctx 当前数据根的只读服务
 */
async function* discover(ctx: IPluginContext): AsyncGenerator<ISessionDescriptor> {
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

				// 派发给子代理的输入和改名只属于子流，用户插话也不能代替主线首问
				if (string(event?.agentId) || string(event?.data?.parentToolCallId)) continue;

				// 先检查完整文本，目录截断后的片段无法判断原值是否含有受保护字段
				if (event?.type === "session.title_changed") title = safeCaption(event.data?.title);
				if (event?.type === "user.message" && event.data?.delivery !== "steering") prompt ??= safeCaption(event.data?.content);
			}
		} catch {
			ctx.signal.throwIfAborted();
		}

		// 通用 SDK 生产者无法证明启动界面，只有显式标记才细分客户端
		const client = producer === "vscode-copilot-migration" ? "VS Code" : producer === "copilot-cli" ? "Copilot CLI" : "GitHub Copilot";
		yield { id, title: title ?? prompt ?? id, workspace, client, updatedAt: file.mtime,
			entries: verified ? [{ id, resource: file.key }] : [], notice: verified ? undefined : notice ?? "无法核验 Copilot 事件日志头" };
	}

	// 工作台本地聊天使用快照操作日志，不能按 SDK 事件解读
	yield* discoverLocal(ctx);
}

/**
 * 仅从可公开的 SDK 标题或首条提问生成目录名称
 * @param value 未截断的改名记录或用户正文
 */
function safeCaption(value: unknown) {
	const text = visible(value);
	return text === value ? caption(text) : undefined;
}

/**
 * 按发现时登记的资源路径选择回放格式
 * @param ctx 会话所在数据根的只读服务
 * @param entry 已核对的会话入口
 */
function open(ctx: IPluginContext, entry: IEntryPoint) {
	return entry.resource?.startsWith("session-state/") ? openSdk(ctx, entry) : openLocal(ctx, entry);
}

export default definePlugin({
	id: "copilot", name: "GitHub Copilot", apiVersion: 1, version: pluginPackage.version, source: { discover, open },
	translations,
	contributes: {
		fields: Object.entries({
			toolName: "工具名称", toolCallId: "工具调用 ID", model: "模型", turnId: "轮次 ID", requestId: "请求 ID",
			eventId: "事件 ID", endEventId: "结束事件 ID", agentId: "代理 ID", parentId: "父代理 ID",
			messageId: "消息 ID", apiCallId: "API 调用 ID", producer: "写入来源", toolId: "工具标识", roundId: "模型轮次 ID",
			responseKind: "响应类型", subAgentInvocationId: "子代理调用 ID", mode: "模式"
		}).map(([id, title]) => ({ id, title, type: "string", searchable: true })),
		columns: [{ id: "tool", title: "工具", field: "toolName" }],
		inspectors: [
			{ id: "source", title: "Copilot 标识", type: "properties",
				fields: ["eventId", "endEventId", "turnId", "toolCallId", "requestId", "agentId", "parentId", "messageId", "apiCallId"] },
			{ id: "local", title: "VS Code 工作台", type: "properties", fields: ["toolId", "responseKind", "roundId", "subAgentInvocationId"] },
		],
		metrics: [
			{ id: "tokens.input", title: "输入", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.output", title: "输出", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.cached", title: "缓存读取", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "copilot.contextOutput", title: "上下文输出", unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "copilot.lastOutput", title: "末次输出", unit: "token", mode: "gauge", aggregation: "last" },
		],
		tracks: [{ id: "output", title: "输出 Token", type: "counter", metric: "tokens.output" },
			{ id: "context", title: "上下文输出", type: "counter", metric: "copilot.contextOutput" }],
	},
});
