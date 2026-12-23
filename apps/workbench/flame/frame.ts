import { getLocale, setLocale, tr } from "../../../packages/i18n/index.ts";
import { quantity, w } from "../messages.ts";
import type { IFlameApi, IFlameCallbacks, IFlameData, IFlameEntry, TFlameInterval, IFlameState } from "./contract.ts";

setLocale(window.parent.document.documentElement.lang || navigator.language);
document.documentElement.lang = getLocale();
document.title = w("executionTimeline");
document.querySelector("aside")!.setAttribute("aria-label", w("trackNames"));
document.querySelector("#scrollbar")!.setAttribute("aria-label", w("panHorizontally"));

const host = document.querySelector<HTMLElement>("#chart")!;
const labels = document.querySelector<HTMLElement>("aside section")!;
const overlays = document.querySelector<HTMLElement>("#overlays")!;
const rowHeight = 17;
document.documentElement.style.setProperty("--row-height", rowHeight + "px");

/** 同一轨道的所有可见层共用的着色依据和横向对齐行 */
interface ITrackRow {
	/** 轨道类别键，如 `command` */
	key: string;

	/** 从左侧标题延伸到图表右端的整行背景 */
	label: HTMLDivElement;
}

/** 固定版本中火焰图事件携带的活动下标，从 0 开始 */
interface IChartEvent {
	/** 活动下标，离开活动时为 -1 */
	data: number;
}

/** 在独立文档里初始化 DevTools 单例，避免其 DOM 扩展影响 React 工作台 */
async function initialize() {
	// 仅加载已通过构建校验的本机模块，不启动浏览器调试连接、开发者工具外壳或远程服务
	const base = "./upstream/";
	const { FlameChart } = await import(base + "ui/legacy/components/perf_ui/perf_ui.js");
	const common = await import(base + "core/common/common.js");
	const host = await import(base + "core/host/host.js");
	const locale = await import(base + "core/i18n/i18n.js");
	const ui = await import(base + "ui/legacy/legacy.js");
	const { TimelineSettings } = await import(base + "ui/settings/settings.js");
	const { ThemeSupport } = await import(base + "ui/legacy/theme_support/theme_support.js");

	/** 将 DevTools 的设置置于子页内存，界面偏好统一交由父页面保存 */
	const storage = () => new common.Settings.SettingsStorage({});
	const settings = common.Settings.Settings.instance({
		console: common.Console.Console.instance(), syncedStorage: storage(), globalStorage: storage(), localStorage: storage(),
	});

	// 两轴沿用现代导航的纵向滚动、Shift 平移和指针缩放，拖动及框选继续交给上游
	settings.resolve(TimelineSettings.flamechartSelectedNavigationSettingDescriptor).set("modern");
	// 上游只随应用提供中英文离线资源，其他语言使用英语图表控件
	const lang = getLocale().startsWith("zh") ? "zh" : "en-US";
	locale.DevToolsLocale.DevToolsLocale.instance({
		create: true, data: { navigatorLanguage: lang, settingLanguage: lang, lookupClosestDevToolsLocale: () => lang },
	});
	await locale.i18n.fetchAndRegisterLocaleData(lang);
	ThemeSupport.instance({ setting: settings.createSetting("ui-theme", "default") });
	ui.ZoomManager.ZoomManager.instance({ forceNew: true, win: window, frontendHost: host.InspectorFrontendHost.InspectorFrontendHostInstance });
	ui.UIUtils.initializeUIUtils(document);
	return { FlameChart, ThemeSupport, mac: host.Platform.isMac() };
}

/**
 * 将底部滑块与画布的可见区间双向同步，拖动和按键仅改变区间起点
 * @param full 当前时钟的完整区间
 * @param change 向图表和工作台同步平移后的起止位置
 * @param signal 轨道重建或切换会话时解绑监听
 * @returns 在绘制或恢复工作台视窗时调用的滑块更新函数
 */
