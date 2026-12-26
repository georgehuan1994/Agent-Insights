import type { IActor } from "@agent-insights/sdk";
import { redactField, redactValues as safe, redactionMarker } from "../sdk/redaction.js";

export { safe, redactionMarker };

// 只在 SDK 定义的结构中保留定位、关联及判断字段，原始载荷中的同名字段不享受豁免
const semantic = new Set([
	"id", "actor", "observer", "entity", "artifact", "previousArtifact", "subject", "from", "to", "parent", "preferred",
	"namespace", "scope", "stream", "segment", "turn", "key", "value", "deduplicationKey", "checkpoint", "clock",
	"root", "resourceVersion", "path", "pointer", "kind", "metric", "unit", "code", "reasonCode", "meaning", "basis", "nativeName",
]);
const payload = new Set(["attributes", "args", "translations", "input", "output"]);

/**
 * 保留结构化记录的原始身份、引用和语义值，单独处理展示内容
 * @param record 已核验的活动、目录、关系或读数
 */
export function visibleRecord<T>(record: T): T {
	const contexts = new WeakMap<object, "raw" | "candidates">();
	return JSON.parse(JSON.stringify(record, function (key, v) {
		// 原始载荷中的同名属性不参与关联，诊断候选数组的每一项则都是端点 ID
		const parent = contexts.get(this);

		// 资源目标的 value 是可见路径、网址或查询表达式，关联键的 value 则必须原样保留
		const target = key === "value" && typeof this.kind === "string" && typeof this.basis === "string";
		const content = parent === "raw" || payload.has(key) || target;
		if (!content && typeof v === "string" && (semantic.has(key) || parent === "candidates")) return v;

		// 同一个对象可以同时出现在原始属性和规范化端点内，按当前访问路径更新上下文
		if (v && typeof v === "object") {
			if (content) contexts.set(v, "raw");
			else if (key === "candidates" && Array.isArray(v)) contexts.set(v, "candidates");
			else contexts.delete(v);
		}
		return redactField(this, key, v);
	}));
}

/**
 * 参与者只公开已定义的身份和名称字段，避免把系统参与者当作系统消息而丢失引用
 * @param actor 经过身份校验的参与者
 */
export function safeActor(actor: IActor): IActor {
	const { id, name, role, nameMessage } = actor;
	return { id, name: safe(name), role, ...(nameMessage && { nameMessage: visibleRecord(nameMessage) }) };
}
