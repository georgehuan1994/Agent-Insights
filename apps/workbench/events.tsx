import { getLocale, useLanguageVersion } from "./i18n.ts";
import { labelText, w } from "./messages.ts";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getCoreRowModel, useReactTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Checkbox } from "radix-ui";
import { Check, CaretDown, CaretRight, CaretUp, Alert, Columns, FlatList, Hierarchy, Search, X, groups } from "./icons.ts";
import type { IRow } from "../../packages/engine/protocol.ts";
import { duration, elapsed, group, IconButton, Popup, pref, ROW_HEIGHT, save, Status, Tabs, time } from "./display.tsx";
import { ActivityCaption, Chat, MessageDirectory } from "./chat.tsx";
import { activityLabel, activityTitle, failureKey, failuresIn, messageRole, type IReadingContext } from "./conversation.ts";
import { inspect, move, restored, select, switchView, useApp, useMatches, views, type ILoaded } from "./model.ts";
import { eventSections, ReadingBar, SectionToggle, type IEventSection } from "./reading.tsx";
import { Files, Stats, type IView } from "./views.tsx";
import "./explorer.css";
import "./events.css";

const standard = [
	["title", "名称", 160], ["start", "开始", 112], ["duration", "耗时", 78], ["outcome", "状态", 64],
	["actor", "执行者", 104], ["kind", "类型", 94], ["sequence", "序号", 64]
] as const;
const defaults = ["start", "duration", "outcome"];

// 每级给折叠按钮和上级图标轴之间留出 8px，避免三角紧贴竖线
const indent = 24;

/** 一项活动在当前展开、筛选和排序结果中的位置 */
interface IOutlineItem {
	/** 原始活动摘要 */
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
}

/**
 * 读取排序及自定义列使用的标量
 * @param item 对象摘要
 * @param column 列键，扩展字段以 $ 开头
 */
function value(item: IRow, column: string) {
	if (column.startsWith("$")) return item.attributes?.[column.slice(1)];
	if (column === "title") return activityTitle(item);
	if (column === "duration") return elapsed(item);
	return item[column as keyof IRow];
}

/**
 * 为每项保留确定的上级，循环归属不会进入无限递归
 * @param data 父级索引
 * @param items 筛选后的目标
 * @param folded 折叠项
 * @param flat 是否直接使用顺序展示
 * @param order 排序依据
 * @param show 强制展示的对象
 * @returns 可见活动及其父子下标，供键盘导航和当前分支定位使用
 */
export function outline(data: ILoaded, items: IRow[], folded: Set<string>, flat: boolean, order: string, show?: string) {
	const result: IOutlineItem[] = [];
	const ids = new Set(items.map(r => r.id));
	const forced = new Set<string>();
	if (show && data.byId.has(show)) ids.add(show);
	if (flat) {
		const sorted = [...ids].map(id => data.byId.get(id)!);
		const sign = order.startsWith("-") ? -1 : 1;
		const column = order.replace(/^-/, "");
		if (order) sorted.sort((a, b) => {
			if (column === "start" && a.clock !== b.clock) return (a.clock ?? "unix").localeCompare(b.clock ?? "unix");
			const x = value(a, column), y = value(b, column);
			if (x === undefined || y === undefined) return +(x === undefined) - +(y === undefined);
			return sign * (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y)));
		});
		for (const row of sorted) result.push({ row, level: 0, children: false, closed: false });
		return result;
	}

	// 纳入命中目标的祖先，但不将祖先计入分析结果
	for (const id of ids) {
		const p = data.parent.get(id);
		if (p) ids.add(p);
	}
	for (let id = show; id && !forced.has(id); id = data.parent.get(id)) forced.add(id);
	const children = new Map<string, IRow[]>();
	const stack: [row:IRow, parent?:number][] = [];
	for (const row of data.rows) {
		if (!ids.has(row.id)) continue;
		const parent = data.parent.get(row.id);
		if (!parent) stack.push([row]);
		else {
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent)!.push(row);
		}
	}
	const seen = new Set<string>();
	stack.reverse();
	while (stack.length) {
		const [row, parent] = stack.pop()!;
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const nested = children.get(row.id);
		const closed = folded.has(row.id) && (!forced.has(row.id) || row.id === show);

		// 每个直接子项入表时更新一次终点，悬停和虚拟滚动无需遍历整棵子树
		const index = result.length;
		const level = parent === undefined ? 0 : result[parent]!.level + 1;
		if (parent !== undefined) result[parent]!.lastChild = index;
		result.push({ row, level, children: !!nested, closed, parent });
		if (nested && !closed) {
			for (let i = nested.length - 1; i >= 0; i--) stack.push([nested[i]!, index]);
		}
	}

	// 最后一个直接子项也可能带有后代，逆序继承其终点，让吸顶范围覆盖完整子树
	for (let i = result.length - 1; i >= 0; i--) {
		const item = result[i]!;
		if (item.lastChild !== undefined) item.end = result[item.lastChild]!.end ?? item.lastChild + 1;
	}
	return result;
}

