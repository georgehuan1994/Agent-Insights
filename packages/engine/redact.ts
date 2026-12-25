import type { IActor } from "@agent-insights/sdk";

/** 写入受保护原文的固定占位符，识别遮盖状态时与界面文案分离 */
export const redactionMarker = "〔内容已遮盖〕";
const hidden = redactionMarker;
const protectedTag = /<(?:system(?:-reminder)?|developer(?:_instructions)?|env(?:ironment)?_variables|env|thinking|reasoning|attachment|input_image)\b/i;
const credentialLine = /^[ \t]*(?:api[_-]?key|password|authorization|cookie|access_token|refresh_token|token|secret)[ \t]*[:=][ \t]*[\w.+/=-]+[ \t]*$/gim;
const sensitive = /^(?:token|client[-_]?secret|private[-_]?key|env(?:ironment)?|credentials?|session[-_]?token|auth[-_]?token|id[-_]?token)$/i;
const serialized = /"(?:type|role)"\s*:\s*"(?:thinking|redacted_thinking|system|developer|base64|input_image|image|document)"|(?:client[-_]?secret|private[-_]?key|auth[-_]?token|session[-_]?token|id[-_]?token|["'](?:token|env|credentials))["']?\s*[:=]/i;
const privateKey = /^(?:password|secret|cookie|set-cookie|thinking|redacted_thinking|raw_content|encrypted_content|reasoning_content|signature|authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|developer_instructions|base_instructions|creator_(?:account|user)_id)$/i;
const privateText = /(?:<\|(?:im_start|channel)\|>|<system-reminder>|-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{12,}|(?:api[_-]?key|password|authorization|cookie|access_token|refresh_token|\btoken|secret)["']?\s*[:=]\s*["']?[^\s,}\]"]+|data:image\/[\w+.-]+;base64,|"(?:thinking|raw_content|encrypted_content|signature|developer_instructions|base_instructions)"\s*:|"role"\s*:\s*"(?:system|developer)")/i;

// 工具参数既可能直接嵌套，也可能以 JSON 字符串保存，草稿、附件和模型内部内容不进入公开索引
const internal = /^(?:draft|input[_-]?state|attachments?|reasoning[_-]?(?:text|content)|transformed[_-]?content)$/i;
const internalText = /"(?:draft|input[_-]?state|attachments?|reasoning[_-]?(?:text|content)|transformed[_-]?content)"\s*:/i;

// 只在 SDK 定义的结构中保留定位、关联及判断字段，原始载荷中的同名字段不享受豁免
const semantic = new Set([
	"id", "actor", "observer", "entity", "artifact", "previousArtifact", "subject", "from", "to", "parent", "preferred",
	"namespace", "scope", "stream", "segment", "turn", "key", "value", "deduplicationKey", "checkpoint", "clock",
	"root", "resourceVersion", "path", "pointer", "kind", "metric", "unit", "code", "reasonCode", "meaning", "basis", "nativeName",
]);
const payload = new Set(["attributes", "args", "translations", "input", "output"]);

/**
 * 分别处理受契约约束的记录和任意原始数据，禁止展示替换影响主键、外键和业务判断
 * @param value 可序列化的记录或原文
 * @param typed 是否为通过宿主校验的 SDK 结构
 */
function project<T>(value: T, typed: boolean): T {
	const contexts = new WeakMap<object, "raw" | "candidates">();
	return JSON.parse(JSON.stringify(value, function (key, v) {
		if (typed) {
			// 原始载荷中的同名属性不参与关联，诊断候选数组的每一项则都是端点 ID
			const parent = contexts.get(this);
			const content = parent === "raw" || payload.has(key);
			if (!content && typeof v === "string" && (semantic.has(key) || parent === "candidates")) return v;

			// 同一个对象可以同时出现在原始属性和规范化端点内，按当前访问路径更新上下文
			if (v && typeof v === "object") {
				if (content) contexts.set(v, "raw");
				else if (key === "candidates" && Array.isArray(v)) contexts.set(v, "candidates");
				else contexts.delete(v);
			}
		}
		if (v != null && (privateKey.test(key) || internal.test(key) || sensitive.test(key) && typeof v !== "number")) return hidden;
		if (typeof v === "string") {
			const plain = v.replaceAll('\\"', '"');
			if (protectedTag.test(plain) || serialized.test(plain) || internalText.test(plain)) return hidden;
			if (privateText.test(plain)) {
				// 只从正文剔除独占一行的简单凭据，剩余文本再次整体检查，跨行或嵌套内容不能拆开绕过检查
				if (key === "text" && v.includes("\n")) {
					const cleaned = v.replace(credentialLine, hidden);
					if (!privateText.test(cleaned.replaceAll('\\"', '"'))) return cleaned;
				}
				return hidden;
			}
		}
		if (v && typeof v === "object" && ["system", "developer"].includes(v.role)) return { role: v.role, masked: true };
		if (v && typeof v === "object" && ["thinking", "redacted_thinking", "base64", "input_image", "image", "document"].includes(v.type)) {
			return { type: v.type, masked: true };
		}
		return v;
	}));
}

/**
 * 遮盖原始正文、凭据和模型内部内容，不猜测字段是否属于 SDK
 * @param value 原始载荷或展示文本
 */
export function safe<T>(value: T): T {
	return project(value, false);
}

/**
 * 保留结构化记录的原始身份、引用和语义值，单独处理展示内容
 * @param record 已核验的活动、目录、关系或读数
 */
export function visibleRecord<T>(record: T): T {
	return project(record, true);
}

/**
 * 参与者只公开已定义的身份和名称字段，避免把系统参与者当作系统消息而丢失引用
 * @param actor 经过身份校验的参与者
 */
export function safeActor(actor: IActor): IActor {
	const { id, name, role, nameMessage } = actor;
	return { id, name: safe(name), role, ...(nameMessage && { nameMessage: visibleRecord(nameMessage) }) };
}
