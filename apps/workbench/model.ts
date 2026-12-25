import { selectPlugin, sourceError, w } from "./messages.ts";
import { embedded, pagesMode, scene } from "./host.ts";
import { languageQuery, tr, useLanguageVersion } from "./i18n.ts";
import { visibleHits, visibleMatch, visiblePage, visibleTerm } from "./visible-search.ts";
import { create } from "zustand";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ICatalog, TChanges, IDetail, IOverview, IPage, IRow, IRowMatch, ISessionRow, ISnapshot } from "../../packages/engine/protocol.ts";
import { hasSearchText } from "../../packages/engine/search.ts";
import type { IMeasurement } from "@agent-insights/sdk";
import { conversation, messageRole, type IConversation } from "./conversation.ts";
import type { IScene } from "./static/protocol.ts";

/** 是否将浏览器查询引擎纳入构建，直接替换条件以便本机打包时移除动态导入 */
declare const __PAGES__: boolean;

/** 分析页面的主视图 */
export const views = ["conversation", "events", "files", "stats"] as const;
/** 检查器视图 */
export const inspectors = ["details", "state", "relations", "evidence"] as const;

/** 绝对毫秒、独立时钟毫秒或顺序轴下标的范围 */
export type TInterval = [number, number];

/** 搜索期间独立保存原列表状态，避免临时展开改写平时的阅读习惯 */
interface ISearchSession {
	/** 搜索前两个视图的折叠状态 */
	before: Pick<ILocation, "expanded" | "folded" | "collapsed">;

	/** 进入搜索前正在阅读的活动及其相对位置 */
	origin: ReturnType<typeof readingPosition>;

	/** 是否通过点击、滚动或主动定位浏览过结果 */
	browsed: boolean;

	/** 最近一次切页时需要在目标视图临时保留的上下文活动 */
	anchor?: string;

	/** 手动打开的省略区段，键包含视图和活动标识 */
	gaps: ReadonlySet<string>;
}

/** 一次可回到的定位，查询、原始事实键和参与者标识仅保留在浏览器内存中 */
interface ILocation {
	/** 稳定入口 */
	entry: string;

	/** 当前选定的对象 */
	selected: string;

	/** 恢复旧定位时核对内容身份 */
	anchor?: string;

	/** 中央视图 */
	view: (typeof views)[number];

	/** 检查器分组 */
	panel: (typeof inspectors)[number];

	/** 当前证据下标 */
	record: number;

	/** 当前实体内选中的事实，随页面历史保存，不把插件原始标识写入地址栏 */
	fact?: string;

	/** 原始载体内的零基事实位置，深链通过实体内容锚点核验后才恢复事实键 */
	ordinal?: number;

	/** 检查执行状态时采用的事件边界 */
	side: "before" | "after";

	/** 同一操作包含多个文件时，定位其中一个具体版本 */
	version?: string;

	/** 结构化查询 */
	query: string;

	/** 仅关键词搜索期间保留，纯结构化筛选沿用常规折叠状态 */
	search?: ISearchSession;

	/** 是否在查询和分析区间内仅显示失败、拒绝的活动 */
	exceptions: boolean;

	/** 活动时钟域，省略时由数据决定 */
	clock?: string;

	/** 概览可见范围 */
	window?: TInterval;

	/** 参与分析的范围 */
	range?: TInterval;

	/** 当前折叠的层级 */
	folded: Set<string>;

	/** 事件树中手动收起的执行段，以段内首条活动标识为键 */
	collapsed?: ReadonlySet<string>;

	/** 普通切页时要接着阅读的活动标识，不改变检查器的选中项 */
	reading?: string;

	/** 退出搜索时活动上边缘相对列表顶部的偏移，单位为像素 */
	readingOffset?: number;

	/** 对话段的展开状态，未操作的段不登记，以便区分默认折叠和手动收起 */
	expanded: ReadonlyMap<string, boolean>;

	/** 主动定位的次数，重复跳到同一条异常也应重新滚入视口 */
	jump?: number;

	/** 时间、时长等排序字段，减号前缀表示降序 */
	sort: string;

	/** 操作清单按调用归并，逐条时序保留原始记录，层级视图保留包含关系 */
	eventMode: "operations" | "sequence" | "tree" | "execution";

	/** 是否将推断关联的观察与提议并列，缺省开启 */
	inferred?: boolean;

	/** 分支范围，缺省仅当前历史 */
	history?: "current" | "inherited" | "superseded" | "unknown" | "all";

	/** 参与者标识，省略时包含全部参与者 */
	actor?: string;

	/** 仅在跳转时临时显示隐藏目标 */
	reveal?: boolean;
}

/** 大入口只保留当前页及其局部关系，全局计数来自服务端完整快照 */
interface IVisiblePage {
	/** 是否可以在操作和时序间直接复用该页 */
	aligned?: boolean;

	/** 服务端按整个范围去重的各角色计数 */
	counts?: IPage["counts"];

	/** 本页应展示的执行身份 */
	executions?: string[];

	/** 当前结果中第一行的下标，从 0 起 */
	offset: number;

	/** 完整查询命中数 */
	total: number;

	/** 当前筛选下按调用去重的异常数，包含分页范围外的活动 */
	issues?: number;

	/** 当前页中可独立跳转的异常代表，跨页重复回执不占用第二个目标 */
	issueTargets?: string[];

	/** 向前循环越过本页时的异常代表 */
	issueBefore?: string;

	/** 向后循环越过本页时的异常代表 */
	issueAfter?: string;

	/** 生成这页的查询表达式 */
	query: string;
}

/** 只读快照中的索引 */
export interface ILoaded {
	/** 快照版本 */
	snap: ISnapshot;

	/** 轻量活动摘要 */
	rows: IRow[];

	/** 仅分页入口使用，省略时 rows 为完整列表 */
	page?: IVisiblePage;

	/** 关系、文件及计量 */
	info: IOverview;

	/** 按标识访问活动的索引 */
	byId: Map<string, IRow>;

	/** 已确认归属的展示父级 */
	parent: Map<string, string>;

	/** 未经筛选的主线发言与执行段 */
	chat: IConversation;
}

/** 两个并列显示的对象保持各自快照身份 */
export interface IBaseline {
	/** 固定版本 */
	snapshot: string;

	/** 入口 */
	entry: string;

	/** 固定对象 */
	detail: IDetail;

	/** 固定对象的计量 */
	measurements: IMeasurement[];

	/** 固定时的状态边界 */
	side: ILocation["side"];
}

/** 当前快照的后台提示，关闭后保留至对应状态发生变化 */
interface ISnapshotNotice {
	/** 根据当前词典重新生成的提示文案 */
	message: () => string;

	/** 服务端确认来源变化时返回的内容版本 */
	version?: string;

	/** 是否需要用户重新读取快照 */
	reload: boolean;

	/** 是否已关闭此次提示 */
	dismissed?: boolean;
}

/** 从菜单、搜索快捷键或管理中心进入设置页时要聚焦的控件 */
type TSettingsTarget = "search" | "language" | "updates";

