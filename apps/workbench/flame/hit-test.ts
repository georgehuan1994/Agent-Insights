import type { IFlameEntry, IFlameTrack } from "./contract.ts";

/** 一次实际绘制的可选区域，坐标为相对画布左上角的 CSS 像素 */
export interface IRegion {
	/** 命中区域左边界 */
	left: number;

	/** 命中区域右边界 */
	right: number;

	/** 命中区域上边界 */
	top: number;

	/** 命中区域下边界 */
	bottom: number;

	/** 悬停和单击时对应的原始活动 */
	entry: IFlameEntry;

	/** 所在轨道 */
	track: IFlameTrack;

	/** 仅在点选密集区域时按画布横坐标还原候选列表 */
	candidates?: (x: number) => string[];

	/** 是否为请求展开并行代理的按钮 */
	expand?: boolean;

	/** 内嵌条的直接父级标识，同级重叠时列出候选 */
	parent?: string;

	/** 用量聚合区间或父条的补充提示 */
	detail?: string;
}

/**
 * 逆绘制顺序检查命中，内层和标签优先于外层，密集点保留所有候选
 * @param regions 本帧按绘制顺序记录的区域
 * @param x 指针相对画布左端的横坐标，单位为 CSS 像素
 * @param y 指针相对画布顶端的纵坐标，单位为 CSS 像素
 */
export function hitTest(regions: IRegion[], x: number, y: number) {
	let best: IRegion | undefined;
	for (let i = regions.length - 1; i >= 0; i--) {
		const r = regions[i]!;
		if (y < r.top || y >= r.bottom || x < r.left || x > r.right) continue;
		if (r.track.visual === "agent" || r.expand) return r;
		if (!best || Math.abs(r.left + r.right - 2 * x) < Math.abs(best.left + best.right - 2 * x)) best = r;
	}
	return best;
}

/**
 * 收集密集标记中的不同活动，合并同刻但位于其他消息层的发言
 * @param regions 可见的绘制区域
 * @param target 最靠近指针的区域
 * @param x 指针在画布中的横坐标，单位为 CSS 像素
 * @param y 指针在画布中的纵坐标，单位为 CSS 像素
 */
export function candidates(regions: IRegion[], target: IRegion, x: number, y: number) {
	if (target.track.visual === "agent" && !target.parent) return target.candidates?.(x) ?? [target.entry.id];
	const ids = new Set<string>();
	for (const r of regions) {
		if (r.track !== target.track || r.parent !== target.parent || x < r.left || x > r.right) continue;
		if ((y < r.top || y >= r.bottom) && !(target.entry.role && r.entry.role)) continue;
		if (r.candidates) for (const id of r.candidates(x)) ids.add(id);
		else ids.add(r.entry.id);
	}
	return [...ids];
}
