/**
 * 清理目录预览中的控制符，拒绝把带凭据的提问用作标题
 * @param value 用户提问或显式会话标题
 */
export function caption(value: unknown) {
	const title = (typeof value === "string" ? value : "").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title || /(?:api[_-]?key|password|access_token|refresh_token|authorization|cookie)["']?\s*[:=]|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}|PRIVATE KEY/i.test(title)) return;
	return title.length > 100 ? title.slice(0, 99) + "…" : title;
}