/** 工作区中独立于会话地址的设置标签页，关闭时移除整项 */
export interface ISettingsTab {
	/** 是否正在显示设置，切回会话时保留搜索和阅读位置 */
	active: boolean;

	/** 本次打开时需要定位的控件，直接切换标签页时由标签栏保留焦点 */
	target?: {
		/** 从齿轮进入时聚焦搜索框，从管理中心进入时定位相应设置 */
		item: TSettingsTarget;
	};
}

/** 应用状态 */
interface IState {
	/** 页面定位 */
	at: ILocation;

	/** 会话与插件 */
	catalog: ICatalog;

	/** 当前快照及可见页 */
	data?: ILoaded;

	/** 是否正在加载另一个活动页或新的筛选结果 */
	paging?: boolean;

	/** 打开入口时宿主上报的工作阶段 */
	stage?: string;

	/** 与查询和快照共同绑定的命中端点，同一实体可携带多个不同角色 */
	endpointHits?: {
		/** 查询时的快照 ID */
		snapshot: string;

		/** 本轮查询的原始表达式 */
		query: string;

		/** 每条活动实际命中的事实及其证据下标 */
		rows: ReadonlyMap<string, NonNullable<IRow["hits"]>>;
	};

	/** 尚有数据在加载 */
	busy: boolean;

	/** 当前快照最近一次确认的来源更新 */
	change?: ISnapshotNotice;

	/** 检查来源时遇到的故障，与已确认的更新分别保留 */
	checkError?: ISnapshotNotice;

	/** 独立分析结果的读取故障 */
	summaryError?: ISnapshotNotice;

	/** 打开失败提示 */
	error?: () => string;

	/** 比较基准 */
	base?: IBaseline;

	/** 窄屏临时打开的会话、插件或检查器面板 */
	drawer?: "nav" | "plugin" | "inspect";

	/** 是否在会话页最大化检查器，直接切换标签时保留 */
	large: boolean;

	/** 当前命令弹窗 */
	modal?: "command";

	/** 管理中心当前打开的分组，关闭时为空 */
	management?: "installed" | "market" | "languages" | "updates";

	/** 工作区的设置标签页，未打开时省略 */
	settings?: ISettingsTab;

	/** 提示消息 */
	notice?: () => string;
}

/**
 * 生成可独立持久化的入口及对象地址，排除搜索词和本地路径
 * @param at 定位状态
 */
export function link(at: ILocation): string {
	const params = new URLSearchParams({ entry: at.entry, entity: at.selected, tab: at.view, inspect: at.panel, ref: String(at.record) });
	if (at.side === "before") params.set("side", at.side);
	if (at.anchor) params.set("anchor", at.anchor);
	if (at.anchor && at.ordinal !== undefined) params.set("point", String(at.ordinal));
	if (at.history && at.history !== "current") params.set("history", at.history);
	return "#" + params;
}

/** 恢复由地址栏提供的定位 */
function initial(): ILocation {
	// 组件起点由文档的场景名决定，不继承地址中的完整工作台状态
	const params = new URLSearchParams(embedded ? "" : location.hash.slice(1));
	const history = params.get("history");
	const ordinal = params.get("point");
	return {
		entry: params.get("entry") ?? "", selected: params.get("entity") ?? "", query: "", exceptions: false,
		anchor: params.get("anchor") ?? undefined,
		ordinal: ordinal === null ? undefined : /^\d+$/.test(ordinal) && Number.isSafeInteger(Number(ordinal)) ? Number(ordinal) : -1,
		history: history === "inherited" || history === "superseded" || history === "unknown" || history === "all" ? history : undefined,
		panel: inspectors.find(x => x === params.get("inspect")) ?? "details",
		view: views.find(x => x === params.get("tab")) ?? "conversation",
		side: params.get("side") === "before" ? "before" : "after",
		record: Number(params.get("ref")) || 0, folded: new Set(), expanded: new Map(), sort: "", eventMode: "operations", reveal: true
	};
}

export const useApp = create<IState>(() => ({
	at: initial(), catalog: { sessions: [], plugins: [] }, busy: true, large: false
}));
export const update = useApp.setState;
const current = useApp.getState;

/**
 * 为嵌入示例生成完整工作台地址，只传递语言和公开定位，省略嵌入参数与查询词
 * @param selected 当前可见对象或首个有效命中，空字符串表示只进入该会话
 * @param entry 当前会话或跨来源关联的入口，默认为当前会话
 * @param view 目标所在的分析视图，默认为事件列表
 */
export function demoLink(selected: string, entry = current().at.entry, view: ILocation["view"] = "events") {
	const url = location.origin + location.pathname + languageQuery();
	if (!entry) return url;
	if (!selected) return url + "#" + new URLSearchParams({ entry });

	// 跳到其他对象时不沿用旧证据的行号、状态边界或内容标识
	const { at, data } = current();
	const same = entry === at.entry && selected === at.selected;
	return url + link({ ...at, entry, selected, view, anchor: entry === data?.snap.entry ? data.byId.get(selected)?.anchor : undefined,
		ordinal: same ? at.ordinal : undefined, history: entry === at.entry ? at.history : undefined,
		panel: same && view === "events" ? at.panel : "details", record: same ? at.record : 0, side: same ? at.side : "after" });
}

/**
 * 复用设置标签页并移交焦点，保留原会话的地址和浏览历史
 * @param item 要聚焦的设置项，默认聚焦搜索框
 */
export function openSettings(item: TSettingsTarget = "search") {
	update({ settings: { active: true, target: { item } }, management: undefined, drawer: undefined, modal: undefined });
}

/** 主动定位会话内容时将设置页留在后台，退出会遮住目标的最大化检查器 */
export function showSession() {
	if (current().settings?.active) update({ settings: { active: false }, large: false });
}

// 只在目录或会话切换时绑定插件作用域，避免滚动和筛选时重复遍历会话
useApp.subscribe((next, previous) => {
	if (next.catalog === previous.catalog && next.at.entry === previous.at.entry) return;
	const id = next.catalog.sessions.find(row => row.entries.some(entry => entry.id === next.at.entry))?.plugin;
	const plugin = next.catalog.plugins.find(item => item.id === id);
	selectPlugin(plugin?.id ?? "", plugin?.translations, plugin?.messages, next.catalog.plugins);
});

// 时间轴平移和缩放不改变筛选区间，只有画布需要逐帧重绘
export const useViewport = create<TInterval | undefined>(() => undefined);

/** 历史条目保留同一任务内的两个独立滚动位置 */
interface IPlace {
	/** 离开时的选择 */
	at: ILocation;

	/** 中间面板滚动位置 */
	scroll?: number;

	/** 详情滚动位置 */
	inspector?: number;
}
const places = new Map<string, IPlace>();
let restore: IPlace | undefined;
let activeKey: string | undefined = history.state?.key;

/**
 * 离开当前地址时收集浏览位置，前进和后退均保留阅读上下文
 * @param key 当前浏览器历史项
 * @param at 即将离开的定位
 */
