import { ContractError, redactValues } from "@agent-insights/sdk";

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


/**
 * 提取 UED 协议与原生回放关联时可用的标识，无效时返回 undefined
 * @param value 会话、工具调用、消息或协议选项等标识的候选值，如 `call_demo01`
 */
export function identifier(value: unknown): string | undefined {
	// 保留协议允许的分隔符，拒绝过长、含控制字符或已被遮盖的标识
	return typeof value === "string" && /^[\w.:~-]{1,256}$/.test(value) ? value : undefined;
}


export const hidden = "〔内容已遮盖〕";

/** ACP 原始记录中可以进入文本证据的正文 */
interface IProtectedLine {
	/** 仅将二进制与敏感值替换为占位的 JSON */
	raw: string;

	/** 是否有字段发生替换 */
	masked: boolean;
}

/**
 * 保留协议字段及可读正文，媒体字节由独立的图片通道处理
 * @param raw 不含行末换行的单行 JSON
 */
export function protectLine(raw: string): IProtectedLine {
	let masked = false;

	/**
	 * 仅替换协议定义为二进制的字段，普通长字符串、说明和地址保持原状
	 * @param key 当前对象字段名
	 * @param value 当前字段值
	 */
	function media(this: TFields, key: string, value: unknown): unknown {
		if (value == null) return value;
		const binary = this.type === "image" || this.type === "audio" || this.type === "input_image" || this.type === "output_image"
			|| this.type === "base64" || this.type === "redacted_thinking"
			|| typeof this.mimeType === "string" && /^(?:image|audio)\//i.test(this.mimeType);

		// MCP 资源可只给 URI 和二进制正文，其他结构中的同名普通字段仍然可读
		if (binary && /^(?:data|value|blob|bytes)$/.test(key)
			|| this.type === "redacted_thinking" && /^(?:text|content|thinking)$/.test(key)
			|| key === "blob" && typeof this.uri === "string"
			|| /^(?:base64|image[_-]?data)$/i.test(key) && typeof value === "string") {
			masked = true;
			return hidden;
		}
		return value;
	}

	// 未替换的行沿用原始空白、键顺序、转义和数字精度
	const record = JSON.parse(raw, media);
	const cleaned = JSON.stringify(redactValues(record));
	masked ||= cleaned.includes(hidden) && cleaned !== JSON.stringify(record);
	return { raw: masked ? cleaned : raw, masked };
}

/**
 * 选取这一帧实际提供的属性，保留零值和显式空值
 * @param values 已从原始载荷选出的显示字段
 */
export function attributes(values: TFields): TFields {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

/**
 * 只允许跳过缺失或格式损坏的可选资料，取消、授权和版本错误交还宿主
 * @param signal 当前读取的取消信号
 * @param error 读取或解析报告的错误
 */
export function checkRead(signal: AbortSignal, error: unknown): void {
	signal.throwIfAborted();
	if (error instanceof ContractError && error.code !== "resource.read" && error.code !== "source.format") throw error;
}
