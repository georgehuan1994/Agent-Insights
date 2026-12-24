import { getLocale, useLanguageVersion } from "./i18n.ts";
import { labelText, quantity, w } from "./messages.ts";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Checkbox, Toolbar } from "radix-ui";
import { ArrowDown, ArrowUp, Bookmark, bookmarkIcon, Check, CaretDown, CaretRight, Focus, Minus, Plus, FitTimeline, SlidersHorizontal, X, groups } from "./icons.ts";
import type { IContributions } from "@agent-insights/sdk";
import type { IRow } from "../../packages/engine/protocol.ts";
import { ActivityCaption } from "./chat.tsx";
import { activityLabel, messageLabel, messageRole } from "./conversation.ts";
import { Dialog, duration, group, IconButton, Popup, pref, save, Status, Tabs } from "./display.tsx";
import { move, select, useApp, useViewport, type TInterval, type ILoaded } from "./model.ts";
import type { IFlameApi, IFlameData, IFlameTrack, TFlameWindow } from "./flame/contract.ts";

// 操作日志中的历史变化只能按写入位置定位，不影响会话初次打开时的时钟选择
const untimedHistory = new Set([
	"copilot.modelState", "copilot.pendingRequests", "copilot.hasPendingEdits",
	"copilot.editedFileEvents", "copilot.customTitle", "copilot.toolInputRetry"
]);

/** 单个时钟域内的坐标及事件索引 */
export interface IAxis {
	/** 轴类型 */
	name: string;

	/** 按页签顺序排列的全部时钟域，最后一项为顺序轴 */
	clocks: string[];

	/** 当前所有可比较的坐标 */
	points: Map<string, TInterval>;

	/** 共用计时的记录及其来源，顺序轴上的记录各自占位 */
	timingSources: Map<string, string>;

	/** 可缩放的完整区间 */
	full: TInterval;
}

/**
 * 独立时钟禁止按时间拼接，未计时活动总能在顺序轴中访问
 * @param data 分析快照
 * @param clock 用户选择的时钟域
 */
export function axisFor(data: ILoaded, clock?: string): IAxis {
	const domains = new Map<string, number>();
	let candidates = 0;
	for (const row of data.rows) {
		// 中间状态只有操作顺序，保存次数不应影响原会话的默认时钟
		if (row.start === undefined && untimedHistory.has(row.kind)) continue;
		candidates++;
		const key = row.clock ?? "unix";
		if (row.start !== undefined) domains.set(key, (domains.get(key) ?? 0) + 1);
	}
	const clocks = [...domains].sort((a, b) => b[1] - a[1]).map(([key]) => key);
	const primary = clocks[0] ?? "";
	const preferred = (domains.get(primary) ?? 0) >= candidates * 0.5 && primary ? primary : "sequence";
	clocks.push("sequence");
	const name = clock && clocks.includes(clock) ? clock : preferred;
	const points = new Map<string, TInterval>();
	const timingSources = new Map<string, string>();
	let lo = Infinity, hi = -Infinity;
	for (const [i, row] of data.rows.entries()) {
		if (name !== "sequence" && (row.start === undefined || (row.clock ?? "unix") !== name)) continue;
		const start = name === "sequence" ? i + 1 : row.start!;
		const end = name === "sequence" ? start : Math.max(start, row.end ?? start + (row.duration ?? 0));
		lo = Math.min(lo, start);
		hi = Math.max(hi, end);
		points.set(row.id, [start, end]);

		// 同一工具的模型提议与实际执行卡片共享时间，仅在两端坐标一致时共用一条图形
		const source = row.attributes?.timingEntity;
		if (name !== "sequence" && row.attributes?.timingSource === "toolInvocationSerialized" && typeof source === "string" && source !== row.id) {
			const owner = data.byId.get(source);
			if (owner && owner.start === row.start && owner.end === row.end && owner.clock === row.clock) timingSources.set(row.id, source);
		}
	}
	return { name, clocks, points, timingSources, full: points.size ? [lo, Math.max(hi, lo + 1)] : [0, 1] };
}