function savePlace(key: string, at: ILocation) {
	places.set(key, { at: { ...at, reading: undefined, readingOffset: undefined, window: useViewport.getState() }, scroll: document.getElementById("events")?.scrollTop, inspector: document.getElementById("detail")?.scrollTop });
	if (places.size > 100) places.delete(places.keys().next().value!);
}

/**
 * 在普通切页前找出当前可见的选中项，选中项离屏时取第一条可读正文
 * @param selected 当前检查器对应的活动标识
 * @returns 真实活动标识及是否临时展示了筛选外目标，没有可读正文时省略
 */
function readingPosition(selected: string) {
	const list = document.getElementById("events");
	if (!list) return;

	// 固定祖先和对话摘要会遮住正文，虚拟列表在视口两端还会预先挂载若干行
	const bounds = list.getBoundingClientRect();
	const bottom = bounds.top + list.clientHeight;
	let top = bounds.top;
	for (const item of list.querySelectorAll(".event.sticky,.chat-reading .reading-context")) top = Math.max(top, item.getBoundingClientRect().bottom);

	// 切页或改变搜索状态时只检查屏幕附近的行，组头与首项共用标识时优先保留真实活动
	let first: HTMLElement | undefined;
	for (const item of list.querySelectorAll<HTMLElement>("[data-reading]")) {
		const rect = item.getBoundingClientRect();
		if (rect.bottom <= top || rect.top >= bottom) continue;
		if (item.dataset.reading === selected && !item.querySelector('.process-toggle[aria-expanded="true"]')) {
			first = item;
			break;
		}
		first ??= item;
	}
	if (!first) return;
	return { reading: first.dataset.reading!, reveal: first.hasAttribute("data-revealed"),
		offset: first.getBoundingClientRect().top - bounds.top, header: !!first.querySelector(".process-toggle") };
}

/**
 * 开始或结束关键词搜索，清空时只为正在阅读的真实活动补开必要的上级
 * @param query 输入框中的完整查询，空串表示清空
 */
export function changeQuery(query: string) {
	const { at, data } = current();
	const { expanded, folded, collapsed, search } = at;
	if (hasSearchText(query)) {
		// 连续改写关键词沿用第一次搜索前的位置，每次重新推导命中组
		const state = search ?? { before: { expanded, folded, collapsed }, origin: readingPosition(at.selected), browsed: false };
		move({ query, reveal: false, expanded: new Map(), folded: new Set(), collapsed: undefined,
			search: { ...state, anchor: undefined, gaps: new Set() } });
		return;
	}
	if (!search) {
		move({ query, reveal: false });
		return;
	}

	// 零命中时没有可读正文，回到搜索前的位置，不能用列表自动滚动冒充用户浏览
	const position = search.browsed ? readingPosition(at.selected) : undefined;
	const target = position ?? search.origin;
	const before = { ...search.before };
	if (position && !position.header && data) {
		const group = data.chat.owner.get(position.reading);
		if (at.view === "conversation" && group) before.expanded = new Map(before.expanded).set(group, true);
		if (at.view === "events" && at.eventMode === "tree") {
			before.folded = new Set(before.folded);
			for (let id = data.parent.get(position.reading); id; id = data.parent.get(id)) before.folded.delete(id);
			if (group && before.collapsed?.has(group)) {
				const sections = new Set(before.collapsed);
				sections.delete(group);
				before.collapsed = sections;
			}
		}
	}
	move({ ...before, query, search: undefined, reading: target?.reading, readingOffset: target?.offset, reveal: !!target?.reveal });
}

/** 只记录来自用户的浏览意图，虚拟列表测量和自动定位不会触发 */
export function browseSearch() {
	const { at } = current();
	if (at.search && !at.search.browsed) update({ at: { ...at, search: { ...at.search, browsed: true } } });
}

/**
 * 只切换当前搜索中的省略区段，保留已有选择和展开的其他区段
 * @param key 所在视图与省略区段对应的稳定键
 */
export function toggleSearchGap(key: string) {
	const { search } = current().at;
	if (!search) return;
	const gaps = new Set(search.gaps);
	if (!gaps.delete(key)) gaps.add(key);
	move({ search: { ...search, browsed: true, gaps } });
}

/**
 * 在对话和事件之间接着当前段落阅读，其他页签沿用原有的选中项定位
 * @param view 标签、快捷键或命令面板指定的目标视图
 */
export function switchView(view: ILocation["view"]) {
	// 目标视图可能已在后台选中，仍需把会话切到前台
	showSession();
	const at = current().at;
	if (at.view === view) return;
	const follow = at.view === "conversation" && view === "events" || at.view === "events" && view === "conversation";
	const position = follow ? readingPosition(at.selected) : undefined;
	move({ view, reading: position?.reading, reveal: !follow || !!position?.reveal }, true);
}

/**
 * 更新选择，必要时为下一次后退保留当前阅读位置
 * @param patch 新的页面定位
 * @param push 是否增加历史项
 */
export function move(patch: Partial<ILocation>, push = false) {
	const before = current().at;
	const at = { ...before, reading: undefined, readingOffset: undefined, ...patch };
	if (at.entry !== before.entry || at.selected !== before.selected && patch.fact === undefined) at.fact = undefined;

	// 局部组件没有文件视图，保留正在阅读的示例，在完整演示中查看文件证据
	if (embedded && at.view === "files") {
		window.open(demoLink(at.selected, at.entry, at.view), "_blank", "noopener");
		return;
	}
	if (at.entry !== before.entry || !at.query) at.search = undefined;
	if (at.search && (patch.jump !== undefined || patch.reading)) {
		at.search = { ...at.search, anchor: patch.reading ?? (at.reveal ? at.selected : at.search.anchor),
			browsed: at.search.browsed || patch.jump !== undefined };
	}
	const data = current().data;
	if (!at.fact || at.selected !== before.selected || at.fact !== before.fact) at.ordinal = undefined;
	if (data && at.entry === data.snap.entry) {
		const selected = data.byId.get(at.selected);
		at.anchor = selected?.anchor ?? (data.page && at.selected === before.selected ? before.anchor : undefined);

		// 操作或执行页可能只含部分事实，地址始终指向未裁剪载体中的位置
		if (at.fact && selected?.endpoints) {
			const index = selected.endpoints.findIndex(point => point.fact === at.fact);
			if (index >= 0) at.ordinal = selected.endpoints[index]!.ordinal ?? index;
		}

		// 明确跳转可打开目标段，普通切页只为屏内选择展开尚未操作过的段
		const segment = at.view === "conversation" && (at.reveal || at.reading === at.selected) && data.chat.owner.get(at.selected);
		if (segment && at.readingOffset === undefined && !at.expanded.get(segment) && (at.reveal || !at.expanded.has(segment))) {
			at.expanded = new Map(at.expanded).set(segment, true);
		}
	}
	else if (before.entry !== at.entry) at.anchor = undefined;

	// 浏览器的后退应返回上一篇文档，不逐条撤销嵌入页中的活动选择
	if (embedded) {
		update({ at });
		return;
	}
	const hash = link(at);
	if (push && (link(before) !== hash || at.version !== before.version || at.fact !== before.fact)) {
		if (!activeKey) {
			activeKey = crypto.randomUUID();
			history.replaceState({ key: activeKey }, "", link(before));
		}
		savePlace(activeKey, before);
		activeKey = crypto.randomUUID();
		history.pushState({ key: activeKey }, "", hash);
	} else if (at.entry && hash !== location.hash) history.replaceState(history.state, "", hash);
	if (Object.hasOwn(patch, "window")) useViewport.setState(patch.window, true);
	update({ at });
	if (data?.page && at.entry === data.snap.entry && !current().busy) {
		// 关键词和范围变化后重新从服务端统计，普通选择命中当前页时只读取检查器
		const query = at.query !== before.query;
		const aligned = data.page.aligned && pageUnit(at) !== "execution" && pageUnit(before) !== "execution";
		if (data.snap.v3 && (at.actor !== before.actor || at.history !== before.history ||
			pageUnit(at) !== pageUnit(before) && !aligned && !["stats", "files"].includes(at.view))) {
			void changePage(0, at.selected);
		} else if (query || at.exceptions !== before.exceptions || at.range !== before.range) {
			void changePage(0, !at.query && !at.range && !at.exceptions ? at.reading ?? at.selected : undefined, query);
		} else if (at.selected && at.reveal && !data.byId.has(at.selected) && (at.selected !== before.selected || at.jump !== before.jump)) {
			void changePage(0, at.selected);
		}
	}
}

