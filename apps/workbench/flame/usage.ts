import { number, tr } from "../../../packages/i18n/index.ts";
import type { ICompactionMark, IContextPoint, ITokenSeries, ITokenTotal } from "../../../packages/engine/token-protocol.ts";
import { quantity, w } from "../messages.ts";
import { compactionGeometry } from "../compaction-geometry.ts";
import type { IContextLane, IUsageStep, IUsageTrack } from "./contract.ts";
import { formatTokens } from "./format.ts";

const fields = ["total", "input", "output", "cached", "created", "main", "child"] as const;

/**
 * 只累加引擎确认的分桶读数，未上报的分项保持缺失
 * @param series 同一时钟和参与者范围下的可见用量序列
 */
export function usageSteps(series: ITokenSeries): IUsageStep[] {
	let totals = { ...series.base };
	return series.buckets.map(bucket => {
		// 跨过重新计数的位置时直接采用桶尾绝对值，不能重复加上该桶增量
		if (bucket.restart) totals = { ...bucket.restart };
		else for (const key of fields) {
			const value = bucket[key];
			if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
		}
		return { ...totals, start: bucket.start, at: bucket.at ?? bucket.end, restart: !!bucket.restart };
	});
}

/**
 * 找到光标时刻及以前的所有读数边界，同刻多笔读数均已包含
 * @param points 按时间递增排列的累计点或单个窗口的占用点
 * @param at 光标时刻或顺序号
 * @returns 光标之后的首个下标，没有后续读数时等于数组长度
 */
