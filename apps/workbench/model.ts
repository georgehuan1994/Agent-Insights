import { create } from "zustand";
import { useEffect, useState } from "react";
import type { Catalog, Detail, Overview, Page, Row, SessionRow, Snapshot } from "../../packages/engine/protocol.ts";
import type { Measurement } from "@agent-insights/sdk";

/** 分析页面的主视图 */
export const views = ["事件", "对话", "文件", "统计"] as const;
/** 检查器视图 */
export const inspectors = ["详情", "状态", "关联", "证据"] as const;
/** 绝对毫秒、独立时钟毫秒或顺序轴下标的范围 */
export type Interval = [number, number];
/** 一次可回到的定位，除对象标识外均只在浏览器内存中保留 */
interface Location {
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

	/** 检查执行状态时采用的事件边界 */
	side: "before"|"after";

	/** 同一操作包含多个文件时，定位其中一个具体版本 */
	version?: string;

	/** 结构化查询 */
	query: string;

	/** 是否在查询和分析区间内仅显示失败、拒绝的活动 */
	exceptions: boolean;

	/** 活动时钟域，省略时由数据决定 */
	clock?: string;

	/** 概览可见范围 */
	window?: Interval;

	/** 参与分析的范围 */
	range?: Interval;

	/** 当前折叠的层级 */
	folded: Set<string>;

	/** 时间、时长等排序字段，减号前缀表示降序 */
	sort: string;

	/** 是否为平铺浏览 */
	flat: boolean;

	/** 仅在跳转时临时显示隐藏目标 */
	reveal?: boolean;
}

/** 只读快照中的索引 */
export interface Loaded {
	/** 快照版本 */
	snap: Snapshot;

	/** 轻量活动摘要 */
	rows: Row[];

	/** 关系、文件及计量 */
	info: Overview;

	/** 按标识访问活动的索引 */
	byId: Map<string, Row>;

	/** 已确认归属的展示父级 */
	parent: Map<string, string>;
}

/** 两个并列显示的对象保持各自快照身份 */
export interface Baseline {
	/** 固定版本 */
	snapshot: string;

	/** 入口 */
	entry: string;

	/** 固定对象 */
	detail: Detail;

	/** 固定对象的计量 */
	measurements: Measurement[];

	/** 固定时的状态边界 */
	side: Location["side"];
}

/** 应用状态 */
interface State {
	/** 页面定位 */
	at: Location;

	/** 会话与插件 */
	catalog: Catalog;

	/** 正在展示的完整索引 */
	data?: Loaded;

	/** 尚有数据在加载 */
	busy: boolean;

	/** 待确认更新 */
	stale: boolean;

	/** 打开失败提示 */
	error?: string;

	/** 比较基准 */
	base?: Baseline;

	/** 当前临时打开的会话目录或检查器 */
	drawer?: "nav" | "inspect";

	/** 当前弹窗 */
	modal?: "command" | "plugin";

	/** 提示消息 */
	notice?: string;
}

/**
 * 生成可独立持久化的入口及对象地址，排除搜索词和本地路径
 * @param at 定位状态
 */
export function link(at: Location): string {
	const params = new URLSearchParams({ entry: at.entry, entity: at.selected, tab: at.view, inspect: at.panel, ref: String(at.record) });
	if (at.side==="before") params.set("side",at.side);
	if (at.anchor) params.set("anchor",at.anchor);
	return "#" + params;
}

/** 恢复由地址栏提供的定位 */
function initial(): Location {
	const params = new URLSearchParams(location.hash.slice(1));
	return {
		entry: params.get("entry") ?? "", selected: params.get("entity") ?? "", query: "", exceptions:false,
		anchor:params.get("anchor") ?? undefined,
		panel: inspectors.find(x => x === params.get("inspect")) ?? "详情",
		view: views.find(x => x === params.get("tab")) ?? "事件",
		side: params.get("side")==="before" ? "before" : "after",
		record: Number(params.get("ref")) || 0, folded: new Set(), sort: "", flat: false, reveal: true
	};
}

export const useApp = create<State>(() => ({
	at: initial(), catalog: { sessions: [], plugins: [] }, busy: true, stale: false
}));
export const update = useApp.setState;
const current = useApp.getState;

// 时间轴平移和缩放不改变筛选区间，只有画布需要逐帧重绘
export const useViewport = create<Interval | undefined>(()=>undefined);

/** 历史条目保留同一任务内的两个独立滚动位置 */
interface Place {
	/** 离开时的选择 */
	at: Location;

	/** 中间面板滚动位置 */
	scroll?: number;

	/** 详情滚动位置 */
	inspector?: number;
}
const places = new Map<string, Place>();
let restore: Place | undefined;
let activeKey: string | undefined = history.state?.key;

/**
 * 离开当前地址时收集浏览位置，前进和后退均保留阅读上下文
 * @param key 当前浏览器历史项
 * @param at 即将离开的定位
 */