/**
 * 在虚拟列表和详情挂载后分别恢复滚动位置
 * @param area 对应的滚动区域
 */
export function restored(area: "scroll" | "inspector") {
	if (!restore) return;
	const position = restore[area];
	delete restore[area];
	return position;
}

/**
 * 选择新的对象并在需要时揭示被过滤的目标
 * @param id 对象标识
 * @param reveal 是否从其他位置跳入
 * @param patch 同时调整检查器或证据
 */
export function select(id: string, reveal = false, patch: Partial<ILocation> = {}) {
	showSession();
	restore = undefined;
	const jump = (current().at.jump ?? 0) + 1;
	const hit = matchingEndpoints(id)?.[0];
	move({ selected: id, fact: hit?.fact, record: hit?.evidence[0] ?? 0, version: undefined, reveal, jump, ...patch }, true);
}

/**
 * 只返回当前查询在当前快照实际命中的端点，避免重复使用旧选择
 * @param id 活动实体 ID
 */
export function matchingEndpoints(id: string) {
	const { at, data, endpointHits } = current();
	if (endpointHits && endpointHits.snapshot === data?.snap.id && endpointHits.query === at.query) return endpointHits.rows.get(id);
}

/** 显式查看当前对象，避免方向键浏览或切换文件版本时遮住列表 */
export function inspect() {
	if (current().data) update({ drawer: "inspect" });
}

/** 存储错误分类，保留普通错误接口供即时提示使用 */
class DisplayError extends Error {
	/** 按用户最新偏好重绘错误提示 */
	readonly render: () => string;

	/**
	 * 保存可重复求值的消息定义
	 * @param render 从出错时的稳定参数取得当前译文
	 */
	constructor(render: () => string) {
		super(render());
		this.render = render;
	}
}

/** 服务端已无法提供指定快照，需要重新打开入口 */
class ExpiredSnapshot extends DisplayError {}

/**
 * 只显示本地已登记的阶段文本，拒绝直接呈现宿主日志和文件路径
 * @param stage 服务端提供的阶段码
 */
export function progressLabel(stage: string) {
	switch (stage) {
		case "read": return w("resourceReading");
		case "parse": return w("resourceParsing");
		case "validate": return w("resourceValidating");
		case "associate": return w("resourceAssociating");
		case "publish": return w("resourcePublishing");
		case "ready": return w("resourceReady");
		default: return w("resourceLoading");
	}
}

/**
 * 按构建目标读取本机服务或静态快照，取消信号随组件和浏览目标切换
 * @param endpoint 固定路由
 * @param params 不透明资源标识和查询条件
 * @param signal 取消信号
 */
export async function api<T>(endpoint: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
	// 站点读取失败时直接报错，不向同源根目录或用户本机发起补偿请求
	if (typeof __PAGES__ !== "undefined" && __PAGES__) {
		const { staticApi } = await import("./static/client.ts");
		return staticApi<T>(endpoint, params, signal);
	}

	// 显示语言命中可以跨越几千页，只把有序位置作为同源请求体交给只读查询
	const { visibleRows, ...query } = params;
	const response = await fetch("/api/" + endpoint + "?" + new URLSearchParams(query), {
		signal, headers: { "x-agent-insights": "1", ...(visibleRows && { "content-type": "application/json" }) },
		...(visibleRows && { method: "POST", body: visibleRows }),
	});
	if (!response.ok && endpoint === "open") {
		const failure = await response.json().catch(() => undefined);
		const code = failure?.code;
		if (typeof code === "string") throw new DisplayError(() => sourceError(code, failure.args));
	}
	if (response.status === 410 || response.status === 409) throw new ExpiredSnapshot(() => w("snapshotExpiredReloadToContinue"));
	const status = String(response.status);
	if (!response.ok) throw new DisplayError(() => tr("web.readStatus", "无法读取此项，请核对数据来源（{status}）", "Could not read this item. Check the source ({status})", { status }));
	return response.json();
}

/**
 * 按页读取摘要或搜索命中，不把正文及证据加载进列表
 * @param snapshot 当前快照
 * @param q 查询文本
 * @param signal 翻页期间切换任务时停止读取
 */
async function pages(snapshot: string, q: string, signal: AbortSignal) {
	const rows: IRow[] = [];
	const { at, data } = current();
	const filtered = !!q && !pagesMode && data?.snap.id === snapshot && data.snap.v3;
	const params: Record<string, string> = filtered ? { workbench: "1", unit: pageUnit(at) === "execution" ? "execution" : "entity",
		...(at.actor && { actor: at.actor }), ...(at.history && { history: at.history }) } : {};
	let offset = 0;
	while (!signal.aborted) {
		const batch = await api<IPage>("events", { snapshot, q, offset: String(offset), limit: "2000", ...params }, signal);
		if (batch.executions) {
			const allowed = new Set(batch.executions);
			for (const row of batch.items) row.match = { ...row.match,
				executions: row.endpoints?.filter(p => allowed.has(p.canonical)).map(p => p.canonical) };
		}
		rows.push(...batch.items);
		offset += 2000;
		if (!batch.items.length || offset >= batch.total) break;
	}
	return rows;
}

/**
 * 仅在展开消息目录时按消息类型读取跨页预览，跳过执行记录和已知的派发输入
 * @param snapshot 被查看的快照版本
 * @param signal 关闭目录、切换快照时取消
 */
export async function directoryMessages(snapshot: string, signal: AbortSignal) {
	const [user, assistant] = await Promise.all(["user", "assistant"].map(role => pages(snapshot, "type:message." + role, signal)));
	return [...user!, ...assistant!].filter(messageRole).sort((a, b) => a.sequence - b.sequence);
}

let loadController: AbortController | undefined;

