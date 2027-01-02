import { pluginLabels, pluginTranslations, type ILocalizedMessage } from "@agent-insights/sdk";
export { localizePreview } from "@agent-insights/sdk";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };

/** 固定索引文本与随插件发布的消息定义 */
export const { translations, messages } = pluginTranslations("copilot", en, { zh, ja, ko }, {
	statusChange: ["before", "after"], relatedQuestion: ["summary"], relatedEdit: ["summary"],
	proposalInPreviousRequest: ["summary"], cardInNextRequest: ["summary"], requiresExecutionEvidence: ["summary"],
	missingStart: ["summary"], indexResponse: ["status"],
});

/**
 * 从同一份语义引用生成固定检索字段，用户切换语言只重新求值展示字段
 * @param key 已登记的局部模板名
 * @param args 未格式化的标量或技术标识
 */
export function indexed(key: keyof typeof translations, args: Record<string, string | number>) {
	return translations[key].zh.replace(/\{(\w+)\}/g, (_, name: string) => String(args[name]));
}

/** 固定来源的索引语言，工作台按显式消息键重新渲染 */
export const localized = pluginLabels(translations, "zh");

/**
 * 引用由客户端按显示语言格式化的 Copilot 工具消息
 * @param key 插件词典键，语言包使用 `plugin.copilot.` 前缀
 * @param args 经过校验的工具读数或范围
 */
export function phrase(key: keyof typeof translations, args?: ILocalizedMessage["args"]): ILocalizedMessage {
	return { key, ...(args && { args }) };
}

/**
 * 把补充说明与此前已声明的说明作为两层消息保留，固定索引中仍能搜索完整句子
 * @param fields 当前活动属性
 * @param key 含有 `{summary}` 占位符的补充说明键
 */
export function extendExplanation(fields: Record<string, unknown>, key: keyof typeof translations) {
	if (typeof fields.explanationKey !== "string") return;
	const summary = { key: fields.explanationKey, ...(fields.explanationArgs !== undefined && { args: fields.explanationArgs }) };
	fields.explanationArgs = { summary };
	fields.explanationKey = key;
	fields.explanation = translations[key].zh.replace("{summary}", () => String(fields.explanation));
}
