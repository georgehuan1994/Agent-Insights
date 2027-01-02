import { pluginLabels, pluginTranslations } from "@agent-insights/sdk";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };

/** 固定索引文本与随插件发布的消息定义 */
export const { translations, messages } = pluginTranslations("ued", en, { zh, ja, ko });

/** 固定解码器的索引语言，工作台按显式消息键重新渲染 */
export const localized = pluginLabels(translations, "zh");