/**
 * 仅在可见数据内建立浏览索引，跨页归属与检索的核验始终留给完整快照
 * @param snap 服务端已发布的快照版本
 * @param rows 当前页或时间轴采样返回的轻量行
 * @param info 该范围的关系、参与者、诊断和计量
 */
export function indexRows(snap: ISnapshot, rows: IRow[], info: IOverview): ILoaded {
	// 同一活动有多个确定归属时保留在根层级，关系面板列出全部依据
	const byId = new Map(rows.map(item => [item.id, item]));
	const parent = new Map<string, string>();
	const ambiguous = new Set<string>();
	for (const r of info.relations) {
		if (r.kind !== "contains" || r.confidence !== "confirmed" || !byId.has(r.from) || !byId.has(r.to)) continue;
		if (parent.has(r.to) && parent.get(r.to) !== r.from) ambiguous.add(r.to);
		parent.set(r.to, r.from);
	}
	for (const key of ambiguous) parent.delete(key);

	// 遇到互相包含的脏数据，保留全部关系依据，不让环上的对象消失在事件树里
	const visited = new Set<string>();
	for (const start of parent.keys()) {
		if (visited.has(start)) continue;
		const path = new Set<string>();
		let step: string | undefined = start;
		while (step && !visited.has(step)) {
			if (path.has(step)) {
				for (const key of path) parent.delete(key);
				break;
			}
			path.add(step);
			step = parent.get(step);
		}
		for (const key of path) visited.add(key);
	}
	return { snap, rows, info, byId, parent, chat: conversation(rows, byId, parent) };
}

let pageController: AbortController | undefined;
let pageTimer: number | undefined;

/** 大入口每次请求一段摘要，不在空闲时后台读完整份快照 */
export const visibleLimit = 200;

/** 停止仍在防抖、传输或等待返回的查找 */
function cancelPage() {
	clearTimeout(pageTimer);
	pageController?.abort();
	pageController = undefined;
}

/** 保留重读前的快照，取消本次打开及关联的进度读取 */
export function cancelLoad() {
	loadController?.abort();
	if (current().data) loadController = new AbortController();
	cancelPage();
	update({ busy: false, paging: false, stage: undefined, error: () => w("resourceCancelled") });
}

/**
 * 读取当前入口的阶段码，打开请求负责报告最终成功或错误
 * @param entry 当前会话入口
 * @param signal 打开结束或用户切换时中止
 */
async function progress(entry: string, signal: AbortSignal) {
	if (signal.aborted) return;
	try {
		const result = await api<{
			/** 当前进行的处理阶段 */
			stage: string;
		}>("progress", { entry }, signal);
		if (!signal.aborted && current().at.entry === entry && current().stage !== result.stage) update({ stage: result.stage });
	} catch {
		// 查询进度的临时故障不影响原打开任务
	}
	if (!signal.aborted) window.setTimeout(() => void progress(entry, signal), 550);
}

/**
 * 返回服务端需要的全量筛选范围，完整计数和当前页共享相同条件
 * @param at 会话、时间范围及查询条件
 */
export function scopeParams(at: ILocation) {
	const params: Record<string, string> = { q: at.query.trim() };
	if (at.actor) params.actor = at.actor;
	if (at.history) params.history = at.history;
	if (at.exceptions) params.issues = "1";
	if (at.range) {
		params.clock = at.clock ?? "unix";
		params.start = String(at.range[0]);
		params.end = String(at.range[1]);
	}
	return params;
}

/**
 * 按视图选择分页单位，树和对话保留原始行及发言顺序
 * @param at 当前浏览位置
 */
export function pageUnit(at: ILocation) {
	if (at.view !== "events") return "entity";
	return at.eventMode === "operations" ? "operation" : at.eventMode === "execution" ? "execution" : "entity";
}

/**
 * 将展示文字匹配解析为当前快照内的位置集合，统计和活动分页共享同一语言版本
 * @param snapshot 快照身份
 * @param params 查询及历史、时间、参与者范围
 * @param signal 切换语言或查询时终止扫描
 */
export async function workbenchParams(snapshot: string, params: Record<string, string>, signal: AbortSignal): Promise<Record<string, string>> {
	const scope = { ...params, workbench: "1" };
	if (visibleTerm(params.q ?? "") === undefined) return scope;
	const { q, actor, history } = params;
	const hits = await visibleHits(args => api<IPage>("events", { snapshot, ...args }, signal), snapshot,
		{ q: q!, unit: "entity", workbench: "1", ...(actor && { actor }), ...(history && { history }) }, signal);
	return { ...scope, q: "", visibleRows: JSON.stringify(hits.map(row => row.n)) };
}

/**
 * 从已发布的投影读取操作与统计页，只有可见文字查询依赖本机词典
 * @param snapshot 固定快照
 * @param params 查询、区间与异常过滤条件
 * @param offset 从零开始的页起点
 * @param signal 取消尚未完成的读取
 * @param entity 反向定位的目标
 * @param compact 是否面向统计或文件视图
 */
export function eventPage(snapshot: string, params: Record<string, string>, offset: number, signal: AbortSignal, entity?: string, compact = false) {
	const limit = compact ? 2000 : visibleLimit;
	const read = (args: Record<string, string>) => api<IPage>("events", { snapshot, ...args }, signal);
	if (visibleTerm(params.q ?? "") !== undefined) return visiblePage(read, snapshot, params, offset, limit, signal, entity, compact);
	return read({ ...params, offset: String(offset), limit: String(limit), ...(entity && { entity }), ...(compact && { compact: "1" }) });
}

/**
 * 按已发布快照取单页，反向定位时由宿主计算实体在结果内的偏移
 * @param snapshot 不可变快照版本
 * @param at 本次查询的完整筛选条件
 * @param offset 请求的零基结果偏移
 * @param signal 新查询或切入口时取消
 * @param entity 需要跨页揭示的原始端点
 */
async function readPage(snap: ISnapshot, at: ILocation, offset: number, signal: AbortSignal, entity?: string) {
	const snapshot = snap.id;
	if (!snap.v3) return eventPage(snapshot, scopeParams(at), offset, signal, entity);
	const params = await workbenchParams(snapshot, scopeParams(at), signal);
	const ordinal = entity && entity === at.selected && at.anchor ? at.ordinal : undefined;
	const page = await api<IPage>("events", { snapshot, ...params, unit: pageUnit(at), offset: String(offset), limit: String(visibleLimit),
		...(entity && { entity }), ...(ordinal !== undefined && ordinal >= 0 ? { ordinal: String(ordinal) } :
			entity && entity === at.selected && at.fact && { fact: at.fact }) }, signal);
	const term = visibleTerm(at.query);
	if (term !== undefined) for (const row of page.items) row.match = visibleMatch(row, term);
	return page;
}

/**
 * 只保留当前页的行和跨页邻边，不在浏览器合并已读过的历史页
 * @param snap 已发布的快照身份
 * @param info 与页面共用的精简概览
 * @param result 真实页及其全局命中数
 * @param query 触发本次请求的原始输入
 * @param offset 未返回定位偏移时使用的请求位置
 */
