import type { VirtualItem } from "@tanstack/react-virtual";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { auxiliary, compactLines } from "./chat-lines.ts";
import type { IReadingOperation } from "./operation-members.ts";
export { expandableOperation, operationStep } from "./operation-members.ts";

/** 搜索时可原地展开的一段连续省略内容 */
interface IEventGap {
	/** 由视图和首尾活动标识确定的区段键 */
	key: string;

	/** 省略的活动总数，包含子树中的后代 */
	count: number;

	/** 是否已临时展开这段内容 */
	open: boolean;
}

/** 一项活动在当前展开、筛选和排序结果中的位置 */
export interface IOutlineItem extends IReadingOperation {
	/** 辅助组标题包含的原始活动，组内各行独立参与选择 */
	auxiliary?: IRow[];

	/** 实际深度，从根节点的 0 开始，不受名称列宽度限制 */
	level: number;

	/** 筛选后是否仍有子节点 */
	children: boolean;

	/** 子节点是否已折叠 */
	closed: boolean;

	/** 直接父项在可见列表中的下标，从 0 开始，根节点和平铺行省略 */
	parent?: number;

	/** 最后一个直接可见子项的下标，从 0 开始，叶节点和收起的分支省略 */
	lastChild?: number;

	/** 当前展开子树之后的第一个下标，可等于列表长度，叶节点和收起的分支省略 */
	end?: number;

	/** 省略按钮对应的区段，真实活动省略 */
	gap?: IEventGap;

	/** 无关分支的临时展开键，用户手动折叠的节点仍使用原有状态 */
	branch?: string;
}

/**
 * 标记被发言或操作直接说明的结构记录，保留异常、诊断和单独出现的模型事件
 * @param row 可能重复会话或发言信息的活动
 * @param warnings 应单列显示的诊断对象
 */
function structural(row: IRow, warnings: ReadonlySet<string>) {
	if (warnings.has(row.id) || row.auxiliaryKind || row.endpoints?.length || row.outcome && row.outcome !== "success" && row.outcome !== "unknown") return false;
	if (row.kind === "session" || row.kind === "turn") return true;
	return row.kind === "model" && !row.endpoints && !row.text && !row.attributes?.stopReason;
}

/**
 * 仅在定位到可收纳的记录时重新展开操作列表，普通点击不重建整份投影
 * @param row 当前选中或跨页定位的活动
 * @param warnings 应单列显示的诊断对象
 */
export function operationAnchor(row: IRow | undefined, warnings: ReadonlySet<string>) {
	return row && (structural(row, warnings) || auxiliary(row, warnings)) ? row.id : undefined;
}

/**
 * 按请求位置归并操作，范围外的回执不参与摘要，原始事件及其时间保持独立
 * @param rows 经过时钟、异常和结构化筛选的真实活动
 * @param expanded 手动展开的辅助组
 * @param warnings 警告或错误涉及的活动
 * @param hits 查询命中的活动，未查询时省略
 * @param reveal 需要临时展开的定位目标
 * @param inferred 是否收拢引擎核实的推断观察
 */
export function operationOutline(rows: IRow[], expanded: ReadonlySet<string>, warnings: ReadonlySet<string>,
	hits?: ReadonlySet<string>, reveal?: string, inferred = true) {
	const { items, results, members } = compactLines(rows, expanded, warnings, hits, reveal, inferred);
	const outline: IOutlineItem[] = [];
	const hasMessages = rows.some(row => row.kind === "message.user" || row.kind === "message.assistant");
	for (const [index, item] of items.entries()) {
		if ("kind" in item) {
			// 主会话与工作台标题重复，轮次和模型仅在紧邻同一执行者的发言或工具时省略
			if (hasMessages && structural(item, warnings) && !hits?.has(item.id) && item.id !== reveal) {
				const next = items[index + 1];
				if (item.kind === "session" || next && "kind" in next && next.actor === item.actor &&
					(item.kind === "turn" ? next.kind === "message.user" : next.kind === "message.assistant" || next.kind === "tool")) continue;
			}
			const result = results.get(item.id);
			outline.push({ row: item, result, members: members.get(item.id), level: 0, children: false, closed: false });
		} else if ("auxiliary" in item) {
			outline.push({ row: item.auxiliary[0]!, auxiliary: item.auxiliary, level: 0, children: false, closed: !item.open });
		}
	}
	return outline;
}

