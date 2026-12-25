import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

/**
 * 用独立临时根重放一组内存中的合成文件，解析失败时也释放原始材料
 * @param plugin 待验证的可信插件
 * @param files 以正斜线相对路径为键的 UTF-8 文本，如 `sessions/demo.jsonl`
 * @param entryId 合成材料中要打开的入口，省略时取首个可用入口
 */
export async function readPluginFiles(plugin: IPlugin, files: Readonly<Record<string, string>>, entryId?: string) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-fixture-"));
	try {
		// 只接受根内的普通相对路径，禁止绝对路径、父目录、驱动器和同名文件覆盖
		for (const [key, text] of Object.entries(files)) {
			if (/[\\:\0]/.test(key) || key.split("/").some(part => !part || part === "." || part === "..")) {
				throw new Error("合成文件需要根内相对路径");
			}
			const file = join(root, key);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text, { flag: "wx" });
		}

		// 保持真实的目录发现和证据定位，禁止用预制 trace 绕开来源解析
		return await readPlugin(plugin, root, entryId);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

export { validatePlugin, validateTrace, validateSessions, emptyTrace, merge, context };
