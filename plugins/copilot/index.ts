import pluginPackage from "./package.json" with { type: "json" };
import { localized, messages } from "./translations.js";
import { semantics } from "./semantics.js";
import { definePlugin, ContractError, type ITraceBatch, type IEntryPoint, type IPluginContext, type ISessionDescriptor } from "@agent-insights/sdk";
import { caption } from "./caption.js";
import { open as openSdk, string } from "./events.js";
import { discoverLocal, openLocal } from "./local.js";
import { visible } from "./sdk-display.js";

/**
 * 按原始文件发现 SDK 与 VS Code 本地会话，同一份 SDK 日志只列一次
 * @param ctx 当前数据根的只读服务
 */
async function* sessions(ctx: IPluginContext): AsyncGenerator<ISessionDescriptor> {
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
						notice = localized("notice", "sessionIdDiffersFromTheSdk");
						break;
					}
					verified = true;
					producer = string(event.data.producer);
					workspace = visible(event.data.context?.cwd);
				} else if (event?.type === "session.start") break;

				// 派发给子代理的输入和改名只属于子流，用户插话也不能代替主线首问
				if (string(event?.agentId) || string(event?.data?.parentToolCallId)) continue;

				// 先检查完整文本，目录截断后的片段无法判断原值是否含有受保护字段
				if (event?.type === "session.title_changed") title = caption(event.data?.title);
				if (event?.type === "user.message" && event.data?.delivery !== "steering") prompt ??= caption(event.data?.content);
			}
		} catch {
			ctx.signal.throwIfAborted();
		}

		// 通用 SDK 生产者无法证明启动界面，只有显式标记才细分客户端
		const client = producer === "vscode-copilot-migration" ? "VS Code" : producer === "copilot-cli" ? "Copilot CLI" : "GitHub Copilot";
		yield { id, label: { raw: title ?? prompt ?? id }, workspace, client, updatedAt: file.mtime,
			entries: verified ? [{ id, resource: file.key }] : [], ...(verified ? {} : notice ?? localized("notice", "unableToVerifyTheCopilotEvent")) };
	}

	// 工作台本地聊天使用快照操作日志，不能按 SDK 事件解读
	yield* discoverLocal(ctx);
}

/**
 * 按发现时登记的资源路径选择回放格式
 * @param ctx 会话所在数据根的只读服务
 * @param entry 已核对的会话入口
 */
async function* open(ctx: IPluginContext, entry: IEntryPoint): AsyncGenerator<ITraceBatch> {
	const root = entry.root && entry.root !== "default" ? ctx.root(entry.root) : ctx;
	if (!root) throw new ContractError("root.unavailable");
	const input = root === ctx ? ctx : { ...ctx, ...root };
	const sdk = entry.resource?.startsWith("session-state/") === true;
	const trace = sdk ? await openSdk(input, entry) : await openLocal(input, entry);
	ctx.signal.throwIfAborted();
	semantics(trace, entry, sdk);
	yield JSON.parse(JSON.stringify(trace));
}

/**
 * 逐根发现 CLI 和 VS Code 会话，独立安装时允许只绑定工作台目录
 * @param ctx 当前任务的授权目录
 */
async function* discover(ctx: IPluginContext): AsyncGenerator<ISessionDescriptor> {
	for (const id of ["default", "vscode"]) {
		const root = ctx.root(id);
		if (!root) continue;
		for await (const session of sessions({ ...ctx, ...root })) {
			for (const entry of session.entries) entry.root = id;
			yield JSON.parse(JSON.stringify(session));
		}
	}
}

export default definePlugin({
	apiVersion: 2, roots: [{ id: "vscode", required: false, purpose: { key: "vsCodeWorkbench" } }],
	provides: ["copilot.vscode.call", "copilot.vscode.card", "copilot.sdk.call", "copilot.sdk.event"],
	id: "copilot", name: "GitHub Copilot", version: pluginPackage.version, source: { discover, open },
	messages,
	contributes: {
		fields: Object.entries({
			toolName: "toolName", toolCallId: "toolCallId", model: "model", turnId: "turnId", requestId: "requestId",
			eventId: "eventId", endEventId: "endEventId", agentId: "agentId", parentId: "parentAgentId",
			messageId: "messageId", apiCallId: "apiCallId", producer: "producer", toolId: "toolId", roundId: "modelTurnId",
			responseKind: "responseType", subAgentInvocationId: "subagentCallId", mode: "mode"
		} as const).map(([id, title]) => ({ id, label: { key: title }, type: "string", searchable: true })),
		columns: [{ id: "tool", label: { key: "tool" }, field: "toolName" }],
		inspectors: [
			{ id: "source", label: { key: "copilotIds" }, type: "properties",
				fields: ["eventId", "endEventId", "turnId", "toolCallId", "requestId", "agentId", "parentId", "messageId", "apiCallId"] },
			{ id: "local", label: { key: "vsCodeWorkbench" }, type: "properties", fields: ["toolId", "responseKind", "roundId", "subAgentInvocationId"] },
		],
		metrics: [
			{ id: "tokens.input", label: { key: "input" }, unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.output", label: { key: "output" }, unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.total", label: { key: "totalTokens" }, unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "tokens.cached", label: { key: "cacheRead" }, unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "context.tokens", label: { key: "contextReading" }, unit: "token", mode: "gauge", aggregation: "last" },
			{ id: "copilot.contextOutput", label: { key: "contextOutput" }, unit: "token", mode: "delta", aggregation: "sum" },
			{ id: "copilot.lastOutput", label: { key: "finalOutput" }, unit: "token", mode: "gauge", aggregation: "last" },
			{ id: "copilot.turn.input", label: { key: "input" }, unit: "token", mode: "cumulative", aggregation: "last" },
			{ id: "copilot.turn.output", label: { key: "output" }, unit: "token", mode: "cumulative", aggregation: "last" },
			{ id: "copilot.turn.cached", label: { key: "cacheRead" }, unit: "token", mode: "cumulative", aggregation: "last" },
			{ id: "copilot.last.input", label: { key: "input" }, unit: "token", mode: "gauge", aggregation: "last" },
			{ id: "copilot.last.cached", label: { key: "cacheRead" }, unit: "token", mode: "gauge", aggregation: "last" },
		],
		tracks: [{ id: "output", label: { key: "outputTokens" }, type: "counter", metric: "tokens.output" },
			{ id: "context", label: { key: "contextOutput" }, type: "counter", metric: "copilot.contextOutput" }],
	},
});
