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


/** 需要遮盖的敏感字段名 */
const restricted = /^(?:encrypted_content|raw_content|thinking|signature|redacted_thinking|base_instructions|developer_instructions|creator_(?:user|account)_id|authorization|x-api-key|api[_-]?key|access_token|refresh_token|cookie|password)$/i;

/** 文本中可能包含内部指令、凭据或私钥的特征 */
const embedded = /(?:<\|(?:im_start|channel)\|>|<system-reminder>|"role"\s*:\s*"(?:system|developer)"|-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk|ghp|gho|github_pat)[-_][\w-]{24,}|Bearer\s+[\w.-]{20,}|(?:api[_-]?key|password|access_token)\s*[:=]\s*["']?[a-z0-9._-]{16,})/i;
export const hidden = "〔内容已遮盖〕";

/**
 * 判断字符串是否含有需要遮盖的私密内容
 * @param text 需要检查的字符串
 */
function privateText(text: string): boolean {
	// 工具返回可能再次序列化 JSON，先还原转义引号再检查嵌套字段
	const normalized = text.replaceAll("\\\"", "\"");
	return embedded.test(normalized)
		|| /"(?:base_instructions|developer_instructions|creator_user_id|raw_content|thinking|redacted_thinking|encrypted_content)"\s*:\s*(?:"|\[|\{)/i.test(normalized)
		|| /"type"\s*:\s*"(?:thinking|redacted_thinking)"/i.test(normalized)
		|| /data:image\/[\w+.-]+;base64,/i.test(text);
}

/** 一行回放记录的可展示内容及遮盖状态 */
interface IProtectedLine {
	/** 未改动的原行或者按字段遮盖后的单行 JSON */
	raw: string;

	/** 是否有内容已被遮盖 */
	masked: boolean;
}

/**
 * 遮盖单行 JSON 记录中的敏感内容并返回展示文本和遮盖状态
 * @param raw 不含行末换行的单行 JSON，可来自原始记录或结构化投影
 */
export function protectLine(raw: string): IProtectedLine {
	const record = JSON.parse(raw);
	let masked = false;

	/**
	 * 将敏感字段值或受限内容块替换为可展示的占位内容
	 * @param key 待检查的字段名，如 `thinking`、`signature`
	 * @param value 待序列化的值
	 */
	function redact(key: string, value: unknown): unknown {
		// 同时检查字段名和字符串中的嵌套内容，避免工具返回再次带出私密数据
		if (value != null && (restricted.test(key) || (typeof value === "string" && privateText(value)))) {
			masked = true;
			return hidden;
		}

		// 整块隐藏推理和多媒体数据，保留块类型及其在数组中的原始位置
		if (value && typeof value === "object" && "type" in value && typeof value.type === "string"
			&& ["thinking", "redacted_thinking", "image", "base64", "document", "input_image"].includes(value.type)) {
			masked = true;
			return { type: value.type, masked: true };
		}
		return value;
	}
	const cleaned = JSON.stringify(record, redact);

	// 未触发遮盖时沿用原文，保留空白、键顺序、转义和原始数字精度
	return { raw: masked ? cleaned : raw, masked };
}