function attachScrollbar(full: TFlameInterval, change: (start: number, end: number) => void, signal: AbortSignal) {
	const bar = document.querySelector<HTMLElement>("#scrollbar")!;
	const thumb = bar.querySelector("span")!;
	const total = full[1] - full[0];
	let current: TFlameInterval;
	let travel = 0;
	let lastX = 0;
	let unitsPerPixel = 0;

	/**
	 * 按两个端点限制水平位移，保持当前倍率
	 * @param amount 移动的时间或顺序轴单位，向右为正
	 */
	function pan(amount: number) {
		const offset = Math.max(full[0] - current[0], Math.min(amount, full[1] - current[1]));
		if (offset) change(current[0] + offset, current[1] + offset);
	}

	bar.addEventListener("pointerdown", event => {
		if (!travel || event.button !== 0 || !event.isPrimary) return;

		// 极高倍率下滑块有最小宽度，按实际可拖动距离换算，左右两端仍能到达
		const rect = thumb.getBoundingClientRect();
		const pixels = bar.getBoundingClientRect().width - rect.width;
		if (pixels <= 0) return;
		unitsPerPixel = travel / pixels;
		lastX = event.clientX;
		bar.setPointerCapture(event.pointerId);

		// 点空白处将视窗移到该处，直接按住滑块则保留抓取点
		if (event.target !== thumb) pan((lastX - rect.left - rect.width / 2) * unitsPerPixel);
	}, { signal });
	bar.addEventListener("pointermove", event => {
		if (!bar.hasPointerCapture(event.pointerId)) return;

		// 每次从上一个指针位置计算增量，抵达端点后反向拖动立即生效
		pan((event.clientX - lastX) * unitsPerPixel);
		lastX = event.clientX;
	}, { signal });
	bar.addEventListener("keydown", event => {
		const span = current[1] - current[0];
		switch (event.key) {
			case "ArrowLeft": pan(-span / 10); break;
			case "ArrowRight": pan(span / 10); break;
			case "PageUp": pan(-span); break;
			case "PageDown": pan(span); break;
			case "Home": pan(-total); break;
			case "End": pan(total); break;
			default: return;
		}
		event.preventDefault();
	}, { signal });

	/**
	 * 按可平移距离计算滑块位置，显示全局时淡显并退出键盘焦点顺序
	 * @param view 图表当前可见区间
	 */
	return (view: TFlameInterval) => {
		if (current === view) return;
		current = view;
		const span = view[1] - view[0];
		travel = total - span;
		const position = travel > 0 ? 100 * (view[0] - full[0]) / travel : 0;
		thumb.style.width = 100 * span / total + "%";
		thumb.style.setProperty("--position", position + "%");
		bar.setAttribute("aria-valuenow", String(+position.toFixed(4)));
		bar.setAttribute("aria-disabled", String(travel <= 0));
		bar.tabIndex = travel > 0 ? 0 : -1;
	};
}

/**
 * 判定需要在缩小后仍保留醒目标记的异常
 * @param entry 活动摘要
 */
function failed(entry: IFlameEntry) {
	return entry.outcome === "failed" || entry.outcome === "denied";
}

/**
 * 用相邻层分开重叠活动，保证同层按起点排序以供 DevTools 二分查找
 * @param data 同一时钟的全部可见轨道
 * @param folded 已折叠的多层轨道键
 * @param toggle 使用轨道标题展开或折叠该轨道
 */
