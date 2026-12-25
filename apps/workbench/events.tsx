import { getLocale, tr, useLanguageVersion } from "./i18n.ts";
import { pagesMode } from "./host.ts";
import { labelText, quantity, w } from "./messages.ts";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getCoreRowModel, useReactTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Checkbox } from "radix-ui";
import { Check, CaretDown, CaretRight, CaretUp, Alert, Columns, FlatList, Hierarchy, Search, X, groups } from "./icons.ts";
import type { IRow } from "../../packages/engine/protocol.ts";
import { duration, elapsed, group, IconButton, Popup, pref, ROW_HEIGHT, save, Status, Tabs, time } from "./display.tsx";
import { ActivityCaption, Chat, MessageDirectory } from "./chat.tsx";
import { ActivityBody, activityHeading } from "./activity-summary.tsx";
import { activityLabel, activityTitle, failureKey, failuresIn, messageRole, type IReadingContext } from "./conversation.ts";
import { browseSearch, changeQuery, inspect, move, restored, select, switchView, toggleSearchGap, useApp, useMatches, views, type ILoaded } from "./model.ts";
import { conversationHits, matchingRows } from "./search-results.ts";
import { eventSections, ReadingBar, SectionToggle, type IEventSection } from "./reading.tsx";
import { Files, Stats, type IView } from "./views.tsx";
import { containsEvent, eventExcerpt, eventHeight, eventHit, eventLayout, finishOutline, focusEvents, hasEventBody, operationAnchor, operationOutline, type IOutlineItem } from "./event-search.ts";
import { EventOperation } from "./event-operation.tsx";
import { GapButton, MatchExcerpt, type ISearchContext } from "./search.tsx";
import "./explorer.css";
import "./events.css";
import "./event-activity.css";

const standard = [
	["title", "名称", 160], ["start", "开始", 112], ["duration", "耗时", 78], ["outcome", "状态", 64],
	["actor", "执行者", 104], ["kind", "类型", 94], ["sequence", "序号", 64]
] as const;
const defaults = ["start", "duration", "outcome"];

// 每级给折叠按钮和上级图标轴之间留出 8px，避免三角紧贴竖线
const indent = 24;

/** 事件投影中的行号与像素坐标换算 */
type TLayout = ReturnType<typeof eventLayout>;

/**
 * 读取排序及自定义列使用的标量
 * @param item 对象摘要
 * @param column 列键，扩展字段以 $ 开头
 */