function savePlace(key: string, at: Location) {
	places.set(key,{ at:{ ...at,window:useViewport.getState() }, scroll: document.getElementById("events")?.scrollTop, inspector: document.getElementById("detail")?.scrollTop });
	if (places.size > 100) places.delete(places.keys().next().value!);
}

/**
 * 更新选择，必要时为下一次后退保留当前阅读位置
 * @param patch 新的页面定位
 * @param push 是否增加历史项
 */
export function move(patch: Partial<Location>, push = false) {
	const before = current().at;
	const at = { ...before, ...patch };
	const data = current().data;
	if (at.entry===data?.snap.entry) at.anchor=data.byId.get(at.selected)?.anchor;
	else if (before.entry!==at.entry) at.anchor=undefined;
	const hash=link(at);
	if (push && (link(before) !== hash || at.version!==before.version)) {
		if (!activeKey) {
			activeKey=crypto.randomUUID();
			history.replaceState({ key:activeKey }, "", link(before));
		}
		savePlace(activeKey,before);
		activeKey=crypto.randomUUID();
		history.pushState({ key:activeKey }, "", hash);
	} else if (at.entry && hash!==location.hash) history.replaceState(history.state, "", hash);
	if (Object.hasOwn(patch,"window")) useViewport.setState(patch.window,true);
	update({ at });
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
export function select(id: string, reveal = false, patch: Partial<Location> = {}) {
	restore = undefined;
	move({ selected: id, record: 0, version:undefined, reveal, ...patch }, true);
}

/** 显式查看当前对象，避免方向键浏览或切换文件版本时遮住列表 */
export function inspect() {
	if (current().data) update({ drawer: "inspect" });
}

/**
 * 读取本机 API，取消信号随组件和浏览目标切换
 * @param endpoint 固定路由
 * @param params 不透明资源标识和查询条件
 * @param signal 取消信号
 */
export async function api<T>(endpoint: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
	const response = await fetch("/api/" + endpoint + "?" + new URLSearchParams(params), { signal, headers: { "x-agent-insights": "1" } });
	if (!response.ok) throw new Error(response.status === 410 || response.status === 409 ?
		"快照已失效，请重新读取" : "无法读取此项，请核对数据来源（" + response.status + "）");
	return response.json();
}

/**
 * 按页读取摘要或搜索命中，不把正文及证据加载进列表
 * @param snapshot 当前快照
 * @param q 查询文本
 * @param signal 翻页期间切换任务时停止读取
 */
async function pages(snapshot: string, q: string, signal: AbortSignal) {
	const rows: Row[] = [];
	while (!signal.aborted) {
		const batch = await api<Page>("events", { snapshot, q, offset: String(rows.length), limit: "2000" }, signal);
		rows.push(...batch.items);
		if (!batch.items.length || rows.length >= batch.total) break;
	}
	return rows;
}

let loadController: AbortController | undefined;

/**
 * 打开会话并原子切换分析数据，取消过期请求
 * @param entry 我们希望分析的入口
 * @param location 可选的定位上下文
 * @param checked 已经核对过跨来源关系的精确版本
 */
export async function load(entry: string, location?: Location, checked?: Snapshot) {
	loadController?.abort();
	const controller = loadController = new AbortController();
	const { signal } = controller;
	const preserve = current().data?.snap.entry === entry;
	if (!preserve) update({ data: undefined });
	update({ busy: true, stale: false, error: undefined });
	try {
		const snap = checked ?? await api<Snapshot>("open", { entry }, signal);
		const [rows, info] = await Promise.all([pages(snap.id, "", signal), api<Overview>("summary", { snapshot: snap.id }, signal)]);
		if (signal.aborted || entry !== current().at.entry) return;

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
			let step: string|undefined = start;
			while (step && !visited.has(step)) {
				if (path.has(step)) {
					for (const key of path) parent.delete(key);
					break;
				}
				path.add(step);
				step=parent.get(step);
			}
			for (const key of path) visited.add(key);
		}
		const at = location ?? current().at;
		const selected = at.selected || rows[0]?.id || "";
		const lost = !!selected && (!byId.has(selected) || !!at.anchor && byId.get(selected)?.anchor!==at.anchor);
		update({ busy: false, drawer:undefined, data: { snap, rows, info, parent, byId }, notice: lost ? "定位失效，原对象已变化或不存在" : undefined });
		move({ ...at, window:location ? location.window : useViewport.getState(), selected: lost ? "" : selected,
			record:lost ? 0 : at.record, version:lost ? undefined : at.version });
	} catch (e) {
		if (!signal.aborted) update({ busy: false, error: String((e as Error).message) });
	}
}

/**
 * 切换到另一入口并保留返回路径
 * @param entry 目标键
 * @param selected 要定位的实体
 * @param checked 可选的已确认快照，禁止以更新后的同名对象替代
 */
export function open(entry: string, selected = "", checked?: Snapshot) {
	restore = undefined;
	const next: Location = {
		entry, selected, query: "", exceptions:false, panel: "详情", view: "事件", record: 0, folded: new Set(), sort: "", flat: false, reveal: true,
		side:"after", version:undefined,
		range: undefined, window: undefined, clock: undefined
	};
	move(next, true);
	void load(entry, next, checked);
}

