import { number, tr } from "../../../packages/i18n/index.ts";

// 各语言共用美式千进制缩写，截断小数以免在单位边界提前进位
const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", roundingMode: "trunc" });

/**
 * 缩写柱顶和刻度上的 Token 数，悬停明细仍显示完整读数
 * @param value 单次用量或区间合计，如 `22578` 显示为 `22k`
 */
export function formatTokens(value: number) {
	// 原生格式从一万亿起改用 T，时间轴的最大单位固定为 B
	if (value >= 1e12) return Math.trunc(value / 1e9) + "B";
	return compactTokens.format(value).replace("K", "k");
}

/**
 * 格式化相对时刻或从一开始的顺序编号
 * @param value 毫秒数或活动序号
 * @param sequence 是否按顺序展示
 */
export function formatTime(value: number, sequence: boolean) {
	if (sequence) return "#" + number(Math.round(value));
	return Math.abs(value) >= 1000 || !value ? tr("web.seconds", "{n} s", "{n} s", { n: +(value / 1000).toFixed(3) }) :
		tr("web.milliseconds", "{n} ms", "{n} ms", { n: +value.toFixed(2) });
}
