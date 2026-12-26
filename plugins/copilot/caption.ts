import { redactSecrets } from "@agent-insights/sdk";

/**
 * 先保护标题中的凭据值，再清理目录控制符和截取预览
 * @param value 用户提问或显式会话标题
 */
export function caption(value: unknown) {
	if (typeof value !== "string") return;
	const title = redactSecrets(value).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title) return;
	if (title.length <= 100) return title;

	// 截断点落在凭据占位中时保留完整标记
	const marker = "〔内容已遮盖〕";
	const at = title.lastIndexOf(marker, 98);
	return at >= 0 && at + marker.length > 99 ? title.slice(0, 99 - marker.length) + marker + "…" : title.slice(0, 99) + "…";
}
