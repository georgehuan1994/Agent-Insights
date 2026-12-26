import type { IDecodedContributions, IDecodedMeasurement } from "@agent-insights/sdk";

/**
 * 按覆盖范围、指标、口径与单位去重，向时间轴和统计提供同一组读数及其聚合规则
 * @param metrics 快照中的全部读数，按报告顺序排列
 * @param extensions 插件声明的指标名称和聚合方式
 * @param subjects 参与统计的活动标识，省略时保留整个快照
 */
export function summarize(metrics: IDecodedMeasurement[], extensions?: IDecodedContributions, subjects?: ReadonlySet<string>) {
	// 主快照与后续分析可能重复报告同一读数，末次更新可以指向另一条活动
	const groups = new Map<string, Map<string | number, IDecodedMeasurement>>();
	for (const [i, m] of metrics.entries()) {
		const key = JSON.stringify([m.scope, m.metric, m.mode, m.unit]);
		if (!groups.has(key)) groups.set(key, new Map());
		const values = groups.get(key)!;
		const id = m.deduplicationKey ?? i;
		values.delete(id);
		values.set(id, m);
	}

	// 先确认末次报告再筛选活动，避免切换时钟或缩小分析范围后重新计入旧值
	const result = [];
	for (const [key, group] of groups) {
		const values = subjects ? [...group.values()].filter(m => subjects.has(m.subject)) : [...group.values()];
		const item = values.at(-1);
		if (!item) continue;

		// 同一指标在本地会话和 SDK 可能采用不同计量方式，名称可共用，聚合方式必须逐项匹配
		const definitions = extensions?.metrics?.filter(m => m.id === item.metric && m.unit === item.unit);
		const metric = definitions?.find(m => m.mode === item.mode);
		const rule = metric?.aggregation ?? (item.mode === "delta" ? "sum" : item.mode === "cumulative" ? "last" : "none");
		const value = rule === "sum" && item.mode === "delta" ? values.reduce((s, m) => s + m.value, 0) :
			rule === "last" ? item.value : rule === "max" ? values.reduce((s, m) => Math.max(s, m.value), -Infinity) : values.length === 1 ? item.value : undefined;
		result.push({ key, values, item, title: metric?.title ?? definitions?.[0]?.title ?? item.metric, rule, value });
	}
	return result;
}
