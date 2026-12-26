import type { IDecodedEntity } from "@agent-insights/sdk";
import { number, tr } from "../../packages/i18n/index.ts";
import { w } from "./messages.ts";

/**
 * 读取来源明确声明的上下文读数，不将缺失或异常读数显示成零
 * @param value 以 Token 为单位的读数
 * @param quality 来源声明的读数含义，最近响应总量与窗口占用分开
 */
function reading(value: unknown, quality: unknown) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
	if (quality === "estimated") return tr("web.compactionApprox", "约 {value}", "≈{value}", { value: number(value) });
	if (quality === "response") return w("compactionResponse") + " " + number(value);
	if (quality === "measured") return number(value);
}

/**
 * 生成列表与检查器共用的压缩读数，只有可比的实测值才给出释放量和百分比
 * @param entity 所选压缩活动，可使用尚未加载正文的摘要行
 */
export function compactionReadings(entity: Pick<IDecodedEntity, "attributes">) {
	const { contextBefore: a, contextAfter: b, contextBeforeQuality: left, contextAfterQuality: right } = entity.attributes ?? {};
	const before = reading(a, left), after = reading(b, right);
	// 最近响应与占用分行解释，避免箭头暗示这是可以直接相减的两个窗口读数
	const response = left === "response" ? before : right === "response" ? after : undefined;
	if (response) {
		const values = right !== "response" && after ? w("compactionAfter") + " " + after :
			left !== "response" && before ? w("compactionBefore") + " " + before : undefined;
		return { values, response, note: values ? w("compactionDifferent") : undefined };
	}
	const values = before && after ? before + " → " + after : before ? w("compactionBefore") + " " + before :
		after ? w("compactionAfter") + " " + after : undefined;
	if (!before || !after || typeof a !== "number" || typeof b !== "number") return { values };

	// 响应总量可能包含压缩调用本身，估值也不能作为精确计算依据
	if (left !== "measured" || right !== "measured") return { values, note: w("compactionEstimate") };
	if (a === 0 || b > a) return { values };
	const percent = number(Math.round((a - b) * 1_000 / a) / 10) + "%";
	const released = tr("web.compactionReleased", "释放 {amount} Token（{percent}）", "Freed {amount} tokens ({percent})", {
		amount: number(a - b), percent
	});
	return { values, percent, released };
}
