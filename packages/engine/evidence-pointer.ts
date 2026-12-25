/**
 * 仅沿 JSON 文档自有字段和规范数组下标解析证据指针，路径无效时返回 undefined
 * @param value 已解析的 JSON 文档，根节点允许为 null
 * @param pointer 从根开始的 JSON Pointer，如 /tasks/0，空串指向根
 */
export function evidenceAt(value: unknown, pointer: string): unknown {
	if (pointer === "") return value;
	if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return undefined;
	for (const token of pointer.slice(1).split("/")) {
		const field = token.replaceAll("~1", "/").replaceAll("~0", "~");
		if (!value || typeof value !== "object" || !Object.hasOwn(value, field)
			|| Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(field)) return undefined;
		value = (value as Record<string, unknown>)[field];
	}
	return value;
}