function project(data: IFlameData, folded: Set<string>, toggle: (key: string) => void) {
	const entries: IFlameEntry[] = [];
	const entryLevels: number[] = [];
	const entryStartTimes: number[] = [];
	const entryTotalTimes: number[] = [];
	const lanes: number[][] = [];
	const rows: ITrackRow[] = [];
	const peaks: number[] = [];
	const overflow = new Map<number, IFlameEntry[]>();
	const byId = new Map<string, number>();
	const hidden = new Map<string, string>();
	labels.replaceChildren();
	for (const track of data.tracks) {
		const offset = lanes.length;
		const ends: number[] = [];
		let multiple = false;
		let peak = 1;
		for (const item of track.entries) {
			// DevTools 使用右开区间，将恰好位于末端的点向内移千分之一单位
			const start = Math.min(item.start, data.full[1] - .001);

			// 折叠后只保留第一层，将隐藏项映射回所属轨道供外部选择时展开
			let level = ends.findIndex(end => end <= start);
			if (level < 0) level = Math.min(ends.length, 7);
			if (level > 0) {
				multiple = true;
				if (folded.has(track.key)) {
					if (!hidden.has(item.id)) hidden.set(item.id, track.key);
					continue;
				}
			}

			// 第八层将重叠记录保留为候选集，避免为同一时间的上万条活动分配等量图层
			const lane = lanes[offset + level] ??= [];
			const last = lane.at(-1);
			const end = Math.max(start + .001, item.end);
			peak = Math.max(peak, item.value ?? 0);
			if (last !== undefined && ends[level]! > start) {
				const members = overflow.get(last) ?? [entries[last]!];
				members.push(item);
				overflow.set(last, members);
				ends[level] = Math.max(ends[level]!, end);
				entryTotalTimes[last] = ends[level]! - entryStartTimes[last]!;
				if (failed(item)) entries[last] = item;
				if (!byId.has(item.id)) byId.set(item.id, last);
				continue;
			}

			// 离散事件保留最小可绘制跨度，声明和悬停反馈仍使用原始时间
			ends[level] = end;
			if (!byId.has(item.id)) byId.set(item.id, entries.length);
			lane.push(entries.length);
			entryLevels.push(offset + level);
			entryStartTimes.push(start);
			entryTotalTimes.push(end - start);
			entries.push(item);
		}
		if (!ends.length) continue;

		// 上游共享标题行会覆盖紧贴时间零点的记录，折叠按钮放在独立的标签栏
		const label = document.createElement("div");
		label.style.height = ends.length * rowHeight + "px";
		if (track.entries.some(failed)) label.className = "error";
		if (multiple) {
			label.style.setProperty("--offset", offset * rowHeight + "px");
			const slot = labels.childElementCount;
			const button = document.createElement("button");
			button.textContent = track.title;
			button.setAttribute("aria-expanded", String(!folded.has(track.key)));
			button.title = tr("web.trackAction", "{action}{title}轨道", "{action} {title} track", {
				action: folded.has(track.key) ? w("expand") : w("collapse"), title: track.title
			});
			button.onclick = () => {
				toggle(track.key);
				labels.children[slot]?.querySelector("button")?.focus({ preventScroll: true });
			};
			label.append(button);
		} else {
			const title = document.createElement("span");
			title.textContent = title.title = track.title;
			label.append(title);
		}
		labels.append(label);

		// 每层只保存所属轨道的引用，指针移入空白区域时也能按层定位标题
		const row = { key: track.key, label };
		for (let index = 0; index < ends.length; index++) {
			rows.push(row);
			peaks.push(peak);
		}
	}
	return { entries, entryLevels, entryStartTimes, entryTotalTimes, lanes, rows, peaks, byId, overflow, hidden };
}

/**
 * 加载工作台轨道，渲染、滚轮、平移、命中与框选交给官方火焰图
 * @param runtime 隔离文档中已初始化的上游环境
 * @param data 当前轨道与完整区间
 * @param callbacks 工作台的选择与视窗操作
 */