function value(item: IRow, column: string) {
	if (column.startsWith("$")) return item.attributes?.[column.slice(1)];
	if (column === "title") return activityHeading(item) ?? activityTitle(item);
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

	return finishOutline(result);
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
 * @param layout 行号与像素坐标的换算表
 * @param offset 列表纵向滚动距离，单位为像素
 * @param capacity 视口允许固定的最大行数，平铺或对话视图为 0
 * @param scope 首行所在的对话上下文，已显示的轮次和提问无须再固定一次
 * @returns 从外层到内层的行下标，列表顶部或没有展开的祖先时为空
 */
function stickyPath(items: IOutlineItem[], layout: TLayout, offset: number, capacity: number, scope?: IReadingContext) {
	const path: number[] = [];
	if (offset <= 0 || !capacity) return path;

	// 只允许已经到达视口顶部的父项吸顶，避免把其他分支提前移到表头
	const first = layout.indexAt(offset);
	const item = items[first];
	if (!item) return path;
	let index = item.end === undefined ? item.parent : first;
	let used = 0;
	const limit = capacity * ROW_HEIGHT;
	while (index !== undefined && used < limit) {
		if (!inReadingBar(items[index]!.row, scope)) {
			if (used + layout.size(index) > limit) break;
			path.push(index);
			used += layout.size(index);
		}
		index = items[index]!.parent;
	}

	// 按实际高度判断内层分支是否已被顶出，多行父项完整离开后才让出位置
	path.reverse();
	while (path.length) {
		const last = path.at(-1)!;
		if (layout.top(items[last]!.end!) > offset + used - layout.size(last)) break;
		used -= layout.size(last);
		path.pop();
	}
	while (used < limit) {
		const next = layout.indexAt(offset + used);
		const candidate = items[next];
		if (!candidate?.end || inReadingBar(candidate.row, scope) || path.at(-1) === next) break;
		if (path.length && candidate.parent !== path.at(-1) || used + layout.size(next) > limit) break;
		path.push(next);
		used += layout.size(next);
	}
	return path;
}

/**
 * 在滚动内容中绘制一条参考线，两端的行移出虚拟渲染区后仍保留正确的位置
 * @param items 当前可见活动
 * @param layout 行号与像素坐标的换算表
 * @param index 指针所在行或当前选中行的下标
 * @param limit 名称列能完整容纳的缩进层数
 */
function branchGuide(items: IOutlineItem[], layout: TLayout, index: number, limit: number) {
	// 展开的父项显示自己的分支，叶节点和已折叠的节点显示所属分支
	const item = items[index];
	const owner = item?.lastChild !== undefined ? index : item?.parent;
	if (owner === undefined) return null;
	const { level, lastChild } = items[owner]!;
	if (level >= limit || lastChild === undefined) return null;

	// 线从 16px 图标下缘留出 1px，延伸到最后一个直接子项的行中点
	const gap = 9;
	return <span className="tree-guide" aria-hidden="true" style={{
		marginLeft: level * indent, top: layout.top(owner) + ROW_HEIGHT / 2 + gap, height: layout.top(lastChild) - layout.top(owner) - gap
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
			move({ eventMode: "sequence", sort: next ? (next.desc ? "-" : "") + next.id : "" });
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
function Grid({ data, rows, hits, table, selectEvent, searching, search, onTarget, firstHit }: {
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

	/** 关键词搜索时在真实命中周围保留原始上下文 */
	search?: ISearchContext;

	/** 将可在完整演示中继续阅读的对象交给文档工具栏 */
	onTarget?: (id: string) => void;

	/** 首个导航目标，同一调用跨请求和回执命中时取回执 */
	firstHit?: string;
}) {
	const at = useApp(s => s.at);
	const id = useId();
	const scroller = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	const pointer = useRef<number | null>(null);
	const [hovered, setHovered] = useState(-1);
	const [commands, setCommands] = useState(() => new Set<string>());
	const [expanded, setExpanded] = useState(() => new Set<string>());
	const [auxiliary, setAuxiliary] = useState(() => new Set<string>());
	const flat = at.eventMode !== "tree";
	const operations = at.eventMode === "operations";
	const warnings = useMemo(() => new Set(data.info.diagnostics.filter(d => d.entity && d.severity !== "info").map(d => d.entity!)), [data.info]);

	// 单纯的结构化条件仍由原筛选结果决定可见范围，关键词检索额外保留邻近活动
	const scope = search && hits.size ? search.scope : rows;
	const matches = search?.matches;
	const gaps = search?.gaps;
	const sections = useMemo(() => eventSections(data.chat, flat ? new Set() : matches ? new Set(scope.map(row => row.id)) : hits, matches),
		[data.chat, flat, scope, hits, matches]);
	const reveal = at.reveal && ((!flat && (at.folded.size || at.collapsed?.size)) || !hits.has(at.selected)) ? at.selected : undefined;
	const show = reveal ?? (hits.size && search?.anchor && !hits.has(search.anchor) ? search.anchor : undefined);
	const showGroup = show && data.chat.owner.get(show);
	const forcedGroup = showGroup && (reveal || !at.collapsed?.has(showGroup)) ? showGroup : undefined;

	// 发言段的开合与真实父子关系相互独立，未命中的整段只保留发言和数量
	const collapsed = useMemo(() => {
		if (!gaps || flat) return at.collapsed;
		const hidden = new Set(at.collapsed);
		for (const section of sections.byGroup.values()) {
			if (!section.hits && !gaps.has("grid:section:" + section.id)) hidden.add(section.id);
		}
		return hidden;
	}, [gaps, flat, at.collapsed, sections]);
	const queryHits = at.query.trim() ? hits : undefined;
	const auto = operations ? operationAnchor(data.byId.get(at.reading ?? at.selected), warnings) : undefined;
	const tree = useMemo(() => {
		// 只对范围内可见的两端做归并，主动定位范围外的记录时保留它的原始顺序
		if (operations) {
			const extra = reveal && data.byId.get(reveal);
			const rows = extra && !scope.includes(extra) ? [...scope, extra].sort((a, b) => a.sequence - b.sequence) : scope;
			return operationOutline(rows, auxiliary, warnings, queryHits, auto);
		}
		const visible = !flat && collapsed?.size ? scope.filter(row => {
			const group = data.chat.owner.get(row.id);
			return !group || group === forcedGroup || !collapsed.has(group) || !sections.byGroup.has(group);
		}) : scope;
		return outline(data, visible, at.folded, flat, at.sort, reveal);
	}, [data, scope, at.folded, collapsed, flat, at.sort, reveal, forcedGroup, sections, operations, auxiliary, warnings, queryHits, auto]);

	// 按当前树序或列排序取邻行，再计算含按钮与命中摘录的实际行高
	const items = useMemo(() => gaps ? focusEvents(tree, hits, data.chat.owner, gaps, flat, show) : tree,
		[tree, hits, data.chat, gaps, flat, show]);

	// 摘录的出现和消失会改变行高，分别缓存，避免清空搜索时沿用多出的摘录高度
	const getKey = useMemo(() => (index: number) => {
		const item = items[index]!;
		if (item.gap) return "gap:" + item.gap.key;
		if (item.auxiliary) return "auxiliary:" + item.row.id;
		if (operations) return (matches ? "matched-operation:" : "operation:") + item.row.id;
		return (eventExcerpt(item.row, matches?.get(item.row.id)) ? "match:" : "activity:") + item.row.id;
	}, [items, matches, operations]);
	const list = useVirtualizer({
		count: items.length, getScrollElement: () => scroller.current,
		estimateSize: index => eventHeight(items[index]!, ROW_HEIGHT, matches?.get(items[index]!.row.id)),
		overscan: 12, getItemKey: getKey
	});
	const current = useMemo(() => items.findIndex(item => containsEvent(item, at.selected)), [items, at.selected]);

	// 先让虚拟列表应用本轮测量，再从同一份坐标读取可见行和离屏祖先的位置
	const virtual = list.getVirtualItems();
	const layout = eventLayout(list.measurementsCache);

	// 使用折叠和省略后的完整可见投影，避免虚拟列表卸载屏外行时丢掉选择
	const targetId = current >= 0 ? at.selected : firstHit;
	useLayoutEffect(() => {
		onTarget?.(searching ? "" : targetId ?? "");
	}, [onTarget, searching, targetId]);

	// 优先定位视口中首个命中或主动查看的活动，翻阅纯上下文时则跟随可见正文
	const offset = list.scrollOffset ?? 0;
	const top = layout.indexAt(offset);
	const height = list.scrollRect?.height ?? 0;
	const bottom = Math.min(items.length, layout.indexAt(offset + height - 1) + 1);
	let start = top;
	let nearby = -1;
	while (start < bottom) {
		const item = items[start]!;
		if (!item.gap) {
			if (eventHit(item, hits) || containsEvent(item, show)) break;
			if (search && nearby < 0) nearby = start;
		}
		start++;
	}
	if (start === bottom && nearby >= 0) start = nearby;

	// 提问与进度替代会话和轮次的固定位置，深层调用优先保留最近的父级
	const context = data.chat.context.get(items[start]?.row.id ?? "");
	const capacity = flat ? 0 : branchCapacity(height, context);
	const sticky = stickyPath(items, layout, offset, capacity, context);
	let pinned = 0;
	const positions = sticky.map(index => {
		const pos = pinned;
		pinned += layout.size(index);
		return pos;
	});
	let body = Math.max(start, layout.indexAt(offset + pinned));
	while (body < bottom && items[body]!.gap) body++;
	const firstBody = body < bottom ? items[body]!.row : undefined;
	const reading = firstBody && data.chat.context.get(firstBody.id);
	const sectionId = firstBody && data.chat.owner.get(firstBody.id);

	// 仅补回虚拟范围之外的祖先，范围内的行在原位置吸顶，保留唯一的实体标识和键盘焦点
	const first = virtual[0]?.index ?? 0;
	const mounted = sticky.length ? [
		...sticky.filter(index => index < first).map(index => ({ index, key: getKey(index), start: layout.top(index) })),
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
		const limit = flat ? 0 : branchCapacity(scroller.current?.clientHeight ?? height, scope) * ROW_HEIGHT;
		let reserve = 0;
		for (let i = item.parent; i !== undefined && reserve < limit; i = items[i]!.parent) {
			if (inReadingBar(items[i]!.row, scope)) continue;
			if (reserve + layout.size(i) > limit) break;
			reserve += layout.size(i);
		}
		return Math.max(0, layout.top(index) - reserve);
	}

	/**
	 * 原地展开或收起命令，吸顶行变高前先露出原位置，避免超出吸顶容量后滚出视野
	 * @param index 当前命令活动的可见下标，从 0 开始
	 */
	function toggleCommand(index: number) {
		if (sticky.includes(index)) list.scrollToOffset(branchOffset(index));
		const key = items[index]!.row.id;
		setCommands(previous => {
			const next = new Set(previous);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}

	/**
	 * 切换原始记录或辅助组，搜索和定位临时展开的组不改变手动偏好
	 * @param item 操作清单的可折叠行
	 */
	function toggleOperation(item: IOutlineItem) {
		const update = item.auxiliary ? setAuxiliary : setExpanded;
		update(previous => {
			const next = new Set(previous);
			if (next.has(item.row.id)) next.delete(item.row.id);
			else next.add(item.row.id);
			return next;
		});
	}

	// 跨页定位使用真实活动标识，目标藏在收起的段或分支中时只滚到最近的可见上级
	const destination = useMemo(() => {
		if (!at.reading) return -1;
		if (flat) return items.findIndex(item => containsEvent(item, at.reading));
		const segment = sections.byGroup.get(data.chat.owner.get(at.reading) ?? "");
		const target = segment && collapsed?.has(segment.id) && forcedGroup !== segment.id
			? segment.message.id : at.reading;
		const parents = new Set<string>();
		for (let id: string | undefined = target; id; id = data.parent.get(id)) parents.add(id);
		return items.findLastIndex(item => !item.gap && parents.has(item.row.id));
	}, [at.reading, collapsed, flat, forcedGroup, sections, data, items]);

	// 前进后退优先于搜索定位，清空时仅为仍在原位置的真实活动恢复像素偏移
	const last = useRef<typeof at | undefined>(undefined);
	useLayoutEffect(() => {
		if (searching) return;
		const previous = last.current;
		last.current = at;
		const pos = restored("scroll");
		if (pos !== undefined) return list.scrollToOffset(pos);
		if (destination >= 0) {
			if (at.readingOffset !== undefined && containsEvent(items[destination]!, at.reading)) {
				return list.scrollToOffset(Math.max(0, layout.top(destination) - at.readingOffset));
			}
			return list.scrollToOffset(branchOffset(destination));
		}

		// 省略区段或分支原地开合，不把离屏的旧选择重新滚到视口中
		const same = previous && previous.eventMode === at.eventMode && previous.selected === at.selected && previous.jump === at.jump;
		if (same && previous.query === at.query && (previous.reading && !at.reading || search &&
			previous.sort === at.sort && previous.range === at.range && previous.exceptions === at.exceptions)) return;

		// 仅滚动至原阅读位置附近的命中，不替用户改选右侧详情
		if (search && hits.size && !at.reveal && (!previous || same) && (current < 0 || !hits.has(at.selected))) {
			const origin = data.byId.get(at.search?.origin?.reading ?? at.selected);
			let nearest = -1, distance = Infinity;
			for (const [index, item] of items.entries()) {
				if (item.gap || item.auxiliary || !eventHit(item, hits)) continue;
				const delta = current >= 0 ? Math.abs(index - current) : Math.abs(item.row.sequence - (origin?.sequence ?? 0));
				if (delta < distance) {
					nearest = index;
					distance = delta;
				}
			}
			if (nearest >= 0) return list.scrollToIndex(nearest, { align: "center" });
		}

		// 向上浏览时给目标的祖先预留空间，向下仍由虚拟列表按下边缘定位
		if (current < 0) return list.scrollToOffset(0);
		const top = branchOffset(current);
		if (capacity && top < (list.scrollOffset ?? 0)) list.scrollToOffset(top);
		else list.scrollToIndex(current, { align: "auto" });
	}, [current, at.selected, at.view, at.eventMode, at.jump, at.query, at.readingOffset, list, destination, searching, search && items]);

	/**
	 * 按包含命中摘录的行高定位指针，滚动后按相同视口坐标重新计算
	 * @param y 指针相对视口顶部的位置，单位为像素，移出或使用键盘时传入 null
	 */
	function point(y: number | null) {
		pointer.current = y;
		const el = scroller.current;
		if (!el || y === null || flat) {
			setHovered(-1);
			return;
		}

		// 子树末尾会把吸顶行逐步顶出，已露出的下一分支按原始滚动坐标命中
		const offset = y - el.getBoundingClientRect().top;
		const natural = layout.indexAt(offset + el.scrollTop);
		const owner = sticky.find((item, slot) => offset < positions[slot]! + layout.size(item));
		if (offset < 0 || offset >= el.clientHeight) setHovered(-1);
		else setHovered(owner !== undefined && natural < items[owner]!.end! ? owner : natural);
	}

	/**
	 * 切换父节点的展开状态，收起选中项所在分支时将选择留在可见的父节点
	 * @param index 父节点在可见列表中的下标，从 0 开始
	 */
	function fold(index: number) {
		const { row, closed, branch } = items[index]!;
		if (branch && search) {
			if (!closed && sticky.includes(index)) list.scrollToOffset(branchOffset(index));
			search.toggleGap(branch);
			return;
		}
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
		scroller.current?.focus({ preventScroll: true });
		if (section.hits === 0 && search && forcedGroup !== section.id && !at.collapsed?.has(section.id)) {
			search.toggleGap("grid:section:" + section.id);
			return;
		}
		const collapsed = new Set(at.collapsed);
		const close = forcedGroup === section.id || !collapsed.has(section.id);
		if (close) collapsed.add(section.id);
		else collapsed.delete(section.id);

		// 只有被收起的选中项需要改选发言，其他情况下保留详情
		if (close && data.chat.owner.get(at.selected) === section.id) select(section.message.id, false, { collapsed });
		else move({ collapsed, reveal: false, reading: section.message.id });
	}

	/**
	 * 将键盘焦点移至省略按钮或真实活动，省略按钮不参与检查器选择
	 * @param index 目标在当前列表的下标，从 0 开始
	 */
	function focusItem(index: number) {
		const item = items[index];
		if (!item) return;
		if (!item.gap && !item.auxiliary) {
			scroller.current?.focus({ preventScroll: true });
			return select(item.row.id);
		}
		const top = branchOffset(index);
		if (top < (list.scrollOffset ?? 0)) list.scrollToOffset(top);
		else list.scrollToIndex(index, { align: "auto" });
		requestAnimationFrame(() => scroller.current?.querySelector<HTMLButtonElement>('[data-gap="' + index + '"] button')?.focus({ preventScroll: true }));
	}

	/**
	 * 在可见树中逐行导航，只有回车才要求展开独立检查器
	 * @param e 事件列表接收的键盘事件
	 */
	function navigate(e: KeyboardEvent<HTMLDivElement>) {
		if (!items.length || e.altKey || e.ctrlKey || e.metaKey) return;
		if (e.target !== scroller.current && e.key === "Enter") return;
		const index = Number((e.target as HTMLElement).closest<HTMLElement>("[data-gap]")?.dataset.gap ?? current);
		const item = items[index];
		if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			if (item?.gap && search) {
				e.preventDefault();
				if (item.gap.open === (e.key === "ArrowLeft")) search.toggleGap(item.gap.key);
				return;
			}
			if (item?.result || item?.auxiliary) {
				e.preventDefault();
				const open = item.auxiliary ? !item.closed : expanded.has(item.row.id);
				if (open === (e.key === "ArrowLeft")) toggleOperation(item);
				else if (item.result) select(e.key === "ArrowRight" ? item.result.id : item.row.id);
				return;
			}
			if (flat || !item) return;
			e.preventDefault();
			point(null);
			if (item.children && item.closed === (e.key === "ArrowRight")) fold(current);
			else if (e.key === "ArrowRight" && item.lastChild !== undefined) focusItem(current + 1);
			else if (e.key === "ArrowLeft" && item.parent !== undefined) select(items[item.parent]!.row.id, true);
			return;
		}
		if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter"].includes(e.key)) return;
		e.preventDefault();
		point(null);
		if (e.key === "Enter") {
			if (!item && onTarget && firstHit) select(firstHit, true);
			else if (!item) focusItem(items.findIndex(row => !row.gap));
			inspect();
			return;
		}
		const next = e.key === "Home" ? items.findIndex(row => !row.gap) : e.key === "End" ?
			items.findLastIndex(row => !row.gap) : index + (e.key === "ArrowDown" ? 1 : -1);
		focusItem(Math.max(0, Math.min(items.length - 1, next)));
	}

	// 标题列占剩余空间，扩展列在列表内横向滚动，表头同步相同的水平偏移
	const columns = table.getVisibleLeafColumns();
	const fields = columns.slice(1);
	const widths = ["minmax(0,1fr)", ...fields.map(c => c.getSize() + "px")];
	if (flat && fields[0]?.id === "start") widths.unshift(widths.splice(1, 1)[0]!);
	const template = { gridTemplateColumns: widths.join(" ") };
	const minWidth = operations ? 0 : columns.reduce((sum, c) => sum + c.getSize(), 0);

	// 窄列优先保留图标与标题空间，缩进上限只影响显示，不改变层级和导航
	const titleWidth = columns[0]!.getSize() + Math.max(0, (list.scrollRect?.width ?? 0) - minWidth);
	const limit = Math.max(0, Math.min(6, Math.floor((titleWidth - 158) / indent)));
	const target = items[hovered] ? hovered : current;
	const firstSection = !flat && sectionId ? sections.byGroup.get(sectionId) : undefined;
	return <div className="grid-wrap" data-mode={at.eventMode}>
		{operations ? <div className="event-header operation-head">
			<span>{w("start")}</span><span>{w("operationTarget")}</span><span>{w("result")}</span><span>{w("duration")}</span>
		</div> : <div className="event-header" ref={header} onScroll={e => {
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
		</div>}
		{firstBody && reading && <ReadingBar context={reading} first={firstBody} flat={flat && !operations}
			section={firstSection && hits.has(firstSection.message.id) ? firstSection : undefined} toggle={toggleSection}/>}
		<div id="events" ref={scroller} tabIndex={0} role="tree" aria-label={w("eventList")}
			aria-activedescendant={mounted.some(v => v.index === current) ? id + current : undefined}
			className="scroll event-list" onKeyDown={navigate}
			onPointerMove={e => {if (!flat && e.pointerType !== "touch") point(e.clientY);}}
			onPointerLeave={() => point(null)}
			onScroll={e => {
				if (header.current) header.current.scrollLeft = e.currentTarget.scrollLeft;
				if (pointer.current !== null) point(pointer.current);
			}}>
			{!items.length && <p className="empty">{data.rows.length ? w("noMatchingActivities") : w("noActivitiesInThisSession")}</p>}
			<div style={{ height: list.getTotalSize(), position: "relative", minWidth }}>
				{!flat && branchGuide(items, layout, target, limit)}
				{mounted.map(v => {
					const item = items[v.index]!;
					const { row, level, children, closed, gap, auxiliary, result } = item;
					const style = { transform: "translateY(" + v.start + "px)" };
					const marginLeft = Math.min(level, limit) * indent;
					if (gap && search) return <div className="virtual event-gap" key={v.key} data-gap={v.index} style={{ ...style, paddingLeft: marginLeft }}>
						<GapButton count={gap.count} open={gap.open} onToggle={() => search.toggleGap(gap.key)}/>
					</div>;
					if (auxiliary) {
						const locked = auxiliary.some(member => member.id === auto || queryHits?.has(member.id));
						return <div className="virtual event-auxiliary" key={v.key} data-gap={v.index} style={style}>
							<button className="auxiliary-toggle" aria-expanded={!closed} aria-disabled={locked}
								onClick={() => { if (!locked) toggleOperation(item); }}>
								{closed ? <CaretRight/> : <CaretDown/>}
								{tr("web.auxiliaryCount", "辅助记录 {count} 条", "{count} auxiliary records", { count: auxiliary.length })}
							</button>
						</div>;
					}

					// 同一操作只占一个虚拟行，阅读位置、检查器与定位链接仍指向用户选择的那一端
					if (operations) {
						const active = containsEvent(item, at.selected);
						const hit = eventHit(item, hits);
						const entity = active ? at.selected : result && !hits.has(row.id) && hits.has(result.id) ? result.id : row.id;
						const open = expanded.has(row.id);
						return <div key={v.key} id={id + v.index} className="virtual event event-operation" style={style}
							ref={list.measureElement} data-index={v.index} data-entity={entity} data-reading={entity}
							role="treeitem" aria-selected={active} aria-level={1} aria-expanded={result ? open : undefined}
							data-outcome={result?.outcome ?? row.outcome} data-kind={row.kind}
							data-search={search ? hit ? "hit" : "near" : undefined} data-revealed={!hit && containsEvent(item, show) || undefined}
							data-speaker={data.chat.delegated.has(row.id) ? undefined : messageRole(row)}
							onClick={() => {
								if (!window.getSelection()?.isCollapsed) return;
								scroller.current?.focus({ preventScroll: true });
								selectEvent(row.id);
							}} onDoubleClick={() => result ? toggleOperation(item) : inspect()}>
							<EventOperation row={row} result={result} chat={data.chat} selected={at.selected} matches={matches}
								open={open} expanded={commands.has(row.id)} choose={selectEvent}
								toggle={() => toggleOperation(item)} toggleCommand={() => toggleCommand(v.index)}/>
						</div>;
					}
					const [title, icon] = groups[group(row)]!;
					const selected = row.id === at.selected;
					const match = matches?.get(row.id);
					const heading = activityHeading(row);
					const label = heading ?? activityLabel(row, data.chat);
					const detailed = hasEventBody(row);
					const excerpt = eventExcerpt(row, match);
					const section = flat ? undefined : sections.byMessage.get(row.id);
					const pair = flat && row.peerId ? data.byId.get(row.peerId) : undefined;
					const response = row.kind === "tool.result";

					// 吸顶行沿用普通行的列、选择和折叠操作，只改变定位方式
					const slot = sticky.indexOf(v.index);
					const position = slot < 0 ? style : { top: positions[slot] };
					const event = <div key={v.key} id={id + v.index} className={"event " + (slot < 0 ? "virtual" : "sticky") + (hits.has(row.id) ? "" : " context")}
						ref={detailed ? list.measureElement : undefined} data-index={v.index}
						style={{ ...position, ...template, height: detailed ? "auto" : layout.size(v.index) }}
						role="treeitem" aria-selected={selected} aria-level={level + 1} aria-expanded={children ? !closed : undefined} data-entity={row.id}
						data-reading={slot < 0 && (search || hits.has(row.id) || row.id === show) ? row.id : undefined}
						data-search={search ? hits.has(row.id) ? "hit" : "near" : undefined}
						data-revealed={!hits.has(row.id) && row.id === show || undefined}
						data-speaker={data.chat.delegated.has(row.id) ? undefined : messageRole(row)}
						onClick={() => {
							scroller.current?.focus({ preventScroll: true });
							if (slot >= 0 && selected) list.scrollToOffset(branchOffset(v.index));
							selectEvent(row.id);
						}}
						onDoubleClick={() => children ? fold(v.index) : inspect()}>
						<div className="event-name" data-role={messageRole(row)} title={labelText(title) + " · " + label} style={{ marginLeft }}>
							{children ? <button className="fold" tabIndex={-1} aria-label={closed ? w("expand") : w("collapse")} onClick={e => {
								e.stopPropagation();
								scroller.current?.focus({ preventScroll: true });
								fold(v.index);
							}}>{closed ? <CaretRight weight="fill"/> : <CaretDown weight="fill"/>}</button> : !flat && <span className="fold" aria-hidden="true"/>}
							{pair ? <span className="event-pair mono" data-return={response} title={response ? w("returnEvent") : w("requestEvent")}>
								#{response ? pair.sequence : row.sequence} {response ? "↙" : "↗"}
							</span> : <span className="event-icon">{icon}</span>}
							<ActivityCaption row={row} chat={data.chat} heading={heading}/>
							{section && <SectionToggle section={section} closed={!!collapsed?.has(section.id) && forcedGroup !== section.id}
								toggle={() => toggleSection(section)}/>}
						</div>
						{fields.map(c => <span key={c.id} data-column={c.id} className={"truncate" + (c.id === "outcome" ? "" : " mono")}>
							{cell(row, c.id)}
						</span>)}
						{detailed && <div className="event-body" style={{ marginLeft, maxWidth: (list.scrollRect?.width || minWidth) - marginLeft }}>
							<ActivityBody row={row} match={match} expanded={commands.has(row.id)} onToggle={() => toggleCommand(v.index)}/>
						</div>}
						{excerpt && <div className="event-excerpt" style={{ marginLeft }}><MatchExcerpt match={excerpt}/></div>}
					</div>;
					if (slot < 0) return event;

					// 由浏览器在子树范围内逐像素吸顶，外层优先遮住正在退出的内层
					const end = items[v.index]!.end!;
					return <div key={v.key} className={slot === sticky.length - 1 ? "event-scope last" : "event-scope"} style={{
						top: v.start, height: layout.top(end) - v.start, zIndex: 2 + sticky.length - slot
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

	/** 单独嵌入事件列表时向文档工具栏报告有效目标，空字符串表示只打开会话 */
	onTarget?: (id: string) => void;
}) {
	const { data, axis, extensions, onTarget } = props;
	const at = useApp(s => s.at);
	const { matches, searching } = useMatches(data.snap.id, at.query);
	const [previous, setPrevious] = useState("");
	const [jump, setJump] = useState<1 | -1>();

	// 区间与异常属于显式范围，命中前后的邻行同样不能越过范围边界
	const range = useMemo(() => {
		const interval = at.range;
		if (!interval) return data.rows;
		return data.rows.filter(row => {
			const point = axis.points.get(row.id);
			return point && point[0] <= interval[1] && point[1] >= interval[0];
		});
	}, [data.rows, axis, at.range]);
	const scope = useMemo(() => at.exceptions ? failuresIn(range).matched : range, [range, at.exceptions]);
	const rows = useMemo(() => matchingRows(scope, matches), [scope, matches]);
	const language = useLanguageVersion();
	const failures = useMemo(() => failuresIn(rows), [rows, language]);
	const bad = failures.targets;
	const hits = useMemo(() => new Set(rows.map(row => row.id)), [rows]);
	// 日常浏览只统计发起的工具、命令和文件操作，查询时沿用原始命中数及导航位置
	const countOperations = at.view === "事件" && at.eventMode === "operations" && !at.query.trim();
	const operations = useMemo(() => {
		if (!countOperations) return 0;
		let count = 0;
		for (const row of rows) if (row.kind === "tool" || row.kind === "command" || row.kind === "file" || row.kind === "copilot.toolCall") count++;
		return count;
	}, [countOperations, rows]);
	const search = useMemo<ISearchContext | undefined>(() => {
		if (!at.search || !matches) return;
		const visible = rows.length === matches.size ? matches : new Map(rows.map(row => [row.id, matches.get(row.id)!]));
		return { scope, matches: visible, gaps: at.search.gaps, anchor: at.search.anchor, toggleGap: toggleSearchGap };
	}, [rows, scope, matches, at.search?.gaps, at.search?.anchor]);

	// 只为关键词导航重排目标，交叠的邻行和组合命中的请求不占第二个跳转位置
	const navigation = useMemo(() => {
		if (!search) return rows;
		const ordered = at.view === "对话" && data.chat.messages.length ? conversationHits(data.chat, hits) :
			at.view === "事件" && at.eventMode !== "operations" ? outline(data, rows, new Set(), at.eventMode !== "tree", at.sort)
				.map(item => item.row).filter(row => hits.has(row.id)) : rows;
		return ordered.filter(row => {
			const target = search.matches.get(row.id)?.target;
			return !target || target === row.id;
		});
	}, [data, rows, hits, search?.matches, at.view, at.eventMode, at.sort, language]);
	const target = search?.matches.get(at.selected)?.target ?? at.selected;
	const currentMatch = useMemo(() => navigation.findIndex(row => row.id === target), [navigation, target]);
	const outside = !searching && !!at.selected && !hits.has(at.selected) && (!search || !rows.length ||
		scope !== data.rows && !scope.some(row => row.id === at.selected));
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
	const tree = at.eventMode === "tree";

	/**
	 * 切换归并与原始记录展示，清除列排序并沿用当前选中的原始端点
	 * @param eventMode 当前会话的事件展示方式
	 */
	function changeMode(eventMode: typeof at.eventMode) {
		if (eventMode !== at.eventMode || at.sort) move({ eventMode, sort: "", reveal: at.reveal || hits.has(at.selected) });
	}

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
		changeQuery(q);
	}

	// 输入后立即按回车时等本次查询返回，再在命中集合中定位
	useEffect(() => {
		if (!jump || searching) return;
		setJump(undefined);
		if (!navigation.length) return;
		const next = currentMatch < 0 ? jump === 1 ? 0 : navigation.length - 1 :
			(currentMatch + jump + navigation.length) % navigation.length;
		select(navigation[next]!.id, true);
	}, [jump, searching, navigation, currentMatch]);

	const targets = ["type:tool", "status:failed", "duration:>2s", "agent:", "model:", "file:", ...(extensions?.fields ?? []).filter(f => f.searchable).map(f => f.id + ":")];
	// 标记主动滚动的输入来源，程序修正行高或揭示命中时产生的 scroll 不参与判断
	return <section className="browser" ref={browser} data-compact={pagesMode && compact || undefined}
		onWheelCapture={event => {if ((event.target as Element).closest("#events")) browseSearch();}}
		onTouchMoveCapture={event => {if ((event.target as Element).closest("#events")) browseSearch();}}
		onPointerDownCapture={event => {if ((event.target as HTMLElement).id === "events") browseSearch();}}
		onKeyDownCapture={event => {
			if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key) &&
				(event.target as Element).closest("#events")) browseSearch();
		}}>
		<Tabs items={onTarget ? ["事件"] : views} label={w("analysisViews")} value={at.view} onChange={switchView} content={<>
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
				<small className="mono match-count" title={operations ? quantity("records", rows.length) : w("matchesInScope")} role="status">
					{searching ? "…" : operations ? quantity("operations", operations) : <>
					{search && navigation.length > 1 && currentMatch >= 0 && (currentMatch + 1).toLocaleString(getLocale()) + " / "}
					{navigation.length.toLocaleString(getLocale())}
					</>}
				</small>
				{at.search && (at.view === "对话" || at.view === "事件") && <div className="match-nav">
					<IconButton label={w("previousMatch")} icon={CaretUp} disabled={searching || !navigation.length} onClick={() => setJump(-1)}/>
					<IconButton label={w("nextMatch")} icon={CaretDown} disabled={searching || !navigation.length} onClick={() => setJump(1)}/>
				</div>}
				<button className="exceptions" aria-label={w("issuesOnly")} aria-pressed={at.exceptions} title={w("issuesOnlyFailedOrDenied") + failures.label}
					onClick={() => move({ exceptions: !at.exceptions, reveal: false })}>
					<Alert className={bad.length && !searching ? "failed" : ""}/>{w("issuesLabel")}{searching ? "…" : bad.length.toLocaleString(getLocale())}
				</button>
				<IconButton label={w("previousIssue")} icon={CaretUp} disabled={!bad.length || searching} onClick={() => exception(true)}/>
				<IconButton label={w("nextIssue")} icon={CaretDown} disabled={!bad.length || searching} onClick={() => exception(false)}/>
			</div>
			{at.view === "文件" ? <Files rows={rows} {...props}/> : at.view === "统计" ? <Stats rows={rows} {...props}/> :
				at.view === "对话" ? data.chat.messages.length ? <Chat key={data.snap.id} data={data} hits={hits} searching={searching} search={search}/> :
					<div className="empty">{w("noMainConversationInThisSession")}
						<button className="view-events" onClick={() => move({ view: "事件", reveal: true }, true)}>{w("showEvents")}</button>
					</div> :
				<Grid key={data.snap.id} data={data} rows={rows} hits={hits} table={table} selectEvent={props.selectEvent}
					searching={searching} search={search} onTarget={onTarget} firstHit={navigation[0]?.id}/>}
		</>}>
			{outside && <small className="outside" title={w("theSelectedActivityIsOutsideTheFilter")}>{w("outsideFilter")}</small>}
			{at.view === "对话" && data.chat.messages.length > 0 && <MessageDirectory key={data.snap.id} messages={data.chat.messages}/>}
			{at.view === "事件" && <div className="event-mode" role="group" aria-label={w("eventMode")}>
				<button aria-pressed={at.eventMode === "operations"} onClick={() => changeMode("operations")}>{w("operationList")}</button>
				<button aria-pressed={at.eventMode === "sequence"} onClick={() => changeMode("sequence")}>{w("eventSequence")}</button>
				<IconButton label={tree ? w("switchToSequence") : w("switchToTreeView")} icon={tree ? FlatList : Hierarchy} active={tree}
					onClick={() => changeMode(tree ? "sequence" : "tree")}/>
				{at.eventMode !== "operations" && <ColumnPicker table={table}/>}
			</div>}
		</Tabs>
	</section>;
}