function pageData(snap: ISnapshot, info: IOverview, result: IPage, query: string, offset: number): ILoaded {
	const data = indexRows(snap, result.items, { ...info, relations: result.relations ?? [] });
	// 跨页浏览和搜索可能只返回执行行，在对话中保留这一段，不捏造分页外的消息
	const head = data.rows[0];
	if (head && !data.chat.stream.length) {
		data.chat.stream.push({ id: head.id, activities: data.rows });
		for (const row of data.rows) data.chat.owner.set(row.id, head.id);
	}
	const { total, issues, issueTargets, issueBefore, issueAfter } = result;
	data.page = { query, total, offset: result.offset ?? offset, issues, issueTargets, issueBefore, issueAfter,
		counts: result.counts, executions: result.executions, aligned: result.aligned };
	return data;
}

/**
 * 为当前页保存查询实际命中的端点，不把临近回执误标为输入命中
 * @param data 当前页及其快照
 */
function pageHits(data: ILoaded): IState["endpointHits"] {
	if (!data.page?.query) return;
	const rows = new Map<string, NonNullable<IRow["hits"]>>();
	for (const row of data.rows) if (row.hits?.length) rows.set(row.id, row.hits);
	if (rows.size) return { snapshot: data.snap.id, query: data.page.query, rows };
}

/**
 * 按需翻页或跨页反查，查询防抖和响应都绑定发起时的版本
 * @param offset 目标页零基偏移
 * @param entity 可选的原始定位对象
 * @param defer 是否等待输入稳定后再查询
 * @param jump 是否在换页后直接跳转至页首或页尾命中
 */
export function changePage(offset: number, entity?: string, defer = false, jump?: 1 | -1) {
	const { data, at } = current();
	if (!data?.page || data.snap.entry !== at.entry) return;
	cancelPage();
	const controller = pageController = new AbortController();
	const { signal } = controller;
	const same = () => !signal.aborted && data.snap.id === current().data?.snap.id && current().at.entry === at.entry;
	update({ paging: true, endpointHits: undefined });

	/** 仅将尚未失效的这一页呈现给工作台，避免迟到的命中改变选择 */
	async function next() {
		try {
			const result = await readPage(data!.snap, at, offset, signal, entity);
			if (!same()) return;
			const loaded = pageData(data!.snap, current().data!.info, result, at.query, offset);
			// 搜索保留已知活动的真实前文，不用命中列表里的上一条消息推断上下文
			if (at.query) for (const row of loaded.rows) {
				const context = data!.chat.context.get(row.id);
				if (context) loaded.chat.context.set(row.id, context);
			}

			// 目录可主动揭示筛选外的发言，仅补取该对象，不计入匹配总数
			if (entity && at.reveal && at.selected === entity && !loaded.byId.has(entity) && (at.query || at.range || at.exceptions)) {
				const extra = await api<IPage>("events", { snapshot: data!.snap.id, entity, limit: "1" }, signal);
				if (!same()) return;
				const row = extra.items.find(item => item.id === entity);
				if (row) {
					loaded.byId.set(row.id, row);
					if (messageRole(row)) loaded.chat.stream.push(row);
				}
			}
			update({ data: loaded, paging: false, endpointHits: pageHits(loaded), notice: undefined });
			const now = current().at;
			if (jump && result.items.length && now.selected === at.selected && now.jump === at.jump) {
				// 同一载体可含多个执行，跨页时按尝试顺序而非原始实体下标定位
				const id = result.executions?.at(jump === 1 ? 0 : -1);
				const edge = jump === 1 ? 0 : -1;
				const point = id ? result.items.flatMap(row => row.endpoints ?? []).find(p => p.canonical === id) :
					result.items.at(edge)?.hits?.at(edge);
				if (point) select(point.entity, true, { fact: point.fact, record: point.evidence[0] ?? 0 });
				else select(result.items.at(edge)!.id, true);
			} else if (entity && now.selected === entity && loaded.byId.has(entity)) {
				if (at.anchor && loaded.byId.get(entity)?.anchor !== at.anchor) {
					move({ selected: "", record: 0, version: undefined, anchor: undefined });
					update({ notice: () => w("thisLinkHasExpiredTheOriginalObject") });
				} else move({ selected: entity, reveal: true });
			}
		} catch (error) {
			if (!same()) return;
			update({ paging: false, notice: error instanceof ExpiredSnapshot ? error.render : () => w("filterQueryFailed") });
		}
	}
	if (defer) pageTimer = window.setTimeout(() => void next(), 180);
	else void next();
}

/**
 * 打开会话并原子切换分析数据，取消过期请求
 * @param entry 我们希望分析的入口
 * @param location 可选的定位上下文
 * @param checked 已经核对过跨来源关系的精确版本
 */
export async function load(entry: string, location?: ILocation, checked?: ISnapshot) {
	loadController?.abort();
	cancelPage();
	const controller = loadController = new AbortController();
	const { signal } = controller;
	const monitor = new AbortController();
	const timer = !pagesMode && !checked ? window.setTimeout(() => void progress(entry, AbortSignal.any([signal, monitor.signal])), 500) : undefined;
	const origin = current().drawer;
	const preserve = current().data?.snap.entry === entry;

	// 同一入口重读失败后仍保留原快照和已关闭的更新
	if (!preserve) update({ data: undefined, change: undefined });
	update({ busy: true, paging: false, stage: pagesMode ? undefined : "load", error: undefined, checkError: undefined, summaryError: undefined });
	try {
		const snap = checked ?? await api<ISnapshot>("open", { entry }, signal);
		const at = location ?? current().at;
		const paged = !pagesMode && snap.count > 2000;
		const [result, info] = await Promise.all([
			paged ? readPage(snap, at, 0, signal, at.selected) : pages(snap.id, "", signal),
			api<IOverview>("summary", { snapshot: snap.id, ...(paged && { compact: "1" }) }, signal),
		]);
		if (signal.aborted || entry !== current().at.entry) return;

		// 默认打开时略过会话元数据，避免首条提问前的过程因选中首行而自动展开
		const data = Array.isArray(result) ? indexRows(snap, result, info) : pageData(snap, info, result, at.query, 0);
		const { byId, chat, rows } = data;
		const view = at.view === "conversation" && !chat.messages.length ? "events" : at.view;
		// 演示优先打开有回执的文件读取，其他样本从工具或命令切入，保留链接中的明确定位
		let selected = at.selected;
		if (!selected && view === "conversation" && (pagesMode || document.documentElement.dataset.demo === "true")) {
			const read = info.relations.find(r => r.kind === "reads" && r.confidence === "confirmed" && chat.owner.has(r.from));
			selected = read?.from ?? rows.find(r => (r.kind === "tool" || r.kind === "command") && chat.owner.has(r.id))?.id ?? "";
		}
		selected ||= (view === "conversation" ? chat.messages[0]?.id : rows[0]?.id) || "";
		// 历史分支与行内位置独立于显示模式，实体内容变更或原位置消失时不得改选第一条事实
		const row = byId.get(selected);
		const point = at.ordinal === undefined ? undefined :
			row?.endpoints?.find((item, index) => (item.ordinal ?? index) === at.ordinal);
		const lost = !!selected && (!row || !!at.anchor && row.anchor !== at.anchor ||
			at.ordinal !== undefined && (!at.anchor || !at.selected || !point || at.fact !== undefined && point.fact !== at.fact));

		// 仅在主动切换会话成功后收起原抽屉，后台载入和重扫不打断插件浏览
		const drawer = current().drawer;
		update({ busy: false, stage: undefined, drawer: location && drawer === origin && drawer !== "plugin" ? undefined : drawer, data, change: undefined,
			endpointHits: pageHits(data),
			notice: lost ? () => w("thisLinkHasExpiredTheOriginalObject") : undefined });
		move({ ...at, view, window: location ? location.window : useViewport.getState(), selected: lost ? "" : selected,
			fact: lost ? undefined : point?.fact ?? at.fact, record: lost ? 0 : at.record, version: lost ? undefined : at.version });
	} catch (e) {
		if (!signal.aborted) update({ busy: false, stage: undefined, error: e instanceof DisplayError ? e.render : () => String((e as Error).message) });
	} finally {
		clearTimeout(timer);
		monitor.abort();
	}
}