/**
 * 区分主线发言和归入执行段的子代理发言，预览仅在工作台内使用
 * @param data 已完成对话归属计算的快照
 * @param row 时间轴对应的真实活动
 * @param preview 是否附上脱敏后的单行摘要，默认只给隔离图表提供标题
 */
function timelineLabel(data: ILoaded, row: IRow, preview = false) {
	if (preview) return activityLabel(row, data.chat);
	const title = messageLabel(row);
	return data.chat.delegated.has(row.id) && messageRole(row) ? w("subagent2") + title : title;
}

/**
 * 将插件声明和活动摘要投影到同一个时钟，按轨道分配火焰图数据
 * @param data 当前快照与计量读数
 * @param axis 可比较的时间或顺序
 * @param extensions 会话来源声明的轨道
 */
function tracks(data: ILoaded, axis: IAxis, extensions?: IContributions) {
	const result = new Map<string, IFlameTrack>();
	/**
	 * 只向图表传入绘制和选择需要的摘要，保留原始时间单位
	 * @param key 稳定轨道键，扩展轨道如 `ext.tests`
	 * @param title 轨道标题
	 * @param id 活动标识
	 * @param value 计量读数，普通活动省略
	 */
	function append(key: string, title: string, id: string, value?: number) {
		const point = axis.points.get(id), row = data.byId.get(id);
		if(!point || !row) return;
		let track = result.get(key);
		if(!track) {
			track = { key, title, entries: [] };
			result.set(key, track);
		}

		// 角色标记与主线消息目录一致，子代理发言和共用消息标识的计量仍按普通活动绘制
		const role = value === undefined && !data.chat.delegated.has(id) ? messageRole(row) : undefined;
		track.entries.push({ id, start: point[0], end: point[1], title: timelineLabel(data, row), role, outcome: row.outcome, value });
	}

	// 将扩展规则索引到类型，避免为每个事件遍历所有插件声明
	const byKind = new Map<string, Array<NonNullable<IContributions["tracks"]>[number]>>();
	for(const t of extensions?.tracks ?? []) {
		if(t.type === "counter" || !t.kind) continue;
		const items = byKind.get(t.kind) ?? [];
		items.push(t);
		byKind.set(t.kind, items);
	}
	for(const row of data.rows) {
		if(axis.timingSources.has(row.id)) continue;
		const matches = byKind.get(row.kind);
		if(matches){
			for(const t of matches) append("ext." + t.id, t.title, row.id);
		} else {
			const key = group(row);
			append(key, labelText(groups[key]![0]), row.id);
		}
	}

	// 计量以活动为定位依据，与活动本身共享选择
	for(const m of data.info.measurements) {
		const title = extensions?.tracks?.find(t => t.type === "counter" && t.metric === m.metric)?.title ??
			extensions?.metrics?.find(item => item.id === m.metric)?.title ?? m.metric;
		append("metric." + m.metric, title, m.subject, m.value);
	}
	for(const track of result.values()) track.entries.sort((a, b) => a.start - b.start || b.end - a.end);
	return [...result.values()];
}

/**
 * 从时间轴定位真实活动，阅读对话时就地展开目标所在段，其他视图沿用事件表定位
 * @param id 单击轨道或从密集候选中选择的活动标识
 */
function locateActivity(id: string) {
	// 图表挂载后仍可切换页签，命中时读取当前视图，避免切换页签重建时间轴
	select(id, true, { view: useApp.getState().at.view === "对话" ? "对话" : "事件" });
}

/**
 * 防止视窗移出数据边界
 * @param from 新起点
 * @param width 新长度
 * @param full 时钟完整区间
 */
function clamp(from: number, width: number, full: TInterval): TInterval {
	const size = Math.min(full[1] - full[0], Math.max(1, width));
	const start = Math.max(full[0], Math.min(full[1] - size, from));
	return [start, start + size];
}

