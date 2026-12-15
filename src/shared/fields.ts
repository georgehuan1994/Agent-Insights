/** 尚未逐项校验的对象字段，每个值由读取方按业务规则判断 */
export type TFields = Record<string, unknown>;

/**
 * 将可选字段的值作为对象读取
 * @param value 待检查的字段值
 * @returns 除数组和 `null` 外的对象保留原引用，其他输入每次返回一个新的空对象
 */
export function fields(value: unknown): TFields {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TFields : {};
}
