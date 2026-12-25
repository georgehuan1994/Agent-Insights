import type { IPage, IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { getLocale, getLocaleRevision } from "../../packages/i18n/index.ts";
import { activityLabel, activityTitle } from "./conversation.ts";
import { receiptText } from "./receipt-text.ts";

let cached: [string, number[]] | undefined;

/**
 * 提取独立的展示文本查询，避免把译文写进原始全文索引
 * @param query 用户表达式，如 `visible:"ファイルの読み取り"`
 */
export function visibleTerm(query: string) {
	const phrase = /^visible:(.*)$/i.exec(query.trim())?.[1];
	return phrase?.trim().replace(/^"(.*)"$/, "$1").toLocaleLowerCase(getLocale());
}

/**
 * 在该语言生成的标题、操作和回执摘要中查找短语，不展开明细与原文
 * @param row 当前快照的摘要行
 * @param term 已按显示地区折叠大小写的短语
 */
export function visibleMatch(row: IRow, term: string): IRowMatch | undefined {
	if (!term) return;
	for (const text of [activityLabel(row), activityTitle(row), receiptText(row)]) {
		if (text?.toLocaleLowerCase(getLocale()).includes(term)) return { field: "visible", terms: [term], text };
	}
}

/**
 * 分批扫描已发布的轻量投影，仅缓存快照内的命中行号，换页时才读取邻边
 * @param read 使用固定快照、范围和取消信号的分页请求
 * @param snapshot 已发布的快照标识
 * @param params 筛选范围与查询表达式
 * @param signal 切换入口、查询或地区时取消
 */
export async function visibleHits(read: (args: Record<string, string>) => Promise<IPage>, snapshot: string,
	params: Record<string, string>, signal: AbortSignal): Promise<number[]> {
	const revision = getLocaleRevision();
	const term = visibleTerm(params.q ?? "") ?? "";
	const key = JSON.stringify([snapshot, revision, new URLSearchParams(params).toString()]);
	const hits = cached?.[0] === key ? cached[1] : [];
	if (term && cached?.[0] !== key) {
		let from = 0;
		while (true) {
			const page = await read({ ...params, q: "", scan: "1", offset: String(from), limit: "1000" });
			signal.throwIfAborted();
			if (revision !== getLocaleRevision()) return visibleHits(read, snapshot, params, signal);
			for (const [i, row] of page.items.entries()) {
				if (visibleMatch(row, term)) hits.push(page.positions![i]!);
			}
			from += page.items.length;
			if (from >= page.total || !page.items.length) break;
		}
		cached = [key, hits];
	}

	return hits;
}