/**
 * 用两端的原始标识定位同一操作，区段按钮不能代替可选择的活动
 * @param item 虚拟列表中的一项
 * @param id 选择或跳转的原始活动标识
 */
export function containsEvent(item: IOutlineItem, id?: string) {
	return !!id && !item.gap && !item.auxiliary && (item.row.id === id || item.result?.id === id || !!item.members?.some(row => row.id === id));
}

/**
 * 判断行的任一端是否命中当前条件
 * @param item 当前操作或原始活动
 * @param hits 参与查询命中的活动标识
 */
export function eventHit(item: IOutlineItem, hits: ReadonlySet<string>) {
	return hits.has(item.row.id) || !!item.result && hits.has(item.result.id) || !!item.members?.some(row => hits.has(row.id));
}

/**
 * 逆序补齐各级父项的子树终点，使吸顶范围覆盖最后一个直接子项的所有后代
 * @param items 已按显示顺序排好并记录直接子项下标的列表
 */
export function finishOutline(items: IOutlineItem[]) {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i]!;
		if (item.lastChild !== undefined) item.end = items[item.lastChild]!.end ?? item.lastChild + 1;
	}
	return items;
}

/**
 * 在当前视图的真实顺序内保留命中前后各两项、发言和必要的上级
 * @param items 已完成排序和手动折叠的事件树或平铺列表
 * @param hits 实际命中活动，组合命中的两端均在其中
 * @param owner 真实活动到对话执行段的归属，纯事件会话为空
 * @param open 搜索期间临时展开的区段及无关分支
 * @param flat 是否只按平铺排序截取相邻项
 * @param show 从其他视图或详情临时定位的活动
 */
export function focusEvents(items: IOutlineItem[], hits: ReadonlySet<string>, owner: ReadonlyMap<string, string>,
	open: ReadonlySet<string>, flat: boolean, show?: string) {
	// 保留范围取并集，树形展示不跨过主线发言或轮次边界
	const keep = new Uint8Array(items.length);
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const id = item.row.id;
		const section = owner.get(id);
		if (!flat) {
			const visible = section ? open.has("grid:section:" + section) : owner.size > 0 || item.children && !item.level;
			if (visible || item.closed) keep[i] = 1;
		}
		if (!eventHit(item, hits) && !containsEvent(item, show)) continue;
		for (let n = Math.max(0, i - 2); n <= Math.min(items.length - 1, i + 2); n++) {
			if (flat || owner.get(items[n]!.row.id) === section) keep[n] = 1;
		}
	}

	// 逆序只访问一次父边，深层结果可带出窗口外的原请求，标记 2 表示至少有一个后代要显示
	for (let i = items.length - 1; i >= 0; i--) {
		const parent = items[i]!.parent;
		if (keep[i] && parent !== undefined) keep[parent] = 2;
	}

	const result: IOutlineItem[] = [];
	const parents: number[] = [];

	/**
	 * 用新位置重建父子索引，省略按钮可占据视觉位置但不会成为其他行的上级
	 * @param item 待显示的活动或区段首项
	 * @param gap 代替整段内容的展开按钮
	 * @param branch 由搜索自动收起的分支键
	 */
	function append(item: IOutlineItem, gap?: IEventGap, branch?: string) {
		const parent = parents[item.level - 1];
		const index = result.length;
		if (parent !== undefined) result[parent]!.lastChild = index;
		if (!gap) parents[item.level] = index;
		result.push({ row: item.row, result: item.result, members: item.members, auxiliary: item.auxiliary, level: item.level, children: !gap && item.children, parent, gap, branch,
			closed: branch ? !open.has(branch) : item.closed });
	}

	for (let i = 0; i < items.length;) {
		const item = items[i]!;
		if (keep[i]) {
			// 邻近分支没有要展示的后代时只保留根，显式展开后可以阅读完整子树
			const branch = item.end && keep[i] === 1 ? "grid:branch:" + item.row.id : undefined;
			append(item, undefined, branch);
			i++;
			if (branch) {
				if (open.has(branch)) for (let j = i; j < item.end!; j++) append(items[j]!);
				i = item.end!;
			}
			continue;
		}

		// 仅合并同一父项下连续省略的兄弟子树，按钮与相邻项沿用同一缩进
		let end = item.end ?? i + 1;
		while (end < items.length && !keep[end] && items[end]!.parent === item.parent) end = items[end]!.end ?? end + 1;
		if (end === i + 1) {
			append(item);
			i = end;
			continue;
		}
		const key = (flat ? "flat:" : "grid:gap:") + JSON.stringify([item.row.id, items[end - 1]!.row.id]);
		const expanded = open.has(key);
		append(item, { key, count: end - i, open: expanded });
		if (expanded) for (let j = i; j < end; j++) append(items[j]!);
		i = end;
	}
	return finishOutline(result);
}

