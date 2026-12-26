import { createTranslator } from "../../packages/i18n/index.js";
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };

/** 按当前显示语言查找本组件的文案，完整消息键由英语目录约束 */
export const tr = createTranslator(en, { zh, ja, ko });