/**
 * 保持当前缩放并将事件移到视窗内，长事件优先露出起点和前文
 * @param axis 当前时钟的完整区间和活动坐标
 * @param point 目标事件的起止位置
 * @returns 平移后的可见范围，未缩放时沿用全局视图
 */
export function eventWindow(axis: IAxis, point: TInterval): TInterval | undefined {
	const view = useViewport.getState();
	if (!view) return;
	const width = view[1] - view[0];
	const [lo, hi] = axis.full;
	if (width >= hi - lo) return;

	// 短事件居中，超过视窗宽度的事件在左侧预留一成空间，靠近两端时贴边
	const duration = point[1] - point[0];
	const before = duration > width ? width / 10 : (width - duration) / 2;
	const start = Math.max(lo, Math.min(hi - width, point[0] - before));
	return [start, start + width];
}

/** 由工作台负责布局、选择和筛选的执行概览 */
interface ITimeline {
	/** 本次执行的完整数据 */
	data: ILoaded;

	/** 当前时钟 */
	axis: IAxis;

	/** 已注册的轨道和字段 */
	extensions?: IContributions;

	/** 是否使用浅色方案 */
	light: boolean;

	/** 是否只保留时间轴工具栏 */
	collapsed: boolean;

	/** 事件列表的显式定位次数，同一事件再次点击时也会递增 */
	locate: number;

	/** 切换时间轴展开状态 */
	toggle: () => void;

	/** 转交来自子页面的全局快捷键 */
	shortcut: (key: string) => void;
}

/**
 * 使用本机 DevTools 火焰图提供时间刻度、命中、缩放和区间框选
 * @param props 当前数据和工作台状态
 */