/**
 * 判断该层祖先是否已由顶部的对话上下文代替
 * @param row 当前活动的真实上级
 * @param scope 首条正文对应的主线发言
 */
function inReadingBar(row: IRow, scope?: IReadingContext) {
	return !!(scope?.question || scope?.assistant || scope?.supplement) &&
		(row.kind === "session" || row === scope.turn || row === scope.question);
}

/**
 * 预留当前对话的固定行，限制其余吸顶祖先最多占列表高度的三分之一
 * @param height 事件列表的可见高度，单位为像素
 * @param scope 目标行此前可确认的发言
 */
function branchCapacity(height: number, scope?: IReadingContext) {
	const reserve = Number(!!(scope?.question || scope?.supplement)) + Number(!!scope?.assistant);
	return Math.max(0, Math.min(5, Math.floor(height / (3 * ROW_HEIGHT))) - reserve);
}

/**
 * 计算表头下方从外到内的吸顶分支，仅检查顶部几行及其父项
 * @param items 当前筛选和展开后的树形投影
 * @param offset 列表纵向滚动距离，单位为像素
 * @param capacity 视口允许固定的最大行数，平铺或对话视图为 0
 * @param scope 首行所在的对话上下文，已显示的轮次和提问无须再固定一次
 * @returns 从外层到内层的行下标，列表顶部或没有展开的祖先时为空
 */
function stickyPath(items: IOutlineItem[], offset: number, capacity: number, scope?: IReadingContext) {
	const path: number[] = [];
	if (offset <= 0 || !capacity) return path;

	// 只允许已经到达视口顶部的父项吸顶，避免把其他分支提前移到表头
	const first = Math.floor(offset / ROW_HEIGHT);
	const item = items[first];
	if (!item) return path;
	let index = item.end === undefined ? item.parent : first;
	while (index !== undefined && path.length < capacity) {
		if (!inReadingBar(items[index]!.row, scope)) path.push(index);
		index = items[index]!.parent;
	}

	// 多层分支同时结束时，内层先被顶出，下一行父项到达空余位置后再接替
	path.reverse();
	while (path.length && items[path.at(-1)!]!.end! < first + path.length) path.pop();
	while (path.length < capacity) {
		const next = first + path.length;
		const candidate = items[next];
		if (!candidate?.end || inReadingBar(candidate.row, scope) || path.at(-1) === next) break;
		if (path.length && candidate.parent !== path.at(-1)) break;
		path.push(next);
	}
	return path;
}

/**
 * 在滚动内容中绘制一条参考线，两端的行移出虚拟渲染区后仍保留正确的位置
 * @param items 当前可见活动
 * @param index 指针所在行或当前选中行的下标
 * @param limit 名称列能完整容纳的缩进层数
 */
function branchGuide(items: IOutlineItem[], index: number, limit: number) {
	// 展开的父项显示自己的分支，叶节点和已折叠的节点显示所属分支
	const item = items[index];
	const owner = item?.lastChild !== undefined ? index : item?.parent;
	if (owner === undefined) return null;
	const { level, lastChild } = items[owner]!;
	if (level >= limit || lastChild === undefined) return null;

	// 线从 16px 图标下缘留出 1px，延伸到最后一个直接子项的行中点
	const gap = 9;
	return <span className="tree-guide" aria-hidden="true" style={{
		marginLeft: level * indent, top: owner * ROW_HEIGHT + ROW_HEIGHT / 2 + gap, height: (lastChild - owner) * ROW_HEIGHT - gap
	}}/>;
}

