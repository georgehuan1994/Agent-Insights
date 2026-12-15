const restricted = /^(?:encrypted_content|raw_content|thinking|signature|redacted_thinking|base_instructions|developer_instructions|creator_(?:user|account)_id|authorization|x-api-key|api[_-]?key|access_token|refresh_token|cookie|password)$/i;
const embedded = /(?:<\|(?:im_start|channel)\|>|<system-reminder>|"role"\s*:\s*"(?:system|developer)"|-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk|ghp|gho|github_pat)[-_][\w-]{24,}|Bearer\s+[\w.-]{20,}|(?:api[_-]?key|password|access_token)\s*[:=]\s*["']?[a-z0-9._-]{16,})/i;
const hidden = "〔内容已遮盖〕";

/**
 * 工具返回也可能包含转义过的嵌套记录，避免再次暴露内部上下文或凭据
 * @param text 需要检查的字符串
 */
function privateText(text: string): boolean {
	const normalized = text.replaceAll("\\\"", "\"");
	return embedded.test(normalized)
		|| /"(?:base_instructions|developer_instructions|creator_user_id|raw_content|thinking|redacted_thinking|encrypted_content)"\s*:\s*(?:"|\[|\{)/i.test(normalized)
		|| /"type"\s*:\s*"(?:thinking|redacted_thinking)"/i.test(normalized)
		|| /data:image\/[\w+.-]+;base64,/i.test(text);
}

/** 展示给浏览器的记录和遮盖状态 */
interface IProtectedLine {
	/** 未改动的原行或者按字段遮盖后的单行 JSON */
	raw: string;
	/** 任何遮盖都不得再标为逐字原文 */
	masked: boolean;
}

/**
 * 让两种协议共享同一条隐私边界，混合消息只替换受限分块，不改变块序号
 * @param raw 物理行的 UTF-8 内容，不含行末换行
 */
export function protectLine(raw: string): IProtectedLine {
	const record = JSON.parse(raw);
	let masked = false;
	// 压缩会包含整段继承历史，展示时保留定位和统计字段
	if (record.type === "compacted") {
		const data = record.payload;
		record.payload = { window_number: data.window_number, compaction_response_id: data.compaction_response_id,
			replacement_history: hidden };
		masked = true;
	}
	if (record.type === "system" && record.subtype === "compact_boundary" && record.content !== undefined) {
		record.content = hidden;
		masked = true;
	}
	if (record.isCompactSummary && record.message) {
		record.message.content = hidden;
		masked = true;
	}
	/**
	 * 不向界面传递推理、凭据或多媒体数据，防止工具结果的嵌套内容绕过遮盖
	 * @param key 记录字段名
	 * @param value 待序列化的值
	 */
	function redact(key: string, value: unknown): unknown {
		if (value != null && (restricted.test(key) || (typeof value === "string" && privateText(value)))) {
			masked = true;
			return hidden;
		}
		if (value && typeof value === "object" && "type" in value && typeof value.type === "string"
			&& ["thinking", "redacted_thinking", "image", "base64", "document", "input_image"].includes(value.type)) {
			masked = true;
			return { type: value.type, masked: true };
		}
		return value;
	}
	const cleaned = JSON.stringify(record, redact);
	return { raw: masked ? cleaned : raw, masked };
}
