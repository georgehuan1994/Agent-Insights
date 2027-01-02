import pluginPackage from "./package.json" with { type: "json" };
import { definePlugin, type IEntryPoint, type IPlugin, type IPluginContext } from "@agent-insights/sdk";
import { fields, inspectors } from "./activity.js";
import { complete } from "./semantics.js";
import { discover, readStreams } from "./streams.js";
import { dictionary } from "./translations.js";

/**
 * 在主流和全部子流完成配对后一次提交标准活动
 * @param ctx 当前授权目录
 * @param entry 主会话入口
 * @param id 用于扩展关系的插件标识
 */
async function* open(ctx: IPluginContext, entry: IEntryPoint, id: string) {
	const trace = await readStreams(ctx, entry);
	complete(trace, entry, id);
	yield JSON.parse(JSON.stringify(trace));
}

/** 官方来源和演示实例共用视图贡献项 */
const manifest = {
	name: "Claude Code", version: pluginPackage.version,
	provides: ["claude.session", "claude.message", "claude.tool", "claude.task"],
	contributes: {
		fields, inspectors,
		tracks: [{ id: "agents", type: "event", kind: "agent", label: { key: "subagentLog" } }],
		columns: [{ id: "model", label: { key: "model" }, field: "model" }],
		metrics: [
			{ id: "tokens.input", label: { key: "input" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.output", label: { key: "output" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.total", label: { key: "totalTokens" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.cached", label: { key: "cacheHits" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.created", label: { key: "cacheWrites" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "context.tokens", label: { key: "postCompactionReading" }, unit: "token", aggregation: "last", mode: "gauge" },
			{ id: "cost.usd", label: { key: "clientCostEstimate" }, unit: "USD", aggregation: "last", mode: "estimate" }
		]
	}
} satisfies Pick<IPlugin, "name" | "version" | "provides" | "contributes">;

/**
 * 以独立命名空间提供同一套 Claude Code 协议和词典
 * @param id 来源标识，缺省使用官方插件名
 */
export function createSource(id = "claude") {
	return definePlugin({
		...manifest, id, apiVersion: 2, roots: [], messages: dictionary(id).messages,
		source: { discover, open: (ctx, entry) => open(ctx, entry, id) },
	});
}

export default createSource();
