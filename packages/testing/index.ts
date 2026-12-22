import type { IPlugin, ISessionDescriptor } from "@agent-insights/sdk";
import { context } from "../engine/resources.js";
import { emptyTrace, merge, validatePlugin, validateSessions, validateTrace } from "../engine/contract.js";

/**
 * 在临时数据根验证插件的发现、选择、解析与发布契约
 * @param plugin 仅依赖 SDK 的插件
 * @param root 合成测试材料的目录
 * @param entryId 指定入口键，省略时取第一个可用入口
 */
export async function readPlugin(plugin: IPlugin, root: string, entryId?: string) {
	validatePlugin(plugin);
	const sessions: ISessionDescriptor[] = [];
	const trace = emptyTrace();
	if (plugin.source) {
		for await (const s of plugin.source.discover(context(root))) sessions.push(s);
		validateSessions(sessions);
		const entry = sessions.flatMap(s => s.entries).find(e => !entryId || e.id === entryId);
		if (!entry && entryId) throw new Error("未找到入口");
		if (entry) for await (const batch of plugin.source.open(context(root), entry)) merge(trace, batch);
	}
	if (plugin.analyze) merge(trace, await plugin.analyze(trace));
	validateTrace(trace);
	return { sessions, trace };
}

export { validatePlugin, validateTrace, validateSessions, emptyTrace, merge, context };