function mount(runtime: Awaited<ReturnType<typeof initialize>>, data: IFlameData, callbacks: IFlameCallbacks) {
	const { FlameChart, ThemeSupport } = runtime;
	const folded = new Set<string>();
	let { entries, entryLevels, entryStartTimes, entryTotalTimes, lanes, rows, peaks, byId, overflow, hidden } = project(data, folded, toggle);
	let chartData = FlameChart.FlameChartTimelineData.create({ entryLevels, entryStartTimes, entryTotalTimes, groups: [] });
	const events = new AbortController();
	let state: IFlameState = { light: false, selected: "", marks: [] };
	let view = data.full;
	let dragging: TFlameInterval | undefined;
	let colorMode: boolean | undefined;
	let selected = -1;
	let syncing = false;
	let rulerHeight = 0;
	let scrollOffset = 0;
	let pointerY = -1;
	let hovered: HTMLDivElement | undefined;
	const markers = { width: 0, y: -1, user: -Infinity, assistant: -Infinity };

	/**
	 * 切换轨道折叠状态并保持工作台的视窗和当前选择
	 * @param key 多层轨道键
	 */
	function toggle(key: string) {
		if (!folded.delete(key)) folded.add(key);
		controller.setState(state, true);
	}

	/**
	 * 将相对毫秒格式化为标尺读数，顺序轴还原为原始活动序号
	 * @param amount 距完整区间起始位置的差
	 */
	function format(amount: number) {
		if (data.sequence) return Number.isInteger(amount) ? "#" + (amount + data.full[0]) : "";
		if (amount < 1000) return +amount.toFixed(2) + " ms";
		return +(amount / 1000).toFixed(3) + " s";
	}

	/**
	 * 将执行结果与轨道类别分开着色，未知轨道使用中性背景
	 * @param index 图表中的活动下标
	 */
	function color(index: number) {
		const entry = entries[index]!;
		if (failed(entry)) return state.light ? "#f6cdca" : "#753d3c";

		// 消息区间保留浅底供标题阅读，点消息仅绘制角色标记
		if (entry.role) {
			return entry.role === "user" ? (state.light ? "#d8e6f4" : "#344e68") : (state.light ? "#d1e9e4" : "#335851");
		}
		if (entry.start === entry.end) return state.light ? "#536e88" : "#829cb2";
		switch (rows[entryLevels[index]!]!.key) {
			case "turn": return state.light ? "#d8e6f4" : "#344e68";
			case "agent": case "model": return state.light ? "#e3def4" : "#534664";
			case "command": case "tool": return state.light ? "#d1e9e4" : "#335851";
			case "file": return state.light ? "#e7e2ca" : "#5b5238";
			default: return state.light ? "#dfe4e9" : "#414c57";
		}
	}

	/**
	 * 取与工作台消息图例对应的前景色
	 * @param role 当前发言者
	 */
	function roleColor(role: "user" | "assistant") {
		return role === "user" ? (state.light ? "#005fb8" : "#69ade5") : (state.light ? "#176b3a" : "#7bbc95");
	}

	/**
	 * 判断活动缩小到不足一个像素时是否仍要单独绘制
	 * @param index 当前火焰图投影中的活动下标，从 0 开始
	 */
	function forceDecoration(index: number) {
		// 上游会缓存此结果，消息在缩放后仍需绘制角色标记，超长的普通轨道交给上游按像素合并
		const entry = entries[index]!;
		return failed(entry) || entry.role !== undefined || lanes[entryLevels[index]!]!.length <= 2048 && (entry.value !== undefined || entry.start === entry.end);
	}

	/** 按文档内的纵坐标定位轨道，仅在跨轨道时更新底色，不触发图表重绘 */
	function highlightRow() {
		// 上方固定标尺和最后一层下方的空白都不属于任何轨道
		const level = Math.floor((pointerY - rulerHeight + scrollOffset) / rowHeight);
		const label = pointerY < rulerHeight ? undefined : rows[level]?.label;
		if (label === hovered) return;
		hovered?.classList.remove("hovered");
		label?.classList.add("hovered");
		hovered = label;
	}

	/** 同步轨道背景、标题与分析区间标记，覆盖层不接收指针事件 */
	function decorateView() {
		// 无原生分组时，首层偏移包含标尺和留白，后续各层等高且连续
		const first = chart.levelToOffset(0);
		if (first !== rulerHeight) {
			rulerHeight = first;
			document.documentElement.style.setProperty("--ruler-height", first + "px");
		}

		// 缩放与水平平移不改变纵坐标，沿用轨道背景和标题位置
		const scroll = chart.getScrollOffset();
		if (scroll !== scrollOffset) {
			scrollOffset = scroll;
			labels.style.setProperty("--scroll", scroll + "px");
		}
		highlightRow();

		// 框选过程中优先展示拖动范围，其他标记仍按当前视窗裁剪
		const [lo, hi] = view;
		const section = dragging ?? state.range;
		const content = document.createDocumentFragment();

		/**
		 * 按当前视窗裁剪标记，避免离屏时间映射到超大 CSS 坐标
		 * @param kind 标记用途
		 * @param start 活动起点或区间左边界
		 * @param end 区间右边界，单点标记省略
		 */
		function line(kind: string, start: number, end = start) {
			if (end < lo || start > hi) return;
			const mark = document.createElement("i");
			mark.className = kind;
			mark.style.left = (Math.max(lo, start) - lo) * 100 / (hi - lo) + "%";
			mark.style.width = (Math.min(hi, end) - Math.max(lo, start)) * 100 / (hi - lo) + "%";
			content.append(mark);
		}
		if (section) line("range", section[0], section[1]);
		if (selected >= 0) line("current", entryStartTimes[selected]!);
		for (const id of state.marks) {
			const index = byId.get(id);
			if (index !== undefined) line("mark", entryStartTimes[index]!);
		}
		overlays.replaceChildren(content);
	}

	// 仅扩展 DevTools 的数据、样式和活动修饰接口，保留上游布局及命中索引
	const provider = {
		minimumBoundary: () => data.full[0],
		totalTime: () => data.full[1] - data.full[0],
		maxStackDepth: () => Math.max(lanes.length, 1),
		timelineData: () => chartData,
		hasTrackConfigurationMode: () => false,
		// DevTools 在右边界外多推算一个刻度，该标签只有部分可见时略去
		formatValue: (value: number) => value + data.full[0] <= view[1] ? format(value) : "",
		entryTitle: (index: number) => overflow.has(index) ? quantity("activities", overflow.get(index)!.length) : entries[index]!.title,

		// 自绘点比上游的默认柱矮，透明底色避免上下露出细线，合并绘制的点仍需保留底色
		entryColor: (index: number) => {
			const entry = entries[index]!;
			return entry.start === entry.end && forceDecoration(index) ? "transparent" : color(index);
		},
		entryFont: () => null,
		textColor: () => state.light ? "#242424" : "#d5dae1",
		canJumpToEntry: () => false,
		forceDecoration,
		decorateEntry: (index: number, ctx: CanvasRenderingContext2D, _title: string, x: number, y: number, width: number, height: number) => {
			// 上游可能将左侧刚移出视窗的活动也送来绘制，此时横坐标已被裁到零
			if (x === 0 && entryStartTimes[index]! + entryTotalTimes[index]! <= chart.chartViewport.windowLeftTime()) return true;
			const entry = entries[index]!;
			if (entry.value !== undefined) {
				const bar = Math.max(1, Math.round((height - 1) * entry.value / peaks[entryLevels[index]!]!));
				ctx.fillStyle = state.light ? "#62958c" : "#72b2a2";
				ctx.fillRect(x, y + height - bar - 1, Math.max(2, width), bar);
				return true;
			}

			// 上游逐层从右向左绘制，同层同角色只绘制互不遮挡的标记，异常始终保留
			if (markers.y !== y) {
				markers.y = y;
				markers.user = markers.assistant = -Infinity;
			}
			if (failed(entry)) markers.user = markers.assistant = x;

			// 在同一层上下错开用户菱形和助手圆点，使相邻发言缩到同一像素时仍能辨认角色
			if (entry.role && !failed(entry)) {
				const point = entry.start === entry.end;
				if (!point && entry.start < chart.chartViewport.windowLeftTime()) return false;
				const center = Math.max(3, Math.min(x, markers.width - 3));
				if (Math.abs(markers[entry.role] - center) < 7) return point;
				markers[entry.role] = center;
				ctx.fillStyle = roleColor(entry.role);
				ctx.beginPath();
				if (entry.role === "user") {
					ctx.moveTo(center, y + 1);
					ctx.lineTo(center + 3, y + 5);
					ctx.lineTo(center, y + 9);
					ctx.lineTo(center - 3, y + 5);
				} else {
					ctx.arc(center, y + height - 5, 3, 0, Math.PI * 2);
				}
				ctx.fill();

				// 区间仍由 DevTools 绘制标题，点事件只显示角色标记
				return point;
			}

			// 点事件不伪造耗时，以窄刻线标出实际位置，最右侧事件向内对齐
			if (entry.end === entry.start) {
				const size = data.sequence ? 6 : 4;
				const left = Math.max(0, Math.min(x - size / 2, markers.width - size));

				// 非整数缩放时按滚动后的物理像素对齐上下边缘，避免重叠刻线反复叠加半透明像素
				const ratio = window.devicePixelRatio;
				const scroll = chart.getScrollOffset();
				const top = Math.round((y + 2 - scroll) * ratio);
				const bottom = Math.round((y + height - 3 - scroll) * ratio);
				ctx.fillStyle = failed(entry) ? (state.light ? "#b42318" : "#f08f8b") : color(index);
				ctx.fillRect(left, top / ratio + scroll, size, (bottom - top) / ratio);
				return true;
			}

			// 缩小到亚像素时单列异常不遮盖相邻的正常区间
			if (failed(entry)) {
				ctx.fillStyle = state.light ? "#b42318" : "#f08f8b";
				ctx.fillRect(x, y, width < 4 ? 1 : 3, height - 1);
			}
			return false;
		},
		preparePopoverElement: (index: number) => {
			const entry = entries[index]!;
			const popover = document.createElement("div");
			const result = entry.outcome === "denied" ? w("denied3") : failed(entry) ? w("failed") : entry.outcome === "success" ? w("success") : "";
			const duration = data.sequence || entry.end === entry.start ? "" : format(entry.end - entry.start);
			popover.textContent = [entry.title, format(entry.start - data.full[0]), duration, result, entry.value].filter(v => v !== undefined && v !== "").join(" · ");
			return popover;
		},
	};

	/**
	 * 将火焰图或滑块操作同步到同一个视窗，保留已选活动和框选范围
	 * @param start 可见区间起点
	 * @param end 可见区间终点
	 */
	function windowChanged(start: number, end: number) {
		if (syncing || end <= start || (view[0] === start && view[1] === end)) return;
		view = [start, end];
		chart.setWindowTimes(start, end);
		updateScrollbar(view);
		callbacks.window(view);
	}

	const updateScrollbar = attachScrollbar(data.full, windowChanged, events.signal);
	const chart = new FlameChart.FlameChart(provider, {
		windowChanged,
		updateRangeSelection: (start: number, end: number) => {
			dragging = data.sequence ? [Math.round(start), Math.round(end)] : [start, end];
			decorateView();
		},
		updateSelectedGroup: () => {},
	}, { selectedElementOutline: true });

	/**
	 * 收集指定层内与点击范围相交的原始活动，包含第八层的重叠候选
	 * @param lane 按起点排序的图表条目下标
	 * @param start 命中范围的起点，单位随当前时钟
	 * @param end 命中范围的终点，单位随当前时钟
	 * @param matches 已命中活动的标识集合
	 */
	function collect(lane: number[], start: number, end: number, matches: Set<string>) {
		// 同层区间互不重叠，先二分定位首个终点不早于命中范围的候选
		let left = 0, right = lane.length;
		while (left < right) {
			const mid = (left + right) >>> 1;
			const n = lane[mid]!;
			if (entryStartTimes[n]! + entryTotalTimes[n]! < start) left = mid + 1;
			else right = mid;
		}
		for (let i = left; i < lane.length; i++) {
			const n = lane[i]!;
			if (entryStartTimes[n]! > end) break;
			const list = overflow.get(n);
			if (list) {
				for (const entry of list) if (entry.start <= end && entry.end >= start) matches.add(entry.id);
			} else matches.add(entries[n]!.id);
		}
	}

	/**
	 * 聚合点击位置左右三像素命中的活动，键盘定位不经过此步骤
	 * @param index DevTools 返回的命中条目
	 * @param x 最后一次鼠标点击的横坐标
	 */
	function choose(index: number, x: number) {
		const unit = (view[1] - view[0]) / Math.max(1, chart.canvas.clientWidth);
		const start = view[0] + (x - 3) * unit, end = start + 6 * unit;
		const matches = new Set<string>();
		const level = entryLevels[index]!;
		collect(lanes[level]!, start, end, matches);

		// 同时出现的发言可能排入相邻层，扩展轨道中的主线发言也只合并本轨道可见层的命中项
		if (rows[level]!.key === "message" || entries[index]!.role) {
			for (let i = level - 1; rows[i] === rows[level]; i--) collect(lanes[i]!, start, end, matches);
			for (let i = level + 1; rows[i] === rows[level]; i++) collect(lanes[i]!, start, end, matches);
		}
		if (matches.size > 1) callbacks.cluster([...matches]);
		else callbacks.select(matches.values().next().value ?? entries[index]!.id);
	}

	// 数据选择和视窗独立，程序恢复历史位置时不回传组件自动定位产生的滚动
	chart.setBarHeight(rowHeight);
	chart.markAsRoot();
	// 上游画布聚焦时会添加上下边框，键盘导航只保留选中活动的轮廓，避免画布随焦点移动
	chart.canvas.style.border = "none";
	chart.show(host);
	chart.addEventListener("LatestDrawDimensions", () => {
		// 每帧只读取一次布局宽度，即使只有一层也要重新计算当前缩放级别下的标记间距
		const width = chart.canvas.clientWidth;
		if (markers.width !== width) {
			markers.width = width;
			document.documentElement.style.setProperty("--plot-width", width + "px");
		}
		markers.y = -1;
		decorateView();
	});

	// 预览由工作台按活动标识查询，隔离图表无需接收消息正文
	chart.addEventListener("EntryHovered", ({ data }: IChartEvent) => callbacks.hover(entries[data]?.id));
	chart.addEventListener("EntrySelected", ({ data }: IChartEvent) => { if (entries[data]) callbacks.select(entries[data]!.id); });
	let mouseX: number | undefined;
	chart.canvas.addEventListener("click", (e: MouseEvent) => { mouseX = e.offsetX; }, true);
	chart.addEventListener("EntryInvoked", ({ data }: IChartEvent) => {
		if (entries[data]) {
			if (mouseX === undefined) callbacks.select(entries[data]!.id);
			else choose(data, mouseX);
		}
		mouseX = undefined;
	});
	chart.canvas.addEventListener("contextmenu", (e: Event) => {
		e.preventDefault();
		e.stopImmediatePropagation();
	}, true);

	// 轨道名称与底部滑块在火焰图外，同一手势转交画布处理，避免重复滚动
	let forwarded: WheelEvent | undefined;
	window.addEventListener("wheel", event => {
		if (event === forwarded) return;
		const onCanvas = event.composedPath().includes(chart.canvas);

		// 侧栏收放后画布原点会变化，滚轮触发时按实际指针位置校正上游缓存的缩放中心
		if (event.ctrlKey) {
			event.preventDefault();
			const x = event.clientX - chart.canvas.getBoundingClientRect().left;
			chart.chartViewport.lastMouseOffsetX = Math.max(0, Math.min(markers.width, x));
		}
		if (onCanvas && !(runtime.mac && (event.ctrlKey || event.metaKey))) return;

		// macOS 上 DevTools 将 Cmd 识别为缩放键，统一映射为用户实际按下的 Ctrl
		event.preventDefault();
		event.stopPropagation();
		forwarded = new WheelEvent("wheel", {
			bubbles: true, composed: true, cancelable: true,
			deltaX: event.deltaX, deltaY: event.deltaY, shiftKey: event.shiftKey,
			ctrlKey: !runtime.mac && event.ctrlKey, metaKey: runtime.mac && event.ctrlKey,
		});
		chart.canvas.dispatchEvent(forwarded);
		forwarded = undefined;
	}, { signal: events.signal, capture: true, passive: false });

	// 标签和画布分别接收事件，统一使用子页坐标，垂直滚动后复用最后一次指针位置
	window.addEventListener("pointermove", event => {
		pointerY = event.clientY;
		highlightRow();
	}, { signal: events.signal, capture: true, passive: true });
	document.documentElement.addEventListener("pointerleave", () => {
		pointerY = -1;
		highlightRow();
	}, { signal: events.signal });

	// 框选时仅更新轻量覆盖层，松开指针后再计算工作台筛选结果
	window.addEventListener("pointerup", () => {
		if (!dragging) return;
		callbacks.range(dragging);
		dragging = undefined;
	}, { signal: events.signal });
	window.addEventListener("pointercancel", () => {
		pointerY = -1;
		dragging = undefined;
		decorateView();
	}, { signal: events.signal });
	window.addEventListener("keydown", event => {
		const key = event.key.toLowerCase();
		const command = event.key === "Escape" ? "Escape" : event.altKey && /^[1-4]$/.test(key) ? "Alt+" + key :
			(event.ctrlKey || event.metaKey) && /^[kfp]$/.test(key) ? "Ctrl+" + key : undefined;
		if (!command || !callbacks.key) return;
		event.preventDefault();
		event.stopPropagation();
		callbacks.key(command);
	}, { signal: events.signal, capture: true });
	const resize = new ResizeObserver(() => chart.doResize());
	resize.observe(host);

	const controller = {
		setState: (next: IFlameState, rebuild = false) => {
			// 重复点击同一事件也能再次定位，手动平移和缩放则不抢回视窗
			const locate = !!next.locate && next.locate !== state.locate;

			// 原生平移与缩放已更新图表，只保留回传的视窗供后续折叠时恢复
			if (!rebuild && !locate && next.window === view && next.selected === state.selected && next.light === colorMode &&
				next.marks === state.marks && next.range === state.range) {
				state = next;
				return;
			}

			// 列表定位到折叠层时展开对应轨道，切换主题或视窗时保留用户的折叠选择
			const key = hidden.get(next.selected);
			if (rebuild || (key && (locate || next.selected !== state.selected) && folded.delete(key))) {
				({ entries, entryLevels, entryStartTimes, entryTotalTimes, lanes, rows, peaks, byId, overflow, hidden } = project(data, folded, toggle));
				chartData = FlameChart.FlameChartTimelineData.create({ entryLevels, entryStartTimes, entryTotalTimes, groups: [] });
				colorMode = undefined;
			}
			state = { ...next };
			syncing = true;
			if (colorMode !== state.light) {
				colorMode = state.light;
				document.documentElement.classList.toggle("light", colorMode);
				ThemeSupport.clearThemeCache();
				chart.setDataProvider({ ...provider });
				chart.update();
			}
			view = state.window ?? data.full;
			chart.setWindowTimes(view[0], view[1]);
			updateScrollbar(view);
			selected = byId.get(state.selected) ?? -1;
			chart.setSelectedEntry(selected);

			// 顶部标尺会覆盖画布的前几行，预留其高度后让离屏轨道滚入可视区
			if (locate && selected >= 0) {
				const level = entryLevels[selected]!;
				const ruler = chart.levelToOffset(0);
				chart.chartViewport.setScrollOffset(chart.levelToOffset(level) - ruler, chart.levelHeight(level) + ruler);
			}
			if (!state.range && !dragging) chart.chartViewport.hideRangeSelection();
			decorateView();
			syncing = false;
		},
		dispose: () => {
			events.abort();
			resize.disconnect();

			// 子页单独重载后旧文档可能已失去窗口，此时 DevTools 无法再通过窗口取消重绘
			if (host.ownerDocument.defaultView) chart.detach();
			labels.replaceChildren();
			labels.style.removeProperty("--scroll");
			overlays.replaceChildren();
		},
	};
	return controller;
}

// 宿主页面可能先于异步模块完成加载，取消的挂载不得覆盖最新一次快照
const ready = initialize();
let revision = 0;
let active: ReturnType<typeof mount> | undefined;
let current: IFlameState = { light: false, selected: "", marks: [] };
const api: IFlameApi = {
	mount: (data, callbacks) => {
		api.dispose();
		const token = revision;
		void ready.then(runtime => {
			if (revision !== token) return;
			active = mount(runtime, data, callbacks);
			active.setState(current);
		}).catch(() => {
			if (revision === token) host.textContent = w("timelineUnavailableReloadTheWorkbench");
		});
	},
	setState: state => {
		current = state;
		active?.setState(state);
	},
	dispose: () => {
		revision++;
		active?.dispose();
		active = undefined;
	},
};
Object.assign(window, { flame: api });
