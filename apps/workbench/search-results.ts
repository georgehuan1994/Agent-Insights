import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import type { IConversation, IProcessGroup } from "./conversation.ts";

/**
 * 从当前允许分析的范围中取出命中行，组合匹配的任一端越界时双方都不计入
 * @param scope 区间或异常筛选允许的活动
 * @param matches 分页查询返回的完整匹配信息
 */
export function matchingRows(scope: IRow[], matches?: ReadonlyMap<string, IRowMatch>) {
	if (!matches) return scope;
	const paired = new Set<string>();
	const complete = new Set<string>();
	const rows = scope.filter(row => {
		const match = matches.get(row.id);
		if (match?.target) {
			if (paired.has(match.target)) complete.add(match.target);
			paired.add(match.target);
		}
		return !!match;
	});
	if (!paired.size) return rows;
	return rows.filter(row => {
		const target = matches.get(row.id)?.target;
		return !target || complete.has(target);
	});
}

/** 在对话中原地展开的连续省略区段 */
interface IChatGap {
	/** 按区段首尾活动确定的展开键 */
	id: string;

	/** 被省略的活动数 */
	count: number;

	/** 是否显示该段活动 */
	open: boolean;
}

/** 对话行只在搜索期间插入省略区段，保持原来的真实活动标识 */
export type TChatLine = IRow | IProcessGroup | IChatGap;

/**
 * 在命中项前后各保留两条，合并交叠窗口，已有展开项在原位置提供收起入口
 * @param items 当前视图依次输出的对话行
 * @param rows 同一执行段内可以展示的活动
 * @param hits 命中查询的真实活动
 * @param gaps 用户在本次搜索中手动打开的区段
 * @param show 跨视图临时定位的活动
 */
function appendContext(items: TChatLine[], rows: IRow[], hits: ReadonlySet<string>, gaps: ReadonlySet<string>, show?: string) {
	let cursor = 0;

	/**
	 * 仅在省略后能节省空间时插入区段按钮
	 * @param end 下一段上下文的起点，从 0 开始
	 */
	function gap(end: number) {
		const count = end - cursor;
		if (count > 1) {
			const id = "chat:" + JSON.stringify([rows[cursor]!.id, rows[end - 1]!.id]);
			const open = gaps.has(id);
			items.push({ id, open, count });
			if (!open) cursor = end;
		}
		while (cursor < end) items.push(rows[cursor++]!);
	}

	for (let i = 0; i < rows.length; i++) {
		const id = rows[i]!.id;
		if (!hits.has(id) && id !== show) continue;
		gap(i - 2);
		while (cursor <= i + 2 && cursor < rows.length) items.push(rows[cursor++]!);
	}
	gap(rows.length);
}

/**
 * 按原对话分段展示命中、相邻行和组标题，无关组保留手动展开入口
 * @param chat 筛选前的主线及各执行段
 * @param allowed 框选和仅看异常允许展示的活动，省略时允许全部
 * @param hits 真实命中项，不包含为帮助阅读而保留的活动
 * @param expanded 搜索期间手动调整的组状态
 * @param gaps 搜索期间手动展开的省略段
 * @param show 需要在原位临时展示的目标
 */
export function searchLines(chat: IConversation, allowed: ReadonlySet<string> | undefined, hits: ReadonlySet<string>,
	expanded: ReadonlyMap<string, boolean>, gaps: ReadonlySet<string>, show?: string) {
	const items: TChatLine[] = [];
	const opened = new Set<string>();
	for (const entry of chat.stream) {
		if (!("activities" in entry)) {
			if (entry.id === show || hits.size && (!allowed || allowed.has(entry.id))) items.push(entry);
			continue;
		}
		const reveal = !!show && chat.owner.get(show) === entry.id;
		if (!hits.size && !reveal) continue;
		const rows = allowed || !hits.size
			? entry.activities.filter(row => row.id === show || hits.size && allowed?.has(row.id))
			: entry.activities;
		if (!rows.length) continue;
		items.push(rows === entry.activities ? entry : { id: entry.id, activities: rows });

		// 无关组只有在用户主动打开时才显示其全部活动
		const matched = rows.some(row => hits.has(row.id));
		if (!(expanded.get(entry.id) ?? (matched || reveal))) continue;
		opened.add(entry.id);
		if (matched || reveal) appendContext(items, rows, hits, gaps, show);
		else for (const row of rows) items.push(row);
	}
	return { items, opened };
}

/**
 * 按对话中的实际显示顺序列出命中项，子代理活动跟随派发段
 * @param chat 按原始顺序及代理归属组装的对话
 * @param hits 当前范围内所有实际命中的行
 */
export function conversationHits(chat: IConversation, hits: ReadonlySet<string>) {
	const rows: IRow[] = [];
	for (const part of chat.stream) {
		if ("activities" in part) {
			for (const row of part.activities) if (hits.has(row.id)) rows.push(row);
		} else if (hits.has(part.id)) rows.push(part);
	}
	return rows;
}