/**
 * 独立分析器发布读数时只更新对应快照的概览，保持原有选择、折叠和阅读位置
 * @param snapshot 正在查看的快照
 * @param pending 是否还有分析器未完成
 */
export function useSummary(snapshot:string,pending?:boolean) {
	useEffect(()=>{
		if (!pending) return;
		const c=new AbortController();

		/** 仅更新仍在查看的快照，并在分析未结束时继续轮询 */
		const tick=async()=>{
			try {
				const info=await api<Overview>("summary",{snapshot},c.signal);
				const data=current().data;
				if (c.signal.aborted || snapshot!==data?.snap.id) return;
				update({data:{...data,info}});
				if (info.pending) timer=window.setTimeout(tick,1000);
			} catch {
				if (!c.signal.aborted && current().data?.snap.id===snapshot) update({notice:"无法更新分析结果，请重新读取快照",stale:true});
			}
		};
		let timer=window.setTimeout(tick,1000);
		return ()=>{clearTimeout(timer);c.abort();};
	},[snapshot,pending]);
}

/**
 * 定位一个会话的首选入口
 * @param row 目录行
 */
export function preferred(row: SessionRow) {
	return row.entries.find(e => e.id === row.preferred) ?? row.entries[0];
}

let discovery = 0;
/**
 * 加载插件状态和目录，独立于当前入口
 * @param refresh 是否主动扫描目录
 */
export async function discover(refresh=false) {
	const token = ++discovery;
	try {
		const catalog = await api<Catalog>("catalog", refresh ? {refresh:"1"} : {});
		if (token !== discovery) return;
		// 扫描期间保留尚未返回的插件条目，避免重置会话列表和详情布局
		const pending = new Set(catalog.plugins.filter(p=>p.status==="loading").map(p=>p.id));
		const previous = current().catalog;
		const seen = new Set(catalog.sessions.map(s=>s.plugin+"\0"+s.id));
		const missing = previous.sessions.filter(s=>pending.has(s.plugin) && !seen.has(s.plugin+"\0"+s.id));
		update({ catalog: missing.length ? {...catalog,sessions:[...catalog.sessions,...missing]} : catalog });
		if (pending.size) {
			window.setTimeout(() => token === discovery && void discover(), 1100);
		}
		const { at } = current();
		if (!current().data && !loadController) {
			if (at.entry) {
				if (!pending.size || catalog.sessions.some(s=>s.entries.some(e=>e.id===at.entry))) void load(at.entry);
			}
			else {
				const entry = catalog.sessions.find(s => !s.diagnostic && !s.parent && !s.archived && preferred(s));
				if (entry) {
					move({ entry: preferred(entry)!.id });
					void load(current().at.entry);
				} else update({ busy: catalog.plugins.some(p => p.status === "loading") });
			}
		}
	} catch {
		if (token === discovery) update({ busy: false, error: "无法读取目录，请检查本机服务" });
	}
}

/** 注册浏览器历史及快照更新检查 */
export function boot() {
	window.addEventListener("popstate", () => {
		if (activeKey) savePlace(activeKey,current().at);
		activeKey=history.state?.key;
		const target = activeKey ? places.get(activeKey) : undefined;
		const at = target?.at ?? initial();
		restore = target && {...target};
		if (!at.entry) return;
		useViewport.setState(at.window,true);
		const data=current().data;
		if (at.entry===data?.snap.entry && at.anchor && data.byId.get(at.selected)?.anchor!==at.anchor) {
			update({at:{ ...at,selected:"",record:0,version:undefined,anchor:undefined },drawer:undefined,notice:"定位失效，原对象已变化或不存在"});
			return;
		}
		update({ at, drawer: undefined });
		if (at.entry !== data?.snap.entry) void load(at.entry, at);
	});
	window.setInterval(async () => {
		const snapshot = current().data?.snap.id;
		if (!snapshot || current().stale || current().busy || document.hidden) return;
		try {
			const result = await api<{
				/** 来源是否改变 */
				changed: boolean;
			}>("changes", { snapshot });
			if (snapshot === current().data?.snap.id && result.changed) update({ stale: true });
		} catch {
			if (snapshot === current().data?.snap.id) update({ stale: true });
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
	const [matches, set] = useState<[string,Set<string>]>();
	useEffect(() => {
		if (!query.trim()) {
			set(undefined);
			return;
		}
		const c = new AbortController();
		const timer = setTimeout(() => {
			void pages(snapshot, query.trim(), c.signal).then(rows => {
				if (!c.signal.aborted) set([query,new Set(rows.map(r => r.id))]);
			}).catch(() => {
				if (!c.signal.aborted) {
					set([query,new Set()]);
					update({ notice: "筛选查询失败" });
				}
			});
		}, 180);
		return () => { c.abort(); clearTimeout(timer); };
	}, [snapshot, query]);
	return {matches:query.trim() ? matches?.[1] : undefined,searching:!!query.trim() && matches?.[0]!==query};
}
