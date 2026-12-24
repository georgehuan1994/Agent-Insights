import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";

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
export interface IOutlineItem {
	/** 原始活动摘要，省略按钮借用区段首项确定位置，不参与选择 */
	row: IRow;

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
		if (!hits.has(id) && id !== show) continue;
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
		result.push({ row: item.row, level: item.level, children: !gap && item.children, parent, gap, branch,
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
 * 按命中摘录预留第二行，虚拟列表、鼠标定位和树形参考线共用同一套像素坐标
 * @param items 当前可见投影，含省略按钮
 * @param unit 单行像素高度
 * @param matches 各活动的命中说明，未搜索关键词时使用等高快速路径
 */
export function eventLayout(items: IOutlineItem[], unit: number, matches?: ReadonlyMap<string, IRowMatch>) {
	const offsets = matches && new Float64Array(items.length + 1);
	if (offsets && matches) {
		for (const [i, item] of items.entries()) {
			const double = !item.gap && matches.get(item.row.id)?.text;
			offsets[i + 1] = offsets[i]! + (double ? 2 : 1) * unit;
		}
	}

	/**
	 * 取当前行上缘距列表起点的像素数
	 * @param index 从 0 开始的行号，列表长度表示内容终点
	 */
	function top(index: number) {
		return offsets ? offsets[index]! : index * unit;
	}

	/**
	 * 按纵向坐标查找所在行
	 * @param offset 距列表起点的像素数
	 * @returns 从 0 开始的行号，超过末尾时返回列表长度
	 */
	function indexAt(offset: number) {
		if (offset <= 0) return 0;
		if (!offsets) return Math.min(items.length, Math.floor(offset / unit));
		let low = 0, high = items.length;
		while (low < high) {
			const mid = (low + high + 1) >>> 1;
			if (offsets[mid]! <= offset) low = mid;
			else high = mid - 1;
		}
		return low;
	}

	return { top, indexAt, size: (i: number) => top(i + 1) - top(i) };
}
