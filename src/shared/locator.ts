import type { TDisplayLine } from "./replay.js";

/** 时间线中的行号和可选块下标 */
interface IPosition {
	/** 要匹配的物理行号或结构化来源内的序号，有效记录从 1 开始 */
	line: number;

	/** 内容块下标，从 0 开始，省略时匹配整行 */
	block?: number;
}

/** 链接及带有来源限制的搜索位置 */
interface ISourceLocator extends IPosition {
	/** 统一为大写的来源短名，如 `A`、`S1`、`W1` */
	source: string;
}

/** 搜索还允许在全部来源中按行定位 */
export type TLocator = ISourceLocator | (IPosition & {
	/** 省略来源时匹配当前搜索范围内的全部来源 */
	source?: never;
});

/**
 * 将匹配到的十进制行号和块下标转换成数字
 * @param match 第一组为来源，第二组为行号，第三组为可选块下标
 */
function position(match: RegExpExecArray): IPosition {
	return { line: Number(match[2]), block: match[3] === undefined ? undefined : Number(match[3]) };
}

/**
 * 解析可省略来源、使用全角冒号或带 L 前缀的检索表达式
 * @param term 检索词，如 `L12`、`W1：L12`、`A:12[0]`
 * @returns 语法不匹配时返回 undefined，调用方继续按普通关键词检索
 */
export function parseSearchLocator(term: string): TLocator | undefined {
	// 沿用搜索对前导零的容忍，L0 表示不存在的行，不改作关键词
	const match = /^(?:([a-z]+\d*)\s*[:：]\s*l?|l)(\d+)(?:\[(\d+)\])?$/i.exec(term.trim());
	if (!match) return undefined;
	const result = position(match);
	return match[1] ? { ...result, source: match[1].toUpperCase() } : result;
}

/**
 * 校验会话链接的定位参数，要求来源、半角冒号和不以零开头的正行号
 * @param value 解码后的 at 参数，如 `A:12[1]`
 * @returns 无效时返回 undefined，不将地址栏中的任意文本用作搜索词
 */
export function parseLinkLocator(value: string): ISourceLocator | undefined {
	const match = /^([a-z]+\d*):([1-9]\d*)(?:\[(\d+)\])?$/i.exec(value);
	return match?.[1] ? { ...position(match), source: match[1].toUpperCase() } : undefined;
}

/**
 * 判断条目引用是否命中指定位置，显式来源优先于轮次默认来源
 * @param target 已解析的检索位置，如 `W1:12`
 * @param source 当前轮次的默认来源，如 `A`
 * @param ref 条目实际引用的记录位置
 */
export function matchesLocator(target: TLocator, source: string, ref: Pick<TDisplayLine, "source" | "line" | "block">): boolean {
	return target.line === ref.line && (target.block === undefined || target.block === ref.block)
		&& (target.source === undefined || target.source === (ref.source ?? source).toUpperCase());
}
