import { getLanguagePacks, direction } from "../../packages/i18n/index.ts";
import { getLocale, number, tr, useLanguageVersion } from "./i18n.ts";
import { quantity, tokenCount, w } from "./messages.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Checkbox, Toolbar } from "radix-ui";
import { ArrowDown, ArrowUp, Bookmark, bookmarkIcon, Check, CaretDown, CaretRight, Focus, Maximize, Minus, Plus, Restore, FitTimeline, SlidersHorizontal, X, groups } from "./icons.ts";
import type { IContributions } from "@agent-insights/sdk";
import { ActivityCaption } from "./chat.tsx";
import { roleLabels } from "./operation-members.ts";
import { axisFor, timelineLabel, tracks, type IAxis } from "./timeline-data.ts";
import { Dialog, duration, IconButton, Popup, pref, save, Status, Tabs } from "./display.tsx";
import { api as queryPage, indexRows, inspect, move, select, update, useApp, useViewport, type TInterval, type ILoaded } from "./model.ts";
import type { ITimelinePage } from "../../packages/engine/protocol.ts";
import type { ICompactionMark } from "../../packages/engine/token-protocol.ts";
import { CompactionPicker, projectUsage } from "./timeline-usage.tsx";
import { isTokenMetric, type IFlameApi, type IFlameData, type IFlameEntry, type IFlameTrack, type TFlameWindow, type TTokenMetric } from "./flame/contract.ts";

export { axisFor, type IAxis } from "./timeline-data.ts";

/**
 * 全局坐标与列表分页解耦，连续平移期间使用当前层绘图，停下后只补读可见范围
 * @param data 当前活动页，覆盖同一对象的时间轴摘要以保留已选行的精确坐标
 * @param clock 选定的时钟域，省略时由完整快照决定
 * @param collapsed 是否已折叠概览，折叠后不再补读新层
 */
