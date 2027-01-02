import { pluginLabels, pluginTranslations, type ILocalizedMessage } from "@agent-insights/sdk";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };

/**
 * 用实际来源标识生成词典，演示插件也保留独立的翻译上下文
 * @param id 来源插件标识
 */
export function dictionary(id: string) {
	return pluginTranslations(id, en, { zh, ja, ko }, {
		turnInterrupted: ["reason"], turnStopped: ["reason"], queueMatched: ["kind"], taskNoticeSummary: ["subject", "state"],
		taskEndSummary: ["state"], taskReceiptSummary: ["state"], subagentStartTime: ["reason"],
	});
}

/** 固定索引文本与默认来源的消息定义 */
export const { translations, messages } = dictionary("claude");

/** 固定解码器的索引语言，工作台按显式消息键重新渲染 */
export const localized = pluginLabels(translations, "zh");

/**
 * 声明一条由工作台在当前语言下格式化的预览短语
 * @param key 插件词典键，第三方语言包需加 `plugin.claude.` 前缀
 * @param args 与源模板占位符对应的可公开参数
 */
export function phrase(key: keyof typeof translations, args?: ILocalizedMessage["args"]): ILocalizedMessage {
	return { key, args };
}

/**
 * 记录真实计数，缺少读数时不使用零值或补造结论
 * @param key 接受 `{count}` 参数的模板键
 * @param count 非负整数读数
 */
export function tally(key: keyof typeof translations, count?: number) {
	return count === undefined ? undefined : phrase(key, { count });
}

/**
 * 仅在存在有效短语时为请求或结果附加预览消息
 * @param parts 按展示顺序排列的消息，未观测到的字段留空
 */
export function phrases(...parts: (ILocalizedMessage | undefined)[]) {
	const refs = parts.filter(part => part !== undefined);
	return refs.length ? refs : undefined;
}