/**
 * 判断事件首行下方是否需要显示完整路径、命令或脚本预览
 * @param row 当前事件的脱敏摘要
 */
export function hasEventBody(row: IRow) {
	return !!(row.activity?.path || row.activity?.command?.preview || row.activity?.script?.preview);
}

/**
 * 保留额外的命中上下文，完整路径中已直接高亮的片段无需另占一行
 * @param row 当前事件的脱敏摘要
 * @param match 当前查询返回的字段与命中片段
 */
export function eventExcerpt(row: IRow, match?: IRowMatch) {
	if (!match?.text) return;
	const path = row.activity?.path;
	if (path && (match.field === "path" || match.field === "input" || match.field === "receipt") && match.terms?.length) {
		const fragment = match.text.replace(/^…|…$/g, "");
		if (fragment && path.includes(fragment)) return;
	}
	return match;
}

/**
 * 估算未挂载的事件高度，较长路径及展开的命令在进入虚拟窗口后按实际高度校正
 * @param item 可见投影中的活动或省略按钮
 * @param unit 单行像素高度
 * @param match 当前活动的搜索命中
 */
export function eventHeight(item: IOutlineItem, unit: number, match?: IRowMatch) {
	if (item.gap) return unit;
	return unit * (1 + Number(hasEventBody(item.row)) + Number(!!eventExcerpt(item.row, match)));
}

/**
 * 复用虚拟列表的实测坐标，滚动定位、鼠标命中和树形参考线在路径换行后仍然对齐
 * @param rows 当前投影的所有虚拟行，离屏未测量的行使用估算高度
 */
export function eventLayout(rows: readonly Pick<VirtualItem, "start" | "size">[]) {
	const last = rows[rows.length - 1];
	const end = last ? last.start + last.size : 0;

	/**
	 * 取当前行上缘距列表起点的像素数
	 * @param index 从 0 开始的行号，列表长度表示内容终点
	 */
	function top(index: number) {
		return rows[index]?.start ?? end;
	}

	/**
	 * 按纵向坐标查找所在行
	 * @param offset 距列表起点的像素数
	 * @returns 从 0 开始的行号，超过末尾时返回列表长度
	 */
	function indexAt(offset: number) {
		if (offset <= 0) return 0;
		let low = 0, high = rows.length;
		while (low < high) {
			const mid = (low + high + 1) >>> 1;
			if (top(mid) <= offset) low = mid;
			else high = mid - 1;
		}
		return low;
	}

	return { top, indexAt, size: (i: number) => rows[i]!.size };
}