export function Timeline({ data, axis, extensions, light, collapsed, locate, toggle, shortcut }: ITimeline) {
	const selected = useApp(s => s.at.selected);
	const range = useApp(s => s.at.range);
	const [api, setApi] = useState<IFlameApi>();
	const [error, setError] = useState(false);
	const [marks, setMarks] = useState<string[]>([]);
	const [hide, setHide] = useState(() => pref<string[]>("hide", []));
	const [order, setOrder] = useState(() => pref<string[]>("order", []));
	const [menu, setMenu] = useState(false);
	const [cluster, setCluster] = useState<string[]>([]);
	const [limit, setLimit] = useState(80);
	const [hovered, setHovered] = useState<string>();
	const language = useLanguageVersion();
	const keys = useRef(shortcut);
	keys.current = shortcut;
	const sequence = axis.name === "sequence";
	const gestures = w("scrollVerticallyShiftWheelToPanCtrl");
	const all = useMemo(() => {
		const result = tracks(data, axis, extensions);
		const defaults = Object.keys(groups);

		// 有限高度内先保留轮次与异常轨道，显式排序始终优先
		const failed = new Set(result.filter(t => t.entries.some(e => e.outcome === "failed" || e.outcome === "denied")).map(t => t.key));

		/**
		 * 计算自定义顺序和缺省顺序下的轨道优先级
		 * @param key 轨道键
		 */
		const rank = (key: string) => order.includes(key) ? order.indexOf(key) :
			order.length + (key === "turn" ? 0 : failed.has(key) ? 1 : 2 + (defaults.indexOf(key) + 1 || 99));
		return result.sort((a, b) => rank(a.key) - rank(b.key));
	}, [data, axis, extensions, order, language]);
	const source = useMemo<IFlameData>(() => ({ sequence, full: axis.full, tracks: all.filter(t => !hide.includes(t.key)) }), [sequence, axis, all, hide]);
	const hasMessages = useMemo(() => source.tracks.some(t => t.entries.some(e => e.role)), [source]);

	// 数据变化时才重建投影，单次缩放不复制整份事件列表
	useLayoutEffect(() => {
		if(!api) return;
		setHovered(undefined);
		api.mount(source, {
			select: locateActivity,
			cluster: ids => {
				// 候选可能超过一页，先列出异常，组内保留命中顺序
				const errors: string[] = [], others: string[] = [];
				for (const id of ids) {
					const outcome = data.byId.get(id)?.outcome;
					if (outcome === "failed" || outcome === "denied") errors.push(id);
					else others.push(id);
				}
				setLimit(80);
				setCluster(errors.concat(others));
			},
			window: value => useViewport.setState(value, true),
			range: value => move({ range: value && sequence ? [Math.round(value[0]), Math.round(value[1])] : value, reveal: false }),
			key: key => keys.current(key),
			hover: setHovered,
		});
	}, [api, source, sequence, data]);

	useLayoutEffect(() => {
		if(!api) return;

		// 在时间轴共用卡片坐标时，列表选择、详情与书签仍保留各自的原始标识
		const target = axis.timingSources.get(selected) ?? selected;
		const markers = marks.map(id => axis.timingSources.get(id) ?? id);

		/**
		 * 直接同步视窗，连续滚轮操作无需每帧重新渲染整组工具栏和选项
		 * @param viewport 可见区间，省略时显示全局
		 */
		const sync = (viewport?: TInterval) => api.setState({ light, selected: target, window: viewport, range, marks: markers, locate });
		sync(useViewport.getState());
		return useViewport.subscribe(sync);
	}, [api, source, light, selected, range, marks, axis, locate]);

	// 切换会话会重置缩放并触发重绘，必须在 React 移除 iframe 前让 DevTools 通过原窗口取消动画帧
	useLayoutEffect(() => () => api?.dispose(), [api]);

	const point = axis.points.get(selected);
	const hover = hovered ? data.byId.get(hovered) : undefined;

	/**
	 * 显示分析区间端点，时间轴以首个活动为原点
	 * @param n 时钟坐标或从 1 开始的活动序号
	 */
	const fmt = (n: number) => sequence ? "#" + Math.round(n) : duration(n - axis.full[0]);
	const rangeLabel = range && fmt(range[0]) + " – " + fmt(range[1]);

	/**
	 * 以最近一次滚动后的实际视窗为中心缩放
	 * @param factor 目标跨度与当前跨度之比
	 */
	const zoom = (factor: number) => {
		const [a, b] = useViewport.getState() ?? axis.full;
		const span = (b - a) * factor;
		useViewport.setState(clamp((a + b - span) / 2, span, axis.full), true);
	};

	/** 围绕当前活动显示一段包含前后文的区间 */
	const focus = () => {
		if(!point) return;
		const span = Math.max((point[1] - point[0]) * 2, sequence ? 12 : 1000);
		useViewport.setState(clamp((point[0] + point[1] - span) / 2, span, axis.full), true);
	};

	/**
	 * 交换两个轨道的位置并保存完整顺序
	 * @param i 原轨道下标，从 0 开始
	 * @param to 相邻目标轨道下标，从 0 开始
	 */
	const reorder = (i: number, to: number) => {
		const next = all.map(t => t.key);
		[next[i], next[to]] = [next[to]!, next[i]!];
		setOrder(next);
		save("order", next);
	};

	return <section className={"timeline" + (collapsed ? " collapsed" : "")}>
		<Tabs items={axis.clocks} value={axis.name} label={w("clock")} onChange={clock => move({ clock, range: undefined, window: undefined })}
			leading={<button className="overview-title" aria-expanded={!collapsed} aria-label={collapsed ? w("expandTimeline") : w("collapseTimeline")} onClick={toggle}>
				{collapsed ? <CaretRight/> : <CaretDown/>}<span>{w("overview")}</span>
			</button>}
			renderItem={name => name === "sequence" ? w("sequence") : name === "unix" ? w("timeline") : <span className="truncate" title={name}>{name}</span>}
			content={<div className="flame-wrap">
				<iframe title={w("executionTracks")} key={getLocale()} src="./flame/index.html" onLoad={e => {
					const next = (e.currentTarget.contentWindow as TFlameWindow | null)?.flame;
					setApi(next); setError(!next);
				}}/>
				{(error || !source.tracks.length) && <div className="empty">{error ? w("timelineUnavailableYouCanStillBrowseActivities") : all.length ? w("showTracksInManageTracks") : w("noActivitiesOnThisClock")}</div>}
			</div>}>
			{rangeLabel && <div className="range-slot">
				<button className="range" aria-label={w("clearSelection")} title={w("clearSelection2") + rangeLabel} onClick={() => move({ range: undefined })}>
					<span className="mono truncate">{rangeLabel}</span><X/>
				</button>
			</div>}
			<Toolbar.Root className="row chart-tools" aria-label={w("timelineTools")}>
				<Toolbar.Button asChild><IconButton label={w("bookmarkActivity")} icon={Bookmark} active={marks.includes(selected)} disabled={!point}
					onClick={() => setMarks(marks.includes(selected) ? marks.filter(x => x !== selected) : [...marks, selected])}/></Toolbar.Button>
				<Popup label={w("manageTracks")} icon={SlidersHorizontal} open={menu} onOpenChange={setMenu}>
					{all.map((t, i) => <div className="row" key={t.key}>
						<label><Checkbox.Root className="checkbox" checked={!hide.includes(t.key)} onCheckedChange={visible => {
							const next = visible ? hide.filter(x => x !== t.key) : [...hide, t.key];
							setHide(next); save("hide", next);
						}}><Checkbox.Indicator><Check/></Checkbox.Indicator></Checkbox.Root>
						<span className="truncate">{t.title}</span><i/><small>{t.entries.length.toLocaleString(getLocale())}</small></label>
						<IconButton label={w("moveUp") + t.title} icon={ArrowUp} disabled={!i} onClick={() => reorder(i, i - 1)}/>
						<IconButton label={w("moveDown") + t.title} icon={ArrowDown} disabled={i === all.length - 1} onClick={() => reorder(i, i + 1)}/>
					</div>)}
					{marks.map(id => {
						const row = data.byId.get(id);
						return row && <button key={id} className="stretch" title={timelineLabel(data, row, true)} onClick={() => {select(id, true); setMenu(false);}}>
							{bookmarkIcon}<ActivityCaption row={row} chat={data.chat}/>
						</button>;
					})}
				</Popup>
				<Toolbar.Separator className="rule"/>
				<Toolbar.Button asChild><IconButton label={w("zoomOut")} icon={Minus} disabled={collapsed} onClick={() => zoom(1.5)}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("zoomIn")} icon={Plus} disabled={collapsed} onClick={() => zoom(.65)}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("focusActivity")} icon={Focus} disabled={!point || collapsed} onClick={focus}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("resetView")} icon={FitTimeline} disabled={collapsed} onClick={() => useViewport.setState(undefined, true)}/></Toolbar.Button>
			</Toolbar.Root>
		</Tabs>
		<div className="chart-hint truncate" title={gestures}>{hover && (hover.kind === "context" || hover.attributes?.sourceType) ? <ActivityCaption row={hover} chat={data.chat}/>
			: hover ? timelineLabel(data, hover, true) : selected && !point && !sequence
			? w("thisActivityHasNoTimestampOnThe")
			: <>{quantity("items", axis.points.size)}
				{hasMessages && <> · <span style={{ color: "var(--accent)" }}>{w("user2")}</span>　<span style={{ color: "var(--positive)" }}>{w("assistant2")}</span></>}
				{" · " + gestures}</>}</div>
		{cluster.length > 0 && <Dialog title={w("selectActivity") + quantity("items", cluster.length)} onClose={() => setCluster([])}>
			<div className="scroll">{cluster.slice(0, limit).map(id => {
				const row = data.byId.get(id);
				return row && <button key={id} className="stretch" title={timelineLabel(data, row, true)} onClick={() => {locateActivity(id); setCluster([]);}}>
					<small>#{row.sequence}</small>
					{(row.outcome === "failed" || row.outcome === "denied") && <Status value={row.outcome}/>}
					<ActivityCaption row={row} chat={data.chat}/>
				</button>;
			})}{cluster.length > limit && <button onClick={() => setLimit(limit + 80)}>{w("showMore")}</button>}</div>
		</Dialog>}
	</section>;
}
