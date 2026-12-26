import type { ICompactionMark } from "../../packages/engine/token-protocol.ts";

/** 工作台 Canvas 与官网 SVG 共用的压缩标记样式，长度单位为 CSS 像素 */
export const COMPACTION_STYLE = {
	/** 单点示意斜线的固定宽度，与时间跨度无关 */
	pointWidth: 18,

	/** 实际压缩时段的底色不透明度 */
	opacity: .075,

	/** 前后实测值之间的连线宽度 */
	lineWidth: 1.35,

	/** 实测值之间的虚线节奏 */
	dash: [4, 3],

	/** 真实起点的细竖线节奏 */
	edgeDash: [3, 4],

	/** 深色主题的实测变化及底色 */
	heat: "#dfa675",

	/** 深色主题的区间起点 */
	edge: "#c78c59",

	/** 浅色主题的实测变化及底色 */
	lightHeat: "#925124",

	/** 浅色主题的区间起点 */
	lightEdge: "#ad713d"
};

/** 计算压缩图形所需的原始端点和计量口径，单流页面可省略执行流 */
type TCompactionSource = Pick<ICompactionMark, "stage" | "start" | "end" | "count" | "before" | "after" | "beforeQuality" | "afterQuality"> &
	Partial<Pick<ICompactionMark, "stream">>;

/**
 * 在当前时钟下确定真实区间或唯一记录位置，仅保留同一事件的有效实测端点
 * @param mark 压缩标记，起止位置须采用相同的时钟与原点
 * @param stream 当前窗口的执行流，省略时调用方已限定归属
 * @returns 真实端点与可连线的实测值，聚合、异流或无有效位置时不绘制
 */
export function compactionGeometry(mark: TCompactionSource, stream?: string) {
	if ((mark.count ?? 1) !== 1 || stream !== undefined && mark.stream !== stream || !Number.isFinite(mark.start)) return;

	// 顺序轴、同刻起止与仅有耗时的记录都只占一个时点，示意宽度不能折算为时间
	const start = mark.start;
	const interval = mark.stage === "interval" && Number.isFinite(mark.end) && mark.end > start;
	const end = interval ? mark.end : start;

	// 零是有效实测，估算和缺失都不能参加落差计算
	const before = mark.beforeQuality === "measured" && mark.before !== undefined &&
		Number.isSafeInteger(mark.before) && mark.before >= 0 ? mark.before : undefined;
	const after = mark.afterQuality === "measured" && mark.after !== undefined &&
		Number.isSafeInteger(mark.after) && mark.after >= 0 ? mark.after : undefined;
	const change = before !== undefined && after !== undefined ? { before, after } : undefined;
	return { start, end, interval, before, after, change };
}