export function useTimelinePage(data: ILoaded, clock: string | undefined, collapsed: boolean) {
	const history = useApp(s => s.at.history) ?? "current";
	const actor = useApp(s => s.at.actor);
	const selected = useApp(s => s.at.selected);
	const snapshot = data.snap.id;
	const paged = !!data.page;
	const target = paged && !data.byId.has(selected) ? selected : undefined;
	const scope = JSON.stringify([snapshot, clock, history, actor]);
	const [loaded, setLayer] = useState<[string, ITimelinePage]>();
	const layer = loaded?.[0] === scope ? loaded[1] : undefined;
	const [columns, resize] = useState(1024);
	const [choice, choose] = useState<[string, string | undefined, boolean]>();
	const stream = choice?.[0] === scope ? choice[1] : undefined;
	const compare = choice?.[0] === scope && choice[2];

	// 小会话沿用本地坐标，大会话的可见层仍可由当前活动页补足已选端点
	const activity = paged ? layer : undefined;
	const chart = useMemo(() => {
		const local = data.rows.filter(row => (history === "all" || (row.scope?.history ?? "current") === history) && (!actor || row.actor === actor));
		if (!activity && local.length === data.rows.length) return { data, axis: axisFor(data, clock) };
		const visible = new Map(activity?.items.map(row => [row.id, row]));
		for (const row of local) visible.set(row.id, row);
		const rows = [...visible.values()].sort((a, b) => a.sequence - b.sequence);
		const subset = indexRows(data.snap, rows, { ...data.info,
			measurements: activity?.measurements ?? data.info.measurements, relations: [...data.info.relations, ...activity?.relations ?? []] });
		return { data: subset, axis: axisFor(subset, clock, activity) };
	}, [data, clock, activity, actor, history]);
	const domain = paged ? clock : chart.axis.name;
	const query = useMemo(() => ({ snapshot, history, ...(actor && { actor }), ...(domain && { clock: domain }),
		...(stream && { contextStream: stream }) }), [snapshot, history, actor, domain, stream]);
	const hasTokens = useMemo(() => paged || data.info.measurements.some(item => item.unit === "token") ||
		data.rows.some(row => row.kind === "compaction" || row.attributes?.tokenTotal !== undefined), [paged, data]);

	// 切换全局参与者后不再沿用另一参与者的视窗，仍在范围内时保持原倍率
	const prior = useRef(scope);
	useLayoutEffect(() => {
		if (prior.current === scope || paged && !layer) return;
		prior.current = scope;
		const view = useViewport.getState();
		if (!view) return;
		const [left, right] = chart.axis.full;
		if (view[0] < left || view[1] > right) {
			const length = view[1] - view[0];
			useViewport.setState(view[0] >= right || view[1] <= left || length >= right - left ? undefined :
				clamp(view[0], length, chart.axis.full), true);
		}
	}, [chart, scope, layer, paged]);
	useEffect(() => {
		if (collapsed || !hasTokens) return;
		let pending: AbortController | undefined;
		let timer: number | undefined;
		let loadedView: TInterval | undefined;
		let complete = false;
		let ready = false;

		/**
		 * 主动切换时钟与缩放时立即撤销原请求，服务端仍在处理也不能改变当前层
		 * @param viewport 当前可见时钟范围，缺省时回到全局
		 * @param delay 是否合并滚轮连续动作
		 */
		function request(viewport?: TInterval, delay = false) {
			clearTimeout(timer);
			pending?.abort();
			// 快速返回已有视窗时保留当前图层和正在进行的拖动
			if (complete || ready && loadedView?.[0] === viewport?.[0] && loadedView?.[1] === viewport?.[1]) return;
			const { signal } = pending = new AbortController();
			timer = window.setTimeout(() => {
				const params: Record<string, string> = { ...query, limit: "1000", tokenView: "series", columns: String(columns) };
				if (!paged) params.tokensOnly = "1";
				if (target) params.entity = target;
				if (viewport) {
					params.start = String(viewport[0]);
					params.end = String(viewport[1]);
				}
				void queryPage<ITimelinePage>("timeline", params, signal).then(next => {
					if (signal.aborted) return;
					loadedView = viewport;
					ready = true;

					// 小会话的纯用量序列已精确到每个时刻时可直接裁切，不因每次平移重建画布
					const tokens = next.tokens;
					complete = !paged && !viewport && !tokens?.hasContext && !tokens?.hasCompaction &&
						!tokens?.buckets.some(bucket => bucket.start !== bucket.end);
					setLayer([scope, next]);
				}).catch(() => {
					if (!signal.aborted) update({ notice: () => w("timelineUnavailableReloadTheWorkbench") });
				});
			}, delay ? 120 : 0);
		}
		request(useViewport.getState());
		const unsubscribe = useViewport.subscribe(next => request(next, true));
		return () => { unsubscribe(); clearTimeout(timer); pending?.abort(); };
	}, [query, columns, paged, collapsed, scope, target, hasTokens]);

	// 对照偏好只在当前快照与范围生效，精确查询明确沿用已投影的时钟
	const usage = useMemo(() => ({
		params: { ...query, clock: chart.axis.name }, series: layer?.tokens, stream, compare, resize,
		choose: (id?: string, both = compare) => choose([scope, id, both])
	}), [query, chart.axis.name, layer, stream, compare, scope]);
	return { ...chart, usage };
}

/**
 * 从时间轴定位真实活动，阅读对话时就地展开目标所在段，其他视图沿用事件表定位
 * @param axis 当前图表的精确端点映射
 * @param id 单击轨道或从密集候选中选择的图形标识
 * @param compaction 是否打开可独立于代表行查询的压缩活动
 */
function locateActivity(axis: IAxis, id: string, compaction = false) {
	// 图表挂载后仍可切换页签，命中时读取当前视图，避免切换页签重建时间轴
	const target = axis.targets.get(id);
	if (!target && !compaction) return;
	const endpoint = target?.endpoint;
	const { at } = useApp.getState();
	const conversation = at.view === "conversation";
	select(target?.row.id ?? id, true, {
		view: conversation ? "conversation" : "events",
		...(compaction && { panel: "details" as const, record: 0 }),
		...(!conversation && at.eventMode === "execution" && endpoint?.role !== "execution" && { eventMode: "sequence" as const }),
		...(endpoint && { fact: endpoint.fact, record: endpoint.evidence[0] ?? 0 }),
	});
	if (compaction) inspect();
}

/**
 * 将书签或选择还原为当前时钟上的图形，不借用同一载体中其他事实的坐标
 * @param axis 当前时钟与端点索引
 * @param entity 原始记录标识
 * @param fact 指定的事实标识，无事实时定位原始行
 */