/**
 * 切换到另一入口并保留返回路径
 * @param entry 目标键
 * @param selected 要定位的实体
 * @param checked 可选的已确认快照，禁止以更新后的同名对象替代
 */
export function open(entry: string, selected = "", checked?: ISnapshot) {
	// 检查器已核对过关联记录的快照，跨来源时在完整演示中继续阅读
	if (embedded) {
		window.open(demoLink(selected, entry), "_blank", "noopener");
		return;
	}
	showSession();
	restore = undefined;
	const next: ILocation = {
		entry, selected, query: "", exceptions: false, panel: "details", view: selected ? "events" : "conversation", record: 0, folded: new Set(), expanded: new Map(), sort: "", eventMode: "operations", reveal: true,
		side: "after", version: undefined, collapsed: undefined,
		range: undefined, window: undefined, clock: undefined, history: undefined, actor: undefined, fact: undefined
	};
	move(next, true);
	void load(entry, next, checked);
}

/**
 * 区分需要重新读取的失效快照和可重试的临时故障，同一故障持续期间保留关闭状态
 * @param field 发起请求的后台任务对应的提示字段
 * @param cause 请求失败的原因
 */
function pollFailure(field: "checkError" | "summaryError", cause: unknown) {
	const reload = cause instanceof ExpiredSnapshot;

	// 两个后台任务共享快照，任一确认失效后都需重新打开入口
	if (reload) field = "checkError";
	if (current()[field]?.reload === reload) return;
	const message = reload ? cause.render : () => field === "checkError" ?
		w("unableToCheckForChangesRetrying") : w("unableToUpdateAnalysisRetrying");
	update({ [field]: { message, reload } });
}

/**
 * 独立分析器发布读数时只更新对应快照的概览，保持原有选择、折叠和阅读位置
 * @param snapshot 正在查看的快照
 * @param pending 是否还有分析器未完成
 * @param onFull 统计或文件视图仅更新完整概览，保留紧凑行与首屏概览各自的范围
 */
export function useSummary(snapshot: string, pending?: boolean, onFull?: (info: IOverview) => void) {
	const paused = useApp(s => s.busy || !!s.checkError?.reload);
	useEffect(() => {
		if (pagesMode || !pending || paused) return;
		const c = new AbortController();

		/** 仅更新仍在查看的快照，并在分析未结束时继续轮询 */
		const tick = async() => {
			try {
				const info = await api<IOverview>("summary", { snapshot, ...(!onFull && current().data?.page && { compact: "1" }) }, c.signal);
				const data = current().data;
				if (c.signal.aborted || snapshot !== data?.snap.id) return;
				if (onFull) {
					onFull(info);
					if (current().summaryError) update({ summaryError: undefined });
				} else {
					if (data.page) info.relations = data.info.relations;
					update({ data: { ...data, info }, summaryError: undefined });
				}
				if (info.pending) timer = window.setTimeout(tick, 1000);
			} catch (cause) {
				if (c.signal.aborted || current().data?.snap.id !== snapshot) return;
				pollFailure("summaryError", cause);
				if (!(cause instanceof ExpiredSnapshot)) timer = window.setTimeout(tick, 5000);
			}
		};
		let timer = window.setTimeout(tick, 1000);
		return () => {clearTimeout(timer); c.abort();};
	}, [snapshot, pending, paused, onFull]);
}

/**
 * 定位一个会话的首选入口
 * @param row 目录行
 */
export function preferred(row: ISessionRow) {
	return row.entries.find(e => e.id === row.preferred) ?? row.entries[0];
}

let discovery = 0;
/**
 * 加载插件状态和目录，独立于当前入口
 * @param refresh 是否主动扫描目录
 */
export async function discover(refresh = false) {
	const token = ++discovery;
	try {
		const catalog = await api<ICatalog>("catalog", refresh ? { refresh: "1" } : {});
		if (token !== discovery) return;

		// 扫描期间保留尚未返回的插件条目，避免重置会话列表和详情布局
		const pending = new Set(catalog.plugins.filter(p => p.status === "loading").map(p => p.id));
		const previous = current().catalog;
		const seen = new Set(catalog.sessions.map(s => s.plugin + "\0" + s.id));
		const missing = previous.sessions.filter(s => pending.has(s.plugin) && !seen.has(s.plugin + "\0" + s.id));

		// 扫描中的响应缺少完整名称和扩展声明，沿用最近确认的内容，避免已打开的轨道和检查器闪烁
		const plugins = catalog.plugins.map(plugin => {
			if (!pending.has(plugin.id)) return plugin;
			const last = previous.plugins.find(p => p.id === plugin.id);
			return last ? { ...last, status: plugin.status, message: undefined } : plugin;
		});
		update({ catalog: { plugins, sessions: missing.length ? [...catalog.sessions, ...missing] : catalog.sessions } });
		if (pending.size) {
			window.setTimeout(() => token === discovery && void discover(), 1100);
		}
		const { at } = current();
		if (!current().data && !loadController) {
			if (at.entry) {
				if (!pending.size || catalog.sessions.some(s => s.entries.some(e => e.id === at.entry))) void load(at.entry);
			}
			else {
				// 等合成目录齐备再按更新时间选择首条，避免插件扫描先后改变演示的起点
				if (pending.size && document.documentElement.dataset.demo === "true") return;
				const entry = catalog.sessions.find(s => !s.diagnostic && !s.parent && !s.archived && preferred(s));
				if (entry) {
					move({ entry: preferred(entry)!.id });
					void load(current().at.entry);
				} else update({ busy: catalog.plugins.some(p => p.status === "loading") });
			}
		}
	} catch {
		if (token === discovery) update({ busy: false, error: () => w("unableToReadTheDirectoryCheckThe") });
	}
}

