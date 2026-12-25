import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { IPlugin } from "@agent-insights/sdk";
import { readPluginFiles, validateTrace } from "@agent-insights/testing";
import type { TTrace } from "../packages/engine/contract.js";
import { IndexStore, publish } from "../packages/engine/index-store.js";
import { onCleanup } from "./cli-server.js";

/**
 * 使用正式 SQLite 发布与分页检验插件输出，保留发布前的原始顺序供对照
 * @param t 负责关闭索引并清理临时目录的测试上下文
 * @param trace 待发布的完整合成追踪
 * @param pluginId 来源标识，替换此值可对照产品分支对同一输入的影响
 */
export async function publishFixture(t: TestContext, trace: TTrace, pluginId: string) {
	validateTrace(trace);
	const root = mkdtempSync(join(tmpdir(), "ainsights-m0-"));
	onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

	// 发布会按 sequence 原地排序，保留插件原始输出用于分辨哪一层发生变化
	const file = join(root, "snapshot.sqlite");
	publish(file, structuredClone(trace), pluginId);
	const store = new IndexStore(file);
	onCleanup(t, () => store.close());

	// 对小型反例读取完整列表，后续可显式缩小页长检查跨页配对
	const page = (q: string, offset = 0, limit = Math.max(1, trace.entities.length)) => store.page(q, offset, limit);
	const { items: rows, total } = await page("");
	assert.equal(total, trace.entities.length);
	assert.deepEqual(rows.map(row => [row.id, row.kind]), trace.entities.toSorted((a, b) => a.sequence - b.sequence).map(row => [row.id, row.kind]));
	return { rows, store, page };
}

/**
 * 从合成原生文件还原入口并发布，允许按 ID 对照插件事实、摘要和查询命中
 * @param t 测试上下文
 * @param plugin 使用真实解析入口的产品插件
 * @param files 完全合成的原生文件集合
 * @param entryId 多入口样本中要打开的分支
 */
export async function replayFixture(t: TestContext, plugin: IPlugin, files: Record<string, string>, entryId?: string) {
	const parsed = await readPluginFiles(plugin, files, entryId);
	assert.ok(parsed.sessions.some(session => session.entries.length), "合成来源必须能发现可打开入口");
	return { ...parsed, ...await publishFixture(t, parsed.trace, plugin.id) };
}