/**
 * 由表格管理可见列及排序状态，耗时、时钟域和层级顺序沿用工作台的投影规则
 * @param rows 匹配查询和区间的活动摘要
 * @param extensions 来源注册的列定义
 * @param compact 扣除两侧面板和窄栏后，是否使用紧凑列偏好
 */
function useEventTable(rows: IRow[], extensions: IView["extensions"], compact: boolean) {
	const order = useApp(s => s.at.sort);
	const [wide, setWide] = useState(() => pref("columns", defaults));
	const [narrow, setNarrow] = useState(() => pref("columns.compact", wide.filter(k => k !== "start")));
	const visible = compact ? narrow : wide;
	const sorting: SortingState = order ? [{ id: order.replace(/^-/, ""), desc: order.startsWith("-") }] : [];

	// 插件字段使用独立前缀，避免与内置列同名
	const language = useLanguageVersion();
	const columns = useMemo<ColumnDef<IRow>[]>(() => {
		const fields = [...standard, ...(extensions?.columns ?? []).map(c => ["$" + c.field, c.title, 104] as const)];
		return fields.map(([id, header, size]) => ({
			id, header: id.startsWith("$") ? header : labelText(header), size, accessorFn: row => value(row, id), enableHiding: id !== "title", sortDescFirst: false
		}));
	}, [extensions, language]);
	const columnVisibility = Object.fromEntries(columns.map(c => [c.id!, c.id === "title" || visible.includes(c.id!)]));

	// 只生成表头和列模型，虚拟行直接引用已有活动，避免重复构造十万个表格行对象
	return useReactTable({
		data: rows, columns, getCoreRowModel: getCoreRowModel(), manualSorting: true, enableMultiSort: false,
		state: { sorting, columnVisibility },
		onSortingChange: change => {
			const [next] = typeof change === "function" ? change(sorting) : change;
			move({ flat: true, sort: next ? (next.desc ? "-" : "") + next.id : "" });
		},
		onColumnVisibilityChange: change => {
			const next = typeof change === "function" ? change(columnVisibility) : change;
			const keys = new Set(visible);

			// 保留其他来源的自定义列，即使当前插件没有注册同名字段
			for (const [key, enabled] of Object.entries(next)) {
				if (key === "title") continue;
				if (enabled) keys.add(key);
				else keys.delete(key);
			}
			const updated = [...keys];
			if (compact) setNarrow(updated);
			else setWide(updated);
			save(compact ? "columns.compact" : "columns", updated);
		}
	});
}

/**
 * 按列格式化摘要，状态沿用检查器和统计视图的图标语义
 * @param row 活动摘要
 * @param key 可见列键，如 `$stage`
 */
function cell(row: IRow, key: string) {
	// 单个模型轮次时间戳只能定位记录，工具提议显示关联执行的实际计时
	if (key === "start" || key === "duration") {
		const text = key === "start" ? time(row) : duration(elapsed(row));
		if (row.kind === "model" && typeof row.attributes?.roundTimestamp === "number") {
			return <span title={w("modelTurnTimestampOnlyDurationIsUnavailable")}>{text}</span>;
		}
		if (row.attributes?.timingSource === "toolInvocationSerialized") return <span title={w("timingFromTheRelatedVsCodeTool")}>{text}</span>;
		return text;
	}
	if (key === "outcome") return <Status value={row.outcome}/>;
	return String(value(row, key) ?? "—");
}

/**
 * 控制事件列的显示，切换到其他视图时随工具栏一起关闭
 * @param props 可供切换的列定义及当前可见性
 */
function ColumnPicker({ table }: {
	/** 当前事件表的列模型 */
	table: ReturnType<typeof useEventTable>;
}) {
	const [menu, setMenu] = useState(false);
	return <Popup label={w("customizeColumns")} icon={Columns} open={menu} onOpenChange={setMenu}>
		{table.getAllLeafColumns().filter(c => c.getCanHide()).map(c => <label key={c.id}>
			<Checkbox.Root className="checkbox" checked={c.getIsVisible()} onCheckedChange={checked => c.toggleVisibility(checked === true)}>
				<Checkbox.Indicator><Check/></Checkbox.Indicator>
			</Checkbox.Root>
			{String(c.columnDef.header)}
		</label>)}
	</Popup>;
}

/**
 * 虚拟化展示事件树和平铺列表，将焦点留在滚动容器，避免选中的行卸载后无法继续按键导航
 * @param props 快照、命中结果、可见列及窄屏策略
 */