/** 加载静态目录并打开指定场景，恢复示例时只清空当前嵌入页 */
export async function startDemo() {
	const token = ++discovery;
	if (embedded) {
		loadController?.abort();
		update({ at: initial(), data: undefined, base: undefined, drawer: undefined });
	}
	update({ busy: true, error: undefined, notice: undefined });

	try {
		// 先解析轻量目录和教学定位，完整演示的活动直链优先于默认场景
		const [catalog, scenes] = await Promise.all([
			api<ICatalog>("catalog", {}), api<Record<string, IScene>>("scenes", {})
		]);
		if (token !== discovery) return;
		const origin = current().at;
		const preset = scene && Object.hasOwn(scenes, scene) ? scene : undefined;
		const target = scenes[preset ?? "taa-read"]!;
		const at: ILocation = origin.entry ? origin : {
			...origin, entry: target.entry, selected: target.entity, view: preset ? "events" : "conversation"
		};
		update({ catalog, at });
		await load(at.entry, at);

		// 等事件树建立索引后再走正常搜索流程，让清空、展开和组合导航使用同一套状态
		const loaded = current();
		if (token !== discovery || loaded.data?.snap.entry !== at.entry || loaded.at.selected !== at.selected) return;
		const searching = preset === "taa-search" && at.entry === target.entry && at.selected === target.entity && at.view === "events";
		if (searching) changeQuery("command:python3 output:-320");
		else if (!embedded && at.view === "events" && at.selected) inspect();
	} catch {
		if (token === discovery) update({ busy: false, error: () => tr("web.demo.error", "无法加载演示数据，请重试", "Unable to load the demo. Please retry.") });
	}
}

/** 为完整工作台注册浏览器历史，仅本机服务需要检查快照更新 */
export function boot() {
	if (embedded) return void startDemo();
	window.addEventListener("popstate", () => {
		if (activeKey) savePlace(activeKey, current().at);
		activeKey = history.state?.key;
		const target = activeKey ? places.get(activeKey) : undefined;
		const at = target?.at ?? initial();
		restore = target && { ...target };
		if (!at.entry) return;
		showSession();
		useViewport.setState(at.window, true);
		const data = current().data;
		if (at.entry === data?.snap.entry && at.anchor && (!data.page || data.byId.has(at.selected)) && data.byId.get(at.selected)?.anchor !== at.anchor) {
			update({ at: { ...at, selected: "", fact: undefined, ordinal: undefined, record: 0, version: undefined, anchor: undefined },
				drawer: undefined, notice: () => w("thisLinkHasExpiredTheOriginalObject") });
			return;
		}
		update({ at, drawer: undefined });
		if (at.entry !== data?.snap.entry) void load(at.entry, at);
		else if (!target && at.ordinal !== undefined) void load(at.entry, at, data.snap);
		else if (data?.page) changePage(0, at.selected);
	});
	if (pagesMode) return void startDemo();

	// 每次打开入口都有独立的取消信号，慢请求不能与下一轮重叠或覆盖重新读取的结果
	let checking: AbortSignal | undefined;
	window.setInterval(async () => {
		const { data, busy } = current();
		const signal = loadController?.signal;
		if (!data || busy || current().checkError?.reload || document.hidden || !signal || checking === signal) return;
		checking = signal;
		try {
			const result = await api<TChanges>("changes", { snapshot: data.snap.id }, signal);
			if (signal.aborted || current().checkError?.reload) return;

			// 缺少版本的响应无法确认更新，也不能据此清除已关闭的版本
			if (typeof result.changed !== "boolean" || result.changed && (typeof result.version !== "string" || !result.version)) {
				throw new Error(w("invalidUpdateResponse"));
			}

			// 同一版本沿用已有提示及其关闭状态，来源恢复原状时撤下提示
			const { change, checkError } = current();
			const version = result.changed ? result.version : undefined;
			if (change?.version !== version) {
				update({ checkError: undefined, change: version ? { version, message: () => w("sourceChangedViewingTheOriginalSnapshot"), reload: true } : undefined });
			} else if (checkError) update({ checkError: undefined });
		} catch (cause) {
			if (!signal.aborted && !current().checkError?.reload) pollFailure("checkError", cause);
		} finally {
			if (checking === signal) checking = undefined;
		}
	}, 5000);
	void discover();
}

/**
 * 提供分页查询的命中集合，忽略迟到的搜索结果
 * @param snapshot 查询版本
 * @param query 搜索词
 */
export function useMatches(snapshot: string, query: string) {
	const scope = useApp(s => JSON.stringify([s.at.history, s.at.actor, pageUnit(s.at) === "execution"]));
	const page = useApp(s => s.data?.page && s.data.snap.id === snapshot ? s.data : undefined);
	const term = visibleTerm(query);
	const language = useLanguageVersion();
	const previous = useRef(language);
	const small = useApp(s => term !== undefined && !page && s.data?.snap.id === snapshot ? s.data.rows : undefined);
	const visible = useMemo(() => {
		if (!small || term === undefined) return;
		const result = new Map<string, IRowMatch>();
		for (const row of small) {
			const match = visibleMatch(row, term);
			if (match) result.set(row.id, match);
		}
		return result;
	}, [small, term, language]);
	useEffect(() => {
		// 重新筛选译文时保留可定位的端点，事实查询无需重发请求
		if (previous.current !== language && page && term !== undefined) changePage(0, current().at.selected);
		previous.current = language;
	}, [page, language, term]);
	const paging = useApp(s => s.paging);
	const hits = useMemo(() => page && query.trim() && page.page?.query === query ?
		new Map(page.rows.map(row => [row.id, row.match ?? {}])) : undefined, [page, query]);
	const [matches, set] = useState<[string, string, Map<string, IRowMatch>]>();
	useEffect(() => {
		if (page) return;
		if (!query.trim() || term !== undefined) {
			set(undefined);
			if (current().endpointHits) update({ endpointHits: undefined });
			return;
		}
		const c = new AbortController();
		const timer = setTimeout(() => {
			void pages(snapshot, query.trim(), c.signal).then(rows => {
				if (c.signal.aborted) return;
				const hits = new Map<string, NonNullable<IRow["hits"]>>();
				for (const row of rows) if (row.hits?.length) hits.set(row.id, row.hits);
				if (hits.size || current().endpointHits) update({ endpointHits: hits.size ? { snapshot, query, rows: hits } : undefined });
				set([snapshot, query, new Map(rows.map(r => [r.id, r.match ?? {}]))]);
			}).catch(() => {
				if (!c.signal.aborted) {
					set([snapshot, query, new Map()]);
					update({ notice: () => w("filterQueryFailed"), endpointHits: undefined });
				}
			});
		}, 180);
		return () => { c.abort(); clearTimeout(timer); };
	}, [snapshot, query, page, term, scope]);

	// 同名查询在新快照内也要重新定位，避免沿用上一会话的命中标识
	if (page) return { matches: hits, searching: !!paging };
	if (visible) return { matches: visible, searching: false };
	const active = matches?.[0] === snapshot ? matches : undefined;
	return { matches: query.trim() ? active?.[2] : undefined, searching: !!query.trim() && active?.[1] !== query };
}