export function afterPoint(points: readonly Pick<IUsageStep, "at">[], at: number) {
	let lo = 0, hi = points.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (points[mid]!.at <= at) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * 获取截至光标的累计，遇到多时点的桶时只返回待查询的区间
 * @param usage 参与者范围内的累计序列
 * @param at 光标位置
 */
export function usageAt(usage: IUsageTrack, at: number) {
	const i = afterPoint(usage.steps, at);
	const next = usage.steps[i];
	if (next && next.start <= at) return { pending: next };
	return { totals: usage.steps[i - 1] ?? usage.base };
}

/**
 * 为估值加上可读的限定词，避免读屏用户只能依靠点的形状判断
 * @param value 已记录的占用量
 * @param estimate 是否为估算值
 * @param compact 是否使用千进制短标签
 */
export function contextValue(value: number, estimate: boolean, compact = true) {
	const label = compact ? formatTokens(value) : number(value);
	return estimate ? tr("web.tokenApproximate", "约 {n}", "≈ {n}", { n: label }) : label;
}

/**
 * 读取当前窗口已知的前序占用，压缩期间和缺失段不沿用旧值
 * @param lane 当前执行流
 * @param usage 当前用量区的压缩边界
 * @param at 光标位置
 * @returns 占用点、压缩中或未知
 */
export function contextAt(lane: IContextLane, usage: IUsageTrack, at: number): IContextPoint | "compacting" | undefined {
	const i = afterPoint(lane.samples, at);
	const sample = lane.samples[i - 1];
	let terminal = false;
	for (const { compaction: mark } of usage.marks) {
		if (!mark || mark.stream !== lane.stream || mark.count && mark.count > 1 || mark.start > at) continue;
		// 检查点可能先记录了新窗口，随后才写入完成通知，保留相符的压缩后读数
		const matches = sample && sample.at >= mark.start && sample.value === mark.after && sample.quality === mark.afterQuality;
		if (mark.stage === "interval" && at < mark.end && !matches) return "compacting";
		// 来源仅在压缩记录中提供实测值时，只允许在完成时刻读取该数值
		if (at === mark.end && !matches && (!sample || sample.at < at)) {
			const after = compactionGeometry(mark, lane.stream)?.after;
			if (after !== undefined) return { stream: lane.stream, child: lane.child, actor: lane.actor,
				entity: mark.entity, at, value: after, quality: "measured" };
		}
		if (sample && sample.at < mark.end && !matches) return;
		if (at === mark.end) terminal = true;
	}
	if (!terminal && sample && sample.at < at && lane.samples[i]?.breakBefore) return;
	return sample;
}

/**
 * 将指针吸附到相邻采样点，断点左右只有几个像素时也能看清实测值
 * @param points 同一线程内按时刻排列的采样点
 * @param at 指针位置
 * @param radius 可命中的半径，换算为当前时钟单位
 */
export function samplePosition(points: IContextPoint[], at: number, radius: number) {
	const i = afterPoint(points, at);
	const prev = points[i - 1]?.at ?? -Infinity;
	const next = points[i]?.at ?? Infinity;
	const nearest = at - prev <= next - at ? prev : next;
	return Math.abs(nearest - at) <= radius ? nearest : at;
}

/**
 * 用于轨道读数、悬停和键盘导航的占用说明
 * @param point 同一执行流的已知占用或压缩状态
 * @param compact 是否显示短单位
 */
export function contextLabel(point: ReturnType<typeof contextAt>, compact = true) {
	if (point === "compacting") return w("tokenCompacting");
	if (!point) return compact ? "—" : w("tokenMissing");
	const limit = point.limit !== undefined ? " / " + (compact ? formatTokens(point.limit) : number(point.limit)) : "";
	const value = contextValue(point.value, point.quality === "estimated", compact) + limit;
	if (compact) return value;
	return value + "\n" + w(point.basis === "input" ? "tokenInputEstimate" :
		point.quality === "estimated" ? "tokenSourceEstimate" : "tokenSourceMeasured");
}

/**
 * 将同一时点的总消耗按输入输出、主助手和子代理分别列出，缓存不再相加
 * @param totals 当前时刻可核对的累计明细
 * @param usage 原始序列覆盖情况
 */
export function usageLabel(totals: ITokenTotal | undefined, usage: IUsageTrack) {
	const detail = [w("tokenCumulative") + "  " + (totals?.total === undefined ?
		w(usage.separateMissing ? "tokenNoBreakdown" : "tokenMissing") : quantity("tokens", totals.total))];
	if (totals?.input !== undefined) detail.push(w("totalInputTokens") + "  " + number(totals.input));
	if (totals?.cached !== undefined) detail.push("  " + w("cacheReadTokens") + "  " + number(totals.cached));
	if (totals?.created !== undefined) detail.push("  " + w("cacheCreatedTokens") + "  " + number(totals.created));
	if (totals?.output !== undefined) detail.push(w("totalOutputTokens") + "  " + number(totals.output));
	if (totals?.main !== undefined) detail.push(w("mainAssistant") + "  " + number(totals.main));
	if (totals?.child !== undefined) detail.push(w("subagent") + "  " + number(totals.child));
	if (usage.coverage.partial) detail.push(w("tokenPartial"));
	if (usage.coverage.unattributed) detail.push(w("tokenUnassigned"));
	if (usage.coverage.untimed) detail.push(w("tokenUntimed"));
	return detail.join("\n");
}

/**
 * 显示日志能够证明的压缩阶段与规模变化，不从单端记录反推开始时间
 * @param mark 可定位的单次压缩事件
 * @param compact 是否为画布短标签
 */
export function compactionLabel(mark: ICompactionMark, compact: boolean) {
	const stage = w(({ started: "tokenStart", completed: "tokenEnd", checkpoint: "tokenCheckpoint",
		duration: "tokenKnownDuration", interval: "tokenInterval" } as const)[mark.stage]);
	const { before, after, beforeQuality, afterQuality } = mark;
	const change = before !== undefined && after !== undefined && before > 0 && compactionGeometry(mark)?.change ?
		(after > before ? "+" : after < before ? "−" : "") + number(+Math.abs(100 * (before - after) / before).toFixed(1)) + "%" : "";
	const value = after === undefined ? "" : contextValue(after, afterQuality === "estimated", compact);
	if (compact) return [stage, change || value].filter(Boolean).join(" · ");
	const comparison = before === undefined && !value ? "" : (before === undefined ? "—" : contextValue(before, beforeQuality === "estimated", false)) +
		" → " + (value || "—");
	return [stage, comparison, change].filter(Boolean).join(" · ");
}

/**
 * 将同像素压缩集合标记为数量，不能把单条事件的归属和状态显示在集合上
 * @param count 实际包含的压缩活动数量
 */
export function compactionCount(count: number) {
	return tr("web.tokenCompactionCount", "{n} 条压缩记录", "{n} compactions", { n: count });
}