function Grid({ data, rows, hits, table, selectEvent, searching }: {
	/** 快照及其索引 */
	data: ILoaded;

	/** 当前范围的活动 */
	rows: IRow[];

	/** 区分搜索命中与为保持层级临时展示的活动 */
	hits: ReadonlySet<string>;

	/** 管理可见列和排序状态的表格 */
	table: ReturnType<typeof useEventTable>;

	/** 点击事件时同步详情和时间轴视窗 */
	selectEvent: (id: string) => void;

	/** 是否还在等待当前查询结果 */
	searching: boolean;
}) {
	const at = useApp(s => s.at);
	const id = useId();
	const scroller = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	const pointer = useRef<number | null>(null);
	const [hovered, setHovered] = useState(-1);

	// 常规选择只移动焦点，不重建十万行的树形投影
	const sections = useMemo(() => eventSections(data.chat, hits), [data.chat, hits]);
	const show = at.reveal && ((!at.flat && (at.folded.size || at.collapsed?.size)) || !hits.has(at.selected)) ? at.selected : undefined;
	const forcedGroup = show && data.chat.owner.get(show);

	// 收起执行段只隐藏这一段的活动，真实的父子关系仍交给事件树处理
	const items = useMemo(() => {
		const visible = !at.flat && at.collapsed?.size ? rows.filter(row => {
			const group = data.chat.owner.get(row.id);
			return !group || group === forcedGroup || !at.collapsed!.has(group) || !sections.byGroup.has(group);
		}) : rows;
		return outline(data, visible, at.folded, at.flat, at.sort, show);
	}, [data, rows, at.folded, at.collapsed, at.flat, at.sort, show, forcedGroup, sections]);
	const getKey = useMemo(() => (index: number) => items[index]!.row.id, [items]);
	const list = useVirtualizer({
		count: items.length, getScrollElement: () => scroller.current, estimateSize: () => ROW_HEIGHT,
		overscan: 12, getItemKey: getKey
	});
	const current = useMemo(() => items.findIndex(item => item.row.id === at.selected), [items, at.selected]);
	const virtual = list.getVirtualItems();

	// 筛选保留的上级不计入命中，顶部用第一条实际匹配的活动确定前文
	const offset = list.scrollOffset ?? 0;
	const top = Math.floor(offset / ROW_HEIGHT);
	const height = list.scrollRect?.height ?? 0;
	const bottom = Math.min(items.length, Math.ceil((offset + height) / ROW_HEIGHT));
	let start = top;
	while (start < bottom && !hits.has(items[start]!.row.id) && items[start]!.row.id !== show) start++;

	// 提问与进度替代会话和轮次的固定位置，深层调用优先保留最近的父级
	const context = data.chat.context.get(items[start]?.row.id ?? "");
	const capacity = at.flat ? 0 : branchCapacity(height, context);
	const sticky = stickyPath(items, offset, capacity, context);
	const firstBody = start < bottom ? items[Math.max(start, top + sticky.length)]?.row : undefined;
	const reading = firstBody && data.chat.context.get(firstBody.id);
	const sectionId = firstBody && data.chat.owner.get(firstBody.id);

	// 仅补回虚拟范围之外的祖先，范围内的行在原位置吸顶，保留唯一的实体标识和键盘焦点
	const first = virtual[0]?.index ?? 0;
	const mounted = sticky.length ? [
		...sticky.filter(index => index < first).map(index => ({ index, key: getKey(index), start: index * ROW_HEIGHT })),
		...virtual
	] : virtual;

	/**
	 * 计算目标行刚好露在吸顶祖先下方时的纵向滚动距离
	 * @param index 目标在当前树形投影中的下标
	 * @returns 距离列表顶部的像素数
	 */
	function branchOffset(index: number) {
		const item = items[index]!;
		const scope = data.chat.context.get(item.row.id);

		// 跨页首帧虚拟列表可能尚未收到尺寸，按真实视口和目标前文预留父项空间
		const limit = branchCapacity(scroller.current?.clientHeight ?? height, scope);
		let depth = 0;
		for (let i = item.parent; i !== undefined && depth < limit; i = items[i]!.parent) {
			if (!inReadingBar(items[i]!.row, scope)) depth++;
		}
		return Math.max(0, index - depth) * ROW_HEIGHT;
	}

	// 跨页定位使用真实活动标识，目标藏在收起的段或分支中时只滚到最近的可见上级
	const destination = useMemo(() => {
		if (!at.reading) return -1;
		if (at.flat) return items.findIndex(item => item.row.id === at.reading);
		const segment = sections.byGroup.get(data.chat.owner.get(at.reading) ?? "");
		const target = segment && at.collapsed?.has(segment.id) && forcedGroup !== segment.id
			? segment.message.id : at.reading;
		const parents = new Set<string>();
		for (let id: string | undefined = target; id; id = data.parent.get(id)) parents.add(id);
		return items.findLastIndex(item => parents.has(item.row.id));
	}, [at.reading, at.collapsed, at.flat, forcedGroup, sections, data, items]);

	// 前进或后退优先恢复原阅读位置，清除一次性阅读目标不应跳回离屏的旧选择
	const last = useRef(at);
	useLayoutEffect(() => {
		if (searching) return;
		const previous = last.current;
		last.current = at;
		const pos = restored("scroll");
		if (pos !== undefined) list.scrollToOffset(pos);
		else if (destination >= 0) list.scrollToOffset(branchOffset(destination));
		else if (previous.reading && !at.reading && previous.selected === at.selected && previous.jump === at.jump) return;
		else if (current < 0) list.scrollToOffset(0);
		else {
			// 向上浏览时给目标的祖先预留空间，向下仍由虚拟列表按下边缘定位
			const top = branchOffset(current);
			if (capacity && top < (list.scrollOffset ?? 0)) list.scrollToOffset(top);
			else list.scrollToIndex(current, { align: "auto" });
		}
	}, [current, at.selected, at.view, at.jump, list, destination, searching]);

	/**
	 * 在固定行高的事件树中定位指针，滚动后按相同视口坐标重新计算
	 * @param y 指针相对视口顶部的位置，单位为像素，移出或使用键盘时传入 null
	 */
	function point(y: number | null) {
		pointer.current = y;
		const el = scroller.current;
		if (!el || y === null || at.flat) {
			setHovered(-1);
			return;
		}

		// 子树末尾会把吸顶行逐步顶出，已露出的下一分支按原始滚动坐标命中
		const offset = y - el.getBoundingClientRect().top;
		const natural = Math.floor((offset + el.scrollTop) / ROW_HEIGHT);
		const owner = sticky[Math.floor(offset / ROW_HEIGHT)];
		if (offset < 0 || offset >= el.clientHeight) setHovered(-1);
		else setHovered(owner !== undefined && natural < items[owner]!.end! ? owner : natural);
	}

	/**
	 * 切换父节点的展开状态，收起选中项所在分支时将选择留在可见的父节点
	 * @param index 父节点在可见列表中的下标，从 0 开始
	 */
	function fold(index: number) {
		const { row, closed } = items[index]!;
		const folded = new Set(at.folded);
		if (closed) folded.delete(row.id);
		else {
			// 收起后这一行不再吸顶，先回到原分支位置使折叠按钮仍可操作
			if (sticky.includes(index)) list.scrollToOffset(branchOffset(index));
			folded.add(row.id);
			for (let p = items[current]?.parent; p !== undefined; p = items[p]!.parent) {
				if (p === index) return select(row.id, false, { folded });
			}
		}
		move({ folded, reveal: false });
	}

	/**
	 * 手动收起或展开一段发言后的活动，收起时保留发言作为继续阅读的入口
	 * @param section 当前发言及其执行段
	 */
	function toggleSection(section: IEventSection) {
		const collapsed = new Set(at.collapsed);
		const close = forcedGroup === section.id || !collapsed.has(section.id);
		if (close) collapsed.add(section.id);
		else collapsed.delete(section.id);
		scroller.current?.focus({ preventScroll: true });

		// 只有被收起的选中项需要改选发言，其他情况下保留详情
		if (close && data.chat.owner.get(at.selected) === section.id) select(section.message.id, false, { collapsed });
		else move({ collapsed, reveal: false, reading: section.message.id });
	}

	/**
	 * 在可见树中逐行导航，只有回车才要求展开独立检查器
	 * @param e 事件列表接收的键盘事件
	 */
	function navigate(e: KeyboardEvent<HTMLDivElement>) {
		if (!items.length || e.altKey || e.ctrlKey || e.metaKey) return;
		if (e.target !== scroller.current && e.key === "Enter") return;
		const item = items[current];
		if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			if (at.flat || !item) return;
			e.preventDefault();
			point(null);
			if (item.children && item.closed === (e.key === "ArrowRight")) fold(current);
			else if (e.key === "ArrowRight" && item.lastChild !== undefined) select(items[current + 1]!.row.id);
			else if (e.key === "ArrowLeft" && item.parent !== undefined) select(items[item.parent]!.row.id, true);
			return;
		}
		if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter"].includes(e.key)) return;
		e.preventDefault();
		point(null);
		if (e.key === "Enter") {
			if (!item) select(items[0]!.row.id);
			inspect();
			return;
		}
		const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : current + (e.key === "ArrowDown" ? 1 : -1);
		select(items[Math.max(0, Math.min(items.length - 1, next))]!.row.id);
	}

	// 标题列占剩余空间，扩展列在列表内横向滚动，表头同步相同的水平偏移
	const columns = table.getVisibleLeafColumns();
	const fields = columns.slice(1);
	const template = { gridTemplateColumns: ["minmax(0,1fr)", ...fields.map(c => c.getSize() + "px")].join(" ") };
	const minWidth = columns.reduce((sum, c) => sum + c.getSize(), 0);

	// 窄列优先保留图标与标题空间，缩进上限只影响显示，不改变层级和导航
	const titleWidth = columns[0]!.getSize() + Math.max(0, (list.scrollRect?.width ?? 0) - minWidth);
	const limit = Math.max(0, Math.min(6, Math.floor((titleWidth - 158) / indent)));
	const target = items[hovered] ? hovered : current;
	return <div className="grid-wrap">
		<div className="event-header" ref={header} onScroll={e => {
			if (scroller.current) scroller.current.scrollLeft = e.currentTarget.scrollLeft;
		}}>
			<div className="grid-head" style={{ ...template, minWidth }}>
				{columns.map(column => {
					const sort = column.getIsSorted();
					const label = String(column.columnDef.header);
					return <button key={column.id} data-column={column.id} onClick={column.getToggleSortingHandler()}
						title={w("sortBy") + label + w("inAFlatList")} aria-label={label + (sort ? sort === "asc" ? w("ascending") : w("descending") : "")}>
						<span className="truncate">{label}</span>{sort && (sort === "asc" ? <CaretUp/> : <CaretDown/>)}
					</button>;
				})}
			</div>
		</div>
		{firstBody && reading && <ReadingBar context={reading} first={firstBody} flat={at.flat}
			section={!at.flat && sectionId ? sections.byGroup.get(sectionId) : undefined} toggle={toggleSection}/>}
		<div id="events" ref={scroller} tabIndex={0} role="tree" aria-label={w("eventList")}
			aria-activedescendant={mounted.some(v => v.index === current) ? id + current : undefined}
			className="scroll event-list" onKeyDown={navigate}
			onPointerMove={e => {if (!at.flat && e.pointerType !== "touch") point(e.clientY);}}
			onPointerLeave={() => point(null)}
			onScroll={e => {
				if (header.current) header.current.scrollLeft = e.currentTarget.scrollLeft;
				if (pointer.current !== null) point(pointer.current);
			}}>
			{!items.length && <p className="empty">{data.rows.length ? w("noMatchingActivities") : w("noActivitiesInThisSession")}</p>}
			<div style={{ height: list.getTotalSize(), position: "relative", minWidth }}>
				{!at.flat && branchGuide(items, target, limit)}
				{mounted.map(v => {
					const { row, level, children, closed } = items[v.index]!;
					const [title, icon] = groups[group(row)]!;
					const selected = row.id === at.selected;
					const style = { transform: "translateY(" + v.start + "px)" };
					const label = activityLabel(row, data.chat);
					const section = at.flat ? undefined : sections.byMessage.get(row.id);

					// 吸顶行沿用普通行的列、选择和折叠操作，只改变定位方式
					const slot = sticky.indexOf(v.index);
					const position = slot < 0 ? style : { top: slot * ROW_HEIGHT };
					const event = <div key={v.key} id={id + v.index} className={"event " + (slot < 0 ? "virtual" : "sticky") + (hits.has(row.id) ? "" : " context")} style={{ ...position, ...template }}
						role="treeitem" aria-selected={selected} aria-level={level + 1} aria-expanded={children ? !closed : undefined} data-entity={row.id}
						data-reading={slot < 0 && (hits.has(row.id) || row.id === show) ? row.id : undefined}
						data-revealed={!hits.has(row.id) && row.id === show || undefined}
						data-speaker={data.chat.delegated.has(row.id) ? undefined : messageRole(row)}
						onClick={() => {
							scroller.current?.focus({ preventScroll: true });
							if (slot >= 0 && selected) list.scrollToOffset(branchOffset(v.index));
							selectEvent(row.id);
						}}
						onDoubleClick={() => children ? fold(v.index) : inspect()}>
						<div className="event-name" data-role={messageRole(row)} title={labelText(title) + " · " + label} style={{ marginLeft: Math.min(level, limit) * indent }}>
							{children ? <button className="fold" tabIndex={-1} aria-label={closed ? w("expand") : w("collapse")} onClick={e => {
								e.stopPropagation();
								scroller.current?.focus({ preventScroll: true });
								fold(v.index);
							}}>{closed ? <CaretRight weight="fill"/> : <CaretDown weight="fill"/>}</button> : <span className="fold" aria-hidden="true"/>}
							<span className="event-icon">{icon}</span>
							<ActivityCaption row={row} chat={data.chat}/>
							{section && <SectionToggle section={section} closed={!!at.collapsed?.has(section.id) && forcedGroup !== section.id}
								toggle={() => toggleSection(section)}/>}
						</div>
						{fields.map(c => <span key={c.id} data-column={c.id} className={"truncate" + (c.id === "outcome" ? "" : " mono")}>
							{cell(row, c.id)}
						</span>)}
					</div>;
					if (slot < 0) return event;

					// 由浏览器在子树范围内逐像素吸顶，外层优先遮住正在退出的内层
					const end = items[v.index]!.end!;
					return <div key={v.key} className={slot === sticky.length - 1 ? "event-scope last" : "event-scope"} style={{
						top: v.start, height: (end - v.index) * ROW_HEIGHT, zIndex: 2 + sticky.length - slot
					}}>{event}</div>;
				})}
			</div>
		</div>
	</div>;
}

