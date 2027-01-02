import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { IEntity, IMessageRef, IPlugin, ITraceBatch, TDisplayText } from "@agent-insights/sdk";
import { readPlugin } from "@agent-insights/testing";
import { TraceStage } from "../../packages/engine/staging.js";
import { createPluginContext } from "../../packages/engine/roots.js";

/**
 * 读取一个必须存在的入口，保留宿主的证据、归属和完整性校验
 * @param plugin 本次验证的来源
 * @param root 合成材料的默认目录
 * @param entryId 指定入口，缺省采用来源的首选项
 */
export async function readSource(plugin: IPlugin, root: string, entryId?: string) {
	const result = await readPlugin(plugin, root, { entryId });
	assert.ok(result.trace, "测试样本必须包含可打开的入口");
	return { ...result, trace: result.trace };
}

/**
 * 为需要监听图片登记和交付过程的测试绑定真实只读根
 * @param t 用例结束时关闭本次任务的读取服务
 * @param plugin 声明数据根的插件
 * @param root 合成材料的默认目录
 */
export function sourceContext(t: TestContext, plugin: IPlugin, root: string) {
	const task = createPluginContext(plugin, root, {}, new AbortController().signal);
	t.after(task.close);
	return task.ctx;
}

/**
 * 按固定中文词典核对原有标题与诊断，原文保持不变
 * @param plugin 本条消息所属来源
 * @param label 标准原文、标题或诊断消息
 */
export function caption(plugin: IPlugin, label?: TDisplayText | IMessageRef): string {
	if (!label) return "";
	if ("raw" in label) return label.raw;
	const { key, args } = "message" in label ? label.message : label;
	const entry = plugin.messages?.[key];
	const template = entry?.translations?.zh ?? entry?.defaultMessage;
	assert.equal(typeof template, "string", key);
	return String(template).replace(/\{(\w+)\}/g, (_, name: string) => {
		const value = args?.[name];
		return typeof value === "object" && !Array.isArray(value) ? caption(plugin, value) : String(value ?? "");
	});
}

/**
 * 按归属查找预览，覆盖活动说明和唯一结果的摘要
 * @param row 待验证的标准活动
 */
export function previews(row?: IEntity) {
	const summaries = row?.annotations ?? row?.facts?.flatMap(f => "result" in f ? f.result?.summaries ?? [] : []);
	return summaries?.map(({ message, primary }) => ({ ...message, ...(primary !== undefined && { primary }) }));
}

/**
 * 在宿主的标准批次校验器中核对合成协议样本的身份、关系和计量
 * @param plugin 提供词典与贡献项的来源
 * @param batch 已按协议确定事实的活动
 */
export function checkBatch(plugin: IPlugin, batch: ITraceBatch) {
	const stage = new TraceStage(plugin, new AbortController().signal);
	stage.append(JSON.parse(JSON.stringify(batch)));
	stage.finish();
}

/**
 * 在临时根上验证需要访问编辑状态或只读数据库的协议步骤
 * @param plugin 声明授权范围的来源
 * @param root 已写入合成资料的根目录
 * @param run 使用根内只读服务的操作
 */
export async function withSourceRoot<T>(plugin: IPlugin, root: string, run: (ctx: import("@agent-insights/sdk").IPluginContext) => Promise<T>) {
	const task = createPluginContext(plugin, root, {}, new AbortController().signal);
	try {
		return await run(task.ctx);
	} finally {
		task.close();
	}
}