function targetKey(axis: IAxis, entity: string, fact?: string) {
	if (!fact || axis.name === "sequence") return entity;
	return axis.facts.get(fact) ?? (axis.targets.get(entity)?.endpoint ? "" : entity);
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

/** 同一点命中的真实活动，点击堆叠柱时附上各活动对区间合计的贡献 */
type TCandidate = Pick<IFlameEntry, "id" | "value" | "child" | "cached" | "created">;

const inputKey = "metric.tokens.input";
const outputKey = "metric.tokens.output";

/**
 * 输入和输出共用原输出柱图的位置，旧配置只排过输入时沿用输入的位置
 * @param order 用户保存的完整轨道顺序
 */
function trackOrder(order: string[]) {
	const hasOutput = order.includes(outputKey);
	return order.filter(key => !hasOutput || key !== inputKey).map(key => key === inputKey ? outputKey : key);
}

/**
 * 让两种用量切换时保持同一个排序键，实际绘制仍用各自的指标键
 * @param track 当前时钟下的轨道
 */
function orderKey(track: IFlameTrack) {
	return isTokenMetric(track.visual) || track.visual === "usage" ? outputKey : track.key;
}

/** 由工作台负责布局、选择和筛选的执行概览 */
interface ITimeline {
	/** 本次执行的完整数据 */
	data: ILoaded;

	/** 当前时钟 */
	axis: IAxis;

	/** 当前时钟下的用量和局部对照选择 */
	usage: ReturnType<typeof useTimelinePage>["usage"];

	/** 已注册的轨道和字段 */
	extensions?: IContributions;

	/** 是否使用浅色方案 */
	light: boolean;

	/** 是否只保留时间轴工具栏 */
	collapsed: boolean;

	/** 是否临时放大并为并行子代理分行 */
	expanded: boolean;

	/** 事件列表的显式定位次数，同一事件再次点击时也会递增 */
	locate: number;

	/** 收起时间轴或恢复常规高度 */
	toggle: () => void;

	/** 临时放大面板或还原之前的高度 */
	expand: (value: boolean) => void;

	/** 转交来自子页面的全局快捷键 */
	shortcut: (key: string) => void;
}

/**
 * 同步执行轨道的选择与分析区间，提供轨道管理和视窗操作
 * @param props 当前数据和工作台状态
 */
export function Timeline({ data, axis, usage, extensions, light, collapsed, expanded, locate, toggle, expand, shortcut }: ITimeline) {
	const selected = useApp(s => s.at.selected);
	const fact = useApp(s => s.at.fact);
	const target = targetKey(axis, selected, fact);
	const range = useApp(s => s.at.range);
	const [api, setApi] = useState<IFlameApi>();
	const [error, setError] = useState(false);
	const [marks, setMarks] = useState<Map<string, [string, string | undefined]>>(new Map());
	const bookmark = JSON.stringify([selected, fact]);
	const [hide, setHide] = useState(() => pref<string[]>("hide", []));
	const [showCumulative, setShowCumulative] = useState(() => pref("showCumulative", false));
	const [order, setOrder] = useState(() => trackOrder(pref<string[]>("order", [])));
	const [metric, setMetric] = useState<TTokenMetric>(() => hide.includes(inputKey) && !hide.includes(outputKey) ? "output" : "input");
	const [menu, setMenu] = useState(false);
	const [cluster, setCluster] = useState<TCandidate[]>([]);
	const [compactions, setCompactions] = useState<ICompactionMark[]>([]);
	const [limit, setLimit] = useState(80);
	const [hovered, setHovered] = useState<string>();
	const language = useLanguageVersion();

	// 代理轨道标题和工具栏共享最新的显示模式，切换时不重新挂载图表
	const actions = useRef({ shortcut, expand, expanded });
	actions.current = { shortcut, expand, expanded };
	const sequence = axis.name === "sequence";
	const gestures = w("scrollVerticallyShiftWheelToPanCtrl");

	// 依据当前时钟的全部读数判断可用性，零值、空白区间与缩放都不触发指标切换
	const curves = useMemo(() => projectUsage(usage.series, data.info.actors, usage.stream, usage.compare, !!usage.params.actor),
		[usage, data.info.actors, language]);
	const available = useMemo(() => {
		const result = tracks(data, axis, extensions);
		if (!curves) return result;

		// 累计线默认收起，保留同组的柱图、上下文和压缩标记
		const visible = showCumulative || !curves.base ? curves :
			curves.lanes.length || curves.hasMarks ? { ...curves, base: undefined, steps: [] } : undefined;
		const metrics = result.filter(t => isTokenMetric(t.visual));
		for (const track of metrics) track.usage = visible;
		if (!metrics.length) result.push({ key: outputKey, visual: "usage", title: curves.lanes.length ? w("tokenContext") :
			curves.hasMarks ? w("tokenCompaction") : w("tokenCumulative"), entries: [], usage: visible });
		return result.filter(t => (t.key !== "metric.context.tokens" || !curves.lanes.length) &&
			(t.key !== "compaction" || !usage.series?.hasCompaction && !curves.marks.length));
	}, [data, axis, extensions, language, curves, showCumulative]);
	const input = available.find(t => t.visual === "input");
	const output = available.find(t => t.visual === "output");
	const ordered = useMemo(() => {
		const result = available.filter(t => !input || t !== output);
		const primary = ["prompt", "tokens", "file", "command", "agent"];
		const defaults = Object.keys(groups);

		// 顺序轴沿用轮次与异常优先的顺序，切换指标不改变用量行的异常优先级
		const failed = new Set(available.filter(t => t.entries.some(e => e.outcome === "failed" || e.outcome === "denied")).map(orderKey));

		/**
		 * 优先采用用户显式排列的轨道顺序，新增轨道排在已保存的轨道之后
		 * @param track 当前时钟下的轨道
		 */
		const rank = (track: IFlameTrack) => {
			const key = orderKey(track);
			const visual = isTokenMetric(track.visual) || track.usage ? "tokens" : track.visual;
			const saved = order.indexOf(key);
			if (saved >= 0) return saved;
			if (visual && !sequence) return order.length + primary.indexOf(visual);
			return order.length + primary.length + (key === "turn" ? 0 : failed.has(key) ? 1 : 2 + (defaults.indexOf(key) + 1 || 99));
		};
		return result.sort((a, b) => rank(a) - rank(b));
	}, [available, input, output, order, sequence]);

	// 排序后原位替换，顺序轴上即使有其他同优先级的轨道也不会移动
	const all = useMemo(() => metric === "output" && input && output ?
		ordered.map(track => track === input ? output : track) : ordered, [ordered, metric, input, output]);
	// 同一语言版本共享一份时间轴词典，切换轨道和缩放时避免复制全部资源
	const frameLanguage = useMemo<NonNullable<IFlameData["language"]>>(() => ({
		locale: getLocale(), dir: direction(), revision: language,
		packs: getLanguagePacks().flatMap(pack => {
			const messages = Object.fromEntries(Object.entries(pack.messages).filter(([key]) => key.startsWith("web.")));
			return Object.keys(messages).length ? [{ ...pack, messages }] : [];
		})
	}), [language]);
	const source = useMemo<IFlameData>(() => ({
		language: frameLanguage,
		sequence, full: axis.full, tracks: all.filter(t => !hide.includes(t.key) && (t.visual !== "usage" || t.usage)),
		tokenTitles: input && output ? { input: input.title, output: output.title } : undefined
	}), [frameLanguage, sequence, axis, all, hide, input, output]);
	const tokens = source.tracks.find(t => isTokenMetric(t.visual));
	const visibleUsage = source.tracks.find(t => t.usage)?.usage;
	const main = visibleUsage?.streams.find(s => !s.child);
	const child = visibleUsage?.streams.find(s => s.child);
	const active = visibleUsage?.lanes.at(-1);
	const hasMessages = useMemo(() => source.tracks.some(t => t.entries.some(e => e.role)), [source]);

	// 列表和书签定位同样切换窗口，手动返回主助手后不因重新分桶重复跟随旧选择
	const followed = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (selected === followed.current) return;
		const entry = curves?.marks.find(mark => mark.id === selected)?.compaction;
		if (!entry) {
			followed.current = undefined;
			return;
		}
		followed.current = selected;
		if (entry.child || !usage.compare) usage.choose(entry.stream);
	}, [curves, selected, usage]);
	useEffect(() => { setCompactions([]); }, [usage.params.actor, usage.params.history, axis.name]);

	/**
	 * 引擎聚合的标记需要重新查询全部候选，单条记录直接进入详情
	 * @param items 本次命中的压缩标记
	 */
	const openCompactions = useCallback((items: ICompactionMark[]) => {
		const mark = items[0];
		if (!mark) return;
		if (items.length > 1 || (mark.count ?? 1) > 1) return setCompactions(items);
		setCompactions([]);
		followed.current = mark.entity;
		if (mark.child || !usage.compare) usage.choose(mark.stream);
		locateActivity(axis, mark.entity, true);
	}, [axis, usage]);

	// 数据变化时才重建投影，单次缩放不复制整份事件列表
	useLayoutEffect(() => {
		if(!api) return;
		setHovered(undefined);
		api.mount(source, {
			select: id => locateActivity(axis, id),
			context: id => usage.choose(id),
			columns: usage.resize,
			compactions: openCompactions,
			probe: async (at, signal) => {
				const result = await queryPage<ITimelinePage>("timeline", { ...usage.params, tokenView: "probe", at: String(at) }, signal);
				return result.tokens;
			},
			expand: () => actions.current.expand(!actions.current.expanded),
			metric: next => {
				// 仅显式切换可重新启用旧版曾单独隐藏的指标
				const target = next === "input" ? input : output;
				if (target && hide.includes(target.key)) toggleTrack(target, true);
				setMetric(next);
			},
			cluster: (ids, visual) => {
				// 只取命中柱所在指标的增量，同一次调用还可能上报其他计量
				const choices = new Map<string, TCandidate>(ids.map(id => [id, { id }]));
				if (tokens && visual === tokens.visual) {
					for (const entry of tokens.entries) if (choices.has(entry.id)) choices.set(entry.id, entry);
				}

				// 候选可能超过一页，先列出异常，组内保留命中顺序
				const errors: TCandidate[] = [], others: TCandidate[] = [];
				for (const choice of choices.values()) {
					const point = axis.targets.get(choice.id);
					const outcome = point?.endpoint?.outcome ?? point?.row.outcome;
					if (outcome === "failed" || outcome === "denied") errors.push(choice);
					else others.push(choice);
				}
				setLimit(80);
				setCluster(errors.concat(others));
			},
			window: value => useViewport.setState(value, true),
			range: value => move({ range: value && sequence ? [Math.round(value[0]), Math.round(value[1])] : value, clock: axis.name, reveal: false }),
			key: key => actions.current.shortcut(key),
			hover: setHovered,
		});
	}, [api, source, sequence, axis, data, tokens, hide, input, output, usage, openCompactions]);

	useLayoutEffect(() => {
		if(!api) return;

		// 切换时钟后根据原始事实定位，内部图形键不会跨层复用
		const markers = [...marks.values()].map(([id, fact]) => targetKey(axis, id, fact)).filter(Boolean);

		/**
		 * 直接同步视窗，连续滚轮操作无需每帧重新渲染整组工具栏和选项
		 * @param viewport 可见区间，省略时显示全局
		 */
		const sync = (viewport?: TInterval) => api.setState({ light, expanded, selected: target, window: viewport, range, marks: markers, locate });
		sync(useViewport.getState());
		return useViewport.subscribe(sync);
	}, [api, source, light, expanded, target, range, marks, axis, locate, usage]);

	// 在 React 移除 iframe 前通过原窗口取消动画帧并释放监听
	useLayoutEffect(() => () => api?.dispose(), [api]);

	const point = axis.targets.get(target)?.point;
	const hover = hovered ? axis.targets.get(hovered)?.row : undefined;

	/**
	 * 显示分析区间端点，时间轴以首个活动为原点
	 * @param n 时钟坐标或从 1 开始的活动序号
	 */
	const fmt = (n: number) => sequence ? "#" + number(Math.round(n)) : duration(n - axis.full[0]);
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
		const next = all.map(orderKey);
		[next[i], next[to]] = [next[to]!, next[i]!];
		setOrder(next);
		save("order", next);
	};

	/**
	 * 保存整行的显示偏好，避免换到只有另一种用量的会话时重新露出已隐藏的轨道
	 * @param track 轨道管理中操作的行
	 * @param visible 是否显示这一行
	 */
	function toggleTrack(track: IFlameTrack, visible: boolean) {
		const keys = isTokenMetric(track.visual) || track.visual === "usage" ? [inputKey, outputKey] : [track.key];
		const next = hide.filter(key => !keys.includes(key));
		if (!visible) next.push(...keys);
		setHide(next);
		save("hide", next);
	}

	// 只有累计读数时用同一个开关管理整行，避免重复选项或空白轨道
	const tokenTrack = all.find(t => isTokenMetric(t.visual) || t.visual === "usage");
	const onlyCumulative = tokenTrack?.visual === "usage" && !curves?.lanes.length && !curves?.hasMarks;
	const cumulativeToggle = tokenTrack && curves?.base && <label>
		<Checkbox.Root className="checkbox" checked={showCumulative && !hide.includes(tokenTrack.key)} onCheckedChange={value => {
			if (value && hide.includes(tokenTrack.key)) toggleTrack(tokenTrack, true);
			setShowCumulative(value === true);
			save("showCumulative", value === true);
		}}><Checkbox.Indicator><Check/></Checkbox.Indicator></Checkbox.Root>
		<span className="truncate">{w("tokenCumulative")}</span>
	</label>;

	return <section className={"timeline" + (collapsed ? " collapsed" : "")}>
		<Tabs items={axis.clocks} value={axis.name} label={w("clock")} onChange={clock => move({ clock, range: undefined, window: undefined })}
			leading={<button className="overview-title" aria-expanded={!collapsed} aria-label={collapsed ? w("expandTimeline") : w("collapseTimeline")} onClick={toggle}>
				{collapsed ? <CaretRight/> : <CaretDown/>}<span>{w("overview")}</span>
			</button>}
			renderItem={name => name === "sequence" ? w("sequence") : name === "unix" ? w("timeline") : <span className="truncate" title={name}>{name}</span>}
			content={<div className="flame-wrap">
				<iframe title={w("executionTracks")} src="./flame/index.html" onLoad={e => {
					const next = (e.currentTarget.contentWindow as TFlameWindow | null)?.flame;
					setApi(next); setError(!next);
				}}/>
				{(error || !source.tracks.length) && <div className="empty">{error ? w("timelineUnavailableYouCanStillBrowseActivities") : all.length ? w("showTracksInManageTracks") : w("noActivitiesOnThisClock")}</div>}
			</div>}>
			{rangeLabel && <div className="range-slot">
				<button className="range" aria-label={w("clearSelection")} title={tr("web.clearSelectedRange", "清除分析区间 · {range}", "Clear selection · {range}", { range: rangeLabel })} onClick={() => move({ range: undefined })}>
					<span className="mono truncate">{rangeLabel}</span><X/>
				</button>
			</div>}
			<Toolbar.Root className="row chart-tools" aria-label={w("timelineTools")}>
				<Toolbar.Button asChild><IconButton label={w("bookmarkActivity")} icon={Bookmark} active={marks.has(bookmark)} disabled={!point}
					onClick={() => {
						const next = new Map(marks);
						if (next.has(bookmark)) next.delete(bookmark);
						else next.set(bookmark, [selected, fact]);
						setMarks(next);
					}}/></Toolbar.Button>
				<Popup label={w("manageTracks")} icon={SlidersHorizontal} open={menu} onOpenChange={setMenu}>
					{all.map((t, i) => <div key={t.key}>
						<div className="row">
							{t === tokenTrack && onlyCumulative ? cumulativeToggle : <label>
								<Checkbox.Root className="checkbox" checked={!hide.includes(t.key)} onCheckedChange={visible => toggleTrack(t, visible === true)}>
									<Checkbox.Indicator><Check/></Checkbox.Indicator></Checkbox.Root>
								<span className="truncate">{t.title}</span><i/><small>{t.entries.length.toLocaleString(getLocale())}</small>
							</label>}
							<IconButton label={tr("web.moveTrackUp", "上移{name}", "Move up {name}", { name: t.title })} icon={ArrowUp} disabled={!i} onClick={() => reorder(i, i - 1)}/>
							<IconButton label={tr("web.moveTrackDown", "下移{name}", "Move down {name}", { name: t.title })} icon={ArrowDown} disabled={i === all.length - 1} onClick={() => reorder(i, i + 1)}/>
						</div>
						{t === tokenTrack && !onlyCumulative && cumulativeToggle && <div className="track-option">{cumulativeToggle}</div>}
					</div>)}
					{[...marks].map(([key, [id, fact]]) => {
						const row = data.byId.get(id);
						const endpoint = row?.endpoints?.find(item => item.fact === fact);
						return row && <button key={key} className="stretch" title={timelineLabel(data, row, true)}
							onClick={() => {select(id, true, { fact, record: endpoint?.evidence[0] ?? 0 }); setMenu(false);}}>
							{bookmarkIcon}<ActivityCaption row={row} chat={data.chat}/>
						</button>;
					})}
				</Popup>
				<Toolbar.Separator className="rule"/>
				<Toolbar.Button asChild><IconButton label={w("zoomOut")} icon={Minus} disabled={collapsed} onClick={() => zoom(1.5)}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("zoomIn")} icon={Plus} disabled={collapsed} onClick={() => zoom(.65)}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("focusActivity")} icon={Focus} disabled={!point || collapsed} onClick={focus}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={w("resetView")} icon={FitTimeline} disabled={collapsed} onClick={() => useViewport.setState(undefined, true)}/></Toolbar.Button>
				<Toolbar.Button asChild><IconButton label={expanded ? w("restoreTimeline") : w("enlargeTimeline")} icon={expanded ? Restore : Maximize}
					active={expanded} disabled={collapsed} onClick={() => expand(!expanded)}/></Toolbar.Button>
			</Toolbar.Root>
		</Tabs>
		<div className="usage-footer"><div className="chart-hint truncate" title={gestures}>{hover && (hover.kind === "context" || hover.attributes?.sourceType) ? <ActivityCaption row={hover} chat={data.chat}/>
			: hover ? timelineLabel(data, hover, true) : selected && !point && !sequence
			? w("thisActivityHasNoTimestampOnThe")
			: <>{quantity("items", axis.points.size)}
				{tokens ? <> · {tokens.title} <span className="output-key">{w("mainAssistant")}</span> <span className="output-key child">{w("subagent")}</span></>
					: hasMessages && <> · <span style={{ color: "var(--accent)" }}>{w("user2")}</span>　<span style={{ color: "var(--positive)" }}>{w("assistant2")}</span></>}
				{" · " + gestures}</>}</div>
			{main && child && active && <>
				{active.child && !usage.compare && <button onClick={() => usage.choose(undefined, false)}>{w("tokenMain")}</button>}
				<button aria-pressed={usage.compare} onClick={() => usage.choose(usage.compare ? undefined :
					active.child ? active.stream : child.stream, !usage.compare)}>
					{w(usage.compare ? "tokenCompareClose" : "tokenCompare")}
				</button>
			</>}
		</div>
		{compactions.length > 0 && <CompactionPicker marks={compactions} params={usage.params} streams={curves?.streams ?? []}
			start={axis.full[0]} onPick={mark => openCompactions([mark])} onClose={() => setCompactions([])}/>}
		{cluster.length > 0 && <Dialog title={tr("web.activityPicker", "选择活动 · {items}", "Select activity · {items}", { items: quantity("items", cluster.length) })} onClose={() => setCluster([])}>
			<div className="scroll">{cluster.slice(0, limit).map(({ id, value, child, cached, created }) => {
				const target = axis.targets.get(id);
				const row = target?.row;
				return row && <button key={id} className="stretch" title={timelineLabel(data, row, true)} onClick={() => {locateActivity(axis, id); setCluster([]);}}>
					<small>#{row.sequence}</small>
					{target.endpoint && <small>{w(roleLabels[target.endpoint.role])}</small>}
					{value !== undefined && <small className={"output-key" + (child ? " child" : "")}>
						{child ? w("subagent") : w("mainAssistant")} {quantity("tokens", value)}
					</small>}
					{cached !== undefined && <small>{w("cacheReadTokens")} {tokenCount.format(cached)}</small>}
					{created !== undefined && <small>{w("cacheCreatedTokens")} {tokenCount.format(created)}</small>}
					{(row.outcome === "failed" || row.outcome === "denied") && <Status value={row.outcome}/>}
					<ActivityCaption row={row} chat={data.chat}/>
				</button>;
			})}{cluster.length > limit && <button onClick={() => setLimit(limit + 80)}>{w("showMore")}</button>}</div>
		</Dialog>}
	</section>;
}
