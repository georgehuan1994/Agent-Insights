import type { IEntity } from "@agent-insights/sdk";
import { pluginField, pluginText } from "./messages.ts";

/**
 * 将工具请求或回执声明的短语按当前语言组装，路径、命令和原始输出不进入词典
 * @param row 包含插件消息和原文预览的活动摘要或完整活动
 * @param mode 操作清单只取插件标记的主结果，其他视图继续显示完整预览
 * @returns 未声明有效消息时返回空值，由调用方按活动类别选择原文
 */
export function receiptText(row: Pick<IEntity, "previewMessages" | "attributes">, mode: "full" | "primary" = "full"): string | undefined {
	const refs = row.previewMessages;
	const original = row.attributes?.previewGenerated ? row.attributes.previewOriginal : row.attributes?.preview;
	const preview = typeof original === "string" && original ? pluginField(original, row.attributes?.previewKey) : undefined;
	if (!Array.isArray(refs) || !refs.length) return mode === "full" && row.attributes?.previewKey ? preview : undefined;

	// 只解析插件显式声明的模板，缺失或格式异常的部分不影响剩余可读记录
	const valid = refs.filter(ref => typeof ref?.key === "string" && (ref.defaultMessage === undefined || typeof ref.defaultMessage === "string"));
	if (mode === "primary") {
		const primary = valid.find(ref => ref.primary === true);
		return primary ? pluginText("", primary) || undefined : undefined;
	}
	const parts = valid.map(ref => pluginText("", ref)).filter(Boolean);
	if (!parts.length) return;
	if (preview) parts.unshift(preview);
	return parts.join(" · ");
}
