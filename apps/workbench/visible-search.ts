import type { IPage, IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { getLocale, getLocaleRevision } from "../../packages/i18n/index.ts";
import { activityLabel, activityTitle, failureKey } from "./conversation.ts";
import { receiptText } from "./receipt-text.ts";

/** 单次可见文本查询保留的定位信息，不复制正文或原始参数 */
interface IVisibleHit {
	/** 快照内从零开始的行号 */
	n: number;

	/** 活动标识 */
	id: string;

	/** 异常的去重标识，成功时省略 */
	failure?: string;
}

let cached: [string, IVisibleHit[]] | undefined;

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
 * 分批扫描已发布的轻量投影，单次仅缓存命中行号和定位标识，换页时才读取邻边
 * @param read 使用固定快照、范围和取消信号的分页请求
 * @param snapshot 已发布的快照标识
 * @param params 筛选范围与查询表达式
 * @param signal 切换入口、查询或地区时取消
 */
export async function visibleHits(read: (args: Record<string, string>) => Promise<IPage>, snapshot: string,
	params: Record<string, string>, signal: AbortSignal): Promise<IVisibleHit[]> {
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
				if (visibleMatch(row, term)) hits.push({ n: page.positions![i]!, id: row.id,
					failure: row.outcome === "failed" || row.outcome === "denied" ? failureKey(row) : undefined });
			}
			from += page.items.length;
			if (from >= page.total || !page.items.length) break;
		}
		cached = [key, hits];
	}

	// 可见命中的排序与快照一致，优先定位异常的调用，允许仅命中回执
	return hits;
}

/**
 * 从命中的全量位置中回取本页活动
 * @param read 快照分页请求
 * @param snapshot 固定快照
 * @param params 查询与范围
 * @param offset 请求的零基偏移
 * @param size 当前视图每页行数上限
 * @param signal 切换入口、查询或地区时取消
 * @param entity 可选的跨页定位目标
 * @param compact 是否只读取统计和文件视图所需的字段
 */
export async function visiblePage(read: (args: Record<string, string>) => Promise<IPage>, snapshot: string,
	params: Record<string, string>, offset: number, size: number, signal: AbortSignal, entity?: string, compact = false): Promise<IPage> {
	const revision = getLocaleRevision();
	const term = visibleTerm(params.q ?? "") ?? "";
	const hits = await visibleHits(read, snapshot, params, signal);
	const limit = Math.min(1000, size);
	const index = entity ? hits.findIndex(hit => hit.id === entity) : -1;
	if (index >= 0) offset = Math.floor(index / limit) * limit;
	const slice = hits.slice(offset, offset + limit);
	const total = hits.length;
	if (!slice.length) return { total, offset, items: [], issues: 0 };
	const page = await read({ positions: slice.map(hit => hit.n).join(","), limit: String(limit), ...(compact && { compact: "1" }) });
	signal.throwIfAborted();
	if (revision !== getLocaleRevision()) return visiblePage(read, snapshot, params, offset, size, signal, entity, compact);
	if (compact) return { ...page, offset, total };
	for (const row of page.items) row.match = visibleMatch(row, term);
	const issues = new Map<string, IVisibleHit>();
	for (const hit of hits) if (hit.failure && (hit.failure === hit.id || !issues.has(hit.failure))) issues.set(hit.failure, hit);
	const targets = [...issues.values()].sort((a, b) => a.n - b.n);
	const before = targets.filter(hit => hit.n < slice[0]!.n);
	const after = targets.filter(hit => hit.n > slice.at(-1)!.n);
	return { ...page, offset, total, issues: issues.size, issueBefore: (before.at(-1) ?? after.at(-1))?.id,
		issueAfter: (after[0] ?? before[0])?.id, issueTargets: targets.slice(before.length, targets.length - after.length).map(hit => hit.id) };
}
