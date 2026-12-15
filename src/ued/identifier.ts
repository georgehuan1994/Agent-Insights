/**
 * 提取 UED 协议与原生回放关联时可用的标识，无效时返回 undefined
 * @param value 会话、工具调用、消息或协议选项等标识的候选值，如 `call_demo01`
 */
export function identifier(value: unknown): string | undefined {
	// 保留协议允许的分隔符，拒绝过长、含控制字符或已被遮盖的标识
	return typeof value === "string" && /^[\w.:~-]{1,256}$/.test(value) ? value : undefined;
}
