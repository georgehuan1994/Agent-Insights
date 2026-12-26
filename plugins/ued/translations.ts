import { pluginLabels, pluginTranslations } from "@agent-insights/sdk";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };

// 展示标题与诊断词典随插件版本发布，原始记录和索引继续使用解析时的值
export const translations = pluginTranslations(en, { zh, ja, ko });

/** 固定解码器的索引语言，工作台按显式消息键重新渲染 */
export const localized = pluginLabels(translations, "zh");
