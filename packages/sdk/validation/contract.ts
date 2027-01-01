/** 可跨进程传递原因码与安全参数的契约错误 */
export class ContractError extends Error {
	/** 稳定的校验规则码 */
	readonly code: string;

	/** 错误的非敏感本地化参数 */
	readonly args: Record<string, string | number>;

	/**
	 * 将规则失败封装为不携带原始数据的错误
	 * @param code 稳定错误码
	 * @param args 可公开展示的参数
	 */
	constructor(code: string, args: Record<string, string | number> = {}) {
		super(code);
		this.name = "ContractError";
		this.code = code;
		this.args = args;
	}
}

/**
 * 抛出可由宿主本地化的稳定规则码，避免将插件提交的原始数据拼入错误
 * @param valid 是否满足当前规则
 * @param code 规则失败时的错误码
 */
export function requireContract(valid: unknown, code: string): asserts valid {
	if (!valid) throw new ContractError(code);
}

/**
 * 判断一个值是否为普通记录，排除数组与带有自定义序列化逻辑的类实例
 * @param value 待校验的值
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || prototype === Object.prototype;
}

/** 用于消息键、扩展声明和命名空间的分段标识，如 `source.partial` */
export const publicName = /^[a-zA-Z][\w-]*(?:\.[a-zA-Z0-9][\w-]*)*$/;

/**
 * 校验必需的文本字段，排除只有空白的值
 * @param value 待检查字段
 */
export function text(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * 限制可序列化声明中的键，阻止混用未知字段或渲染属性
 * @param value 插件提供的对象
 * @param allowed 对象所属类型的字段名集合
 */
export function onlyKeys(value: object, allowed: string[]) {
	return Object.keys(value).every(key => allowed.includes(key));
}