/**
 * 在活动查询和区间的交集上独立切换异常筛选，四个视图共用同一组命中
 * @param props 工作台索引、当前时钟及来源扩展
 */
export function Browser(props: Omit<IView, "rows"> & {
	/** 选中活动并按原有缩放定位到对应轨道 */
	selectEvent: (id: string) => void;
}) {
	const { data, axis, extensions } = props;
	const at = useApp(s => s.at);
	const { matches, searching } = useMatches(data.snap.id, at.query);
	const [previous, setPrevious] = useState("");
	const [jump, setJump] = useState<1 | -1>();

	// 先按时钟域和查询取交集，再由同一份异常列表提供计数、过滤和跳转
	const matching = useMemo(() => {
		if (!matches && !at.range) return data.rows;
		return data.rows.filter(row => {
			if (matches && !matches.has(row.id)) return false;
			if (!at.range) return true;
			const point = axis.points.get(row.id);
			return point && point[0] <= at.range[1] && point[1] >= at.range[0];
		});
	}, [data.rows, matches, axis, at.range]);
	const language = useLanguageVersion();
	const failures = useMemo(() => failuresIn(matching), [matching, language]);
	const bad = failures.targets;
	const rows = at.exceptions ? failures.matched : matching;
	const hits = useMemo(() => new Set(rows.map(row => row.id)), [rows]);
	const outside = !searching && !!at.selected && !hits.has(at.selected);
	const browser = useRef<HTMLElement>(null);
	const [compact, setCompact] = useState(false);
	useLayoutEffect(() => {
		// 侧栏和检查器可以独立调宽，事件列按实际剩余宽度切换，保留两套列偏好
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setCompact(entry.contentRect.width <= 560);
		});
		observer.observe(browser.current!);
		return () => observer.disconnect();
	}, []);
	const table = useEventTable(rows, extensions, compact);

	/**
	 * 按执行顺序循环定位异常，同一序号的多个异常也能逐项访问
	 * @param back 是否向前查找
	 */
	function exception(back: boolean) {
		const current = data.byId.get(at.selected);
		const index = current ? bad.findIndex(r => failureKey(r) === failureKey(current)) : -1;
		const sequence = data.byId.get(at.selected)?.sequence ?? -Infinity;
		const next = index >= 0 ? bad[(index + (back ? -1 : 1) + bad.length) % bad.length] :
			back ? bad.findLast(r => r.sequence < sequence) ?? bad.at(-1) : bad.find(r => r.sequence > sequence) ?? bad[0];
		if (next) select(next.id, true, { view: at.view === "对话" ? "对话" : "事件" });
	}

	/**
	 * 更新查询文本，保留独立设置的时间区间与异常条件
	 * @param q 结构化查询或自由文本，如 `type:command status:success`
	 */
	function query(q: string) {
		setJump(undefined);
		move({ query: q, reveal: false });
	}

	// 输入后立即按回车时等本次查询返回，再在命中集合中定位
	useEffect(() => {
		if (!jump || searching) return;
		setJump(undefined);
		if (!rows.length) return;
		const index = rows.findIndex(x => x.id === at.selected);
		const next = index < 0 ? jump === 1 ? 0 : rows.length - 1 : (index + jump + rows.length) % rows.length;
		select(rows[next]!.id, true);
	}, [jump, searching, rows, at.selected]);

	const targets = ["type:tool", "status:failed", "duration:>2s", "agent:", "model:", "file:", ...(extensions?.fields ?? []).filter(f => f.searchable).map(f => f.id + ":")];
	return <section className="browser" ref={browser}>
		<Tabs items={views} label={w("analysisViews")} value={at.view} onChange={switchView} content={<>
			<div className="bar search">
				<div className="input">
					<Search/>
					<input id="query" type="search" list="syntax" aria-label={w("filterActivities")} placeholder={w("filterActivities")} value={at.query}
						onFocus={() => setPrevious(at.query)} onChange={e => query(e.target.value)}
						onKeyDown={e => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								query(previous);
								e.currentTarget.blur();
							}
							if (e.key === "Enter") setJump(e.shiftKey ? -1 : 1);
						}}/>
					{at.query && <IconButton label={w("clearFilter")} icon={X} onClick={() => {query(""); document.getElementById("query")?.focus();}}/>}
				</div>
				<datalist id="syntax">{targets.map(v => <option key={v} value={v}/>)}</datalist>
				<small className="mono match-count" title={w("matchesInScope")} role="status">{searching ? "…" : rows.length.toLocaleString(getLocale())}</small>
				<button className="exceptions" aria-label={w("issuesOnly")} aria-pressed={at.exceptions} title={w("issuesOnlyFailedOrDenied") + failures.label}
					onClick={() => move({ exceptions: !at.exceptions, reveal: false })}>
					<Alert className={bad.length && !searching ? "failed" : ""}/>{w("issuesLabel")}{searching ? "…" : bad.length.toLocaleString(getLocale())}
				</button>
				<IconButton label={w("previousIssue")} icon={CaretUp} disabled={!bad.length || searching} onClick={() => exception(true)}/>
				<IconButton label={w("nextIssue")} icon={CaretDown} disabled={!bad.length || searching} onClick={() => exception(false)}/>
			</div>
			{at.view === "文件" ? <Files rows={rows} {...props}/> : at.view === "统计" ? <Stats rows={rows} {...props}/> :
				at.view === "对话" ? data.chat.messages.length ? <Chat key={data.snap.id} data={data} hits={hits} searching={searching}/> :
					<div className="empty">{w("noMainConversationInThisSession")}
						<button className="view-events" onClick={() => move({ view: "事件", reveal: true }, true)}>{w("showEvents")}</button>
					</div> :
				<Grid key={at.view} data={data} rows={rows} hits={hits} table={table} selectEvent={props.selectEvent} searching={searching}/>}
		</>}>
			{outside && <small className="outside" title={w("theSelectedActivityIsOutsideTheFilter")}>{w("outsideFilter")}</small>}
			{at.view === "对话" && data.chat.messages.length > 0 && <MessageDirectory key={data.snap.id} messages={data.chat.messages}/>}
			{at.view === "事件" && <>
				<IconButton label={at.flat ? w("switchToTreeView") : w("switchToFlatView")} icon={at.flat ? Hierarchy : FlatList} onClick={() => move({ flat: !at.flat, sort: "" })}/>
				<ColumnPicker table={table}/>
			</>}
		</Tabs>
	</section>;
}
