import { setLocale, setLanguagePacks, tr } from "../../../packages/i18n/index.ts";
import { tokenCount, w } from "../messages.ts";
import { isTokenMetric, type IFlameApi, type IFlameCallbacks, type IFlameData, type IFlameEntry, type TFlameInterval, type IFlameState } from "./contract.ts";
import { formatTime, painter, type IStrip } from "./draw.ts";
import { candidates, hitTest, type IRegion } from "./hit-test.ts";
import { layout } from "./layout.ts";
import { sizeUsage, usagePanel } from "./usage-panel.ts";

const host = document.querySelector<HTMLElement>("#chart")!;
const labels = document.querySelector<HTMLElement>("aside section")!;
const overlays = document.querySelector<HTMLElement>("#overlays")!;
const canvas = host.querySelector("canvas")!;
const tooltip = document.querySelector<HTMLElement>("#tooltip")!;
const vertical = document.querySelector<HTMLElement>("#vertical")!;
let languageRevision = -1;

/**
 * 在重绘前同步主文档的词典、数值格式、书写方向和无障碍名称
 * @param language 同源工作台传入的资源版本
 */
function applyLanguage(language: NonNullable<IFlameData["language"]>) {
	setLanguagePacks(language.packs);
	setLocale(language.locale);
	document.documentElement.lang = language.locale;
	document.documentElement.dir = language.dir;
	document.title = w("executionTimeline");
	document.querySelector("aside")!.setAttribute("aria-label", w("trackNames"));
	document.querySelector("#scrollbar")!.setAttribute("aria-label", w("panHorizontally"));
	canvas.setAttribute("aria-label", w("executionTimeline"));
	canvas.setAttribute("aria-description", w("scrollVerticallyShiftWheelToPanCtrl"));
	languageRevision = language.revision;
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

/** 原位切换用量指标时需要保留的图表局部状态 */
interface IMetricView {
	/** 已收起的多层轨道键 */
	folded: Set<string>;

	/** 轨道纵向滚动量，单位为像素 */
	scroll: number;

	/** 更新后需要恢复键盘焦点的用量控件 */
	focus?: string;

	/** 切换前的布局与定位状态，避免重复执行上一次定位 */
	state: IFlameState;

	/** 画布捕获中的指针起始横坐标，单位为 CSS 像素 */
	press?: number;

	/** 最近一次平移时的指针横坐标 */
	lastX: number;

	/** 是否正在按住 Shift 选择范围 */
	selecting: boolean;

	/** 是否已越过轻点容差 */
	moved: boolean;

	/** 尚未松开指针的框选范围 */
	dragging?: TFlameInterval;

	/** 最近一次悬停的纵坐标，移出面板后为负值 */
	pointerY: number;
}

/**
 * 在独立页面绘制一个时钟的执行记录，宿主保存视窗和筛选，图表保存像素布局
 * @param data 已完成时钟和轨道筛选的活动摘要
 * @param callbacks 工作台事件入口
 * @param previous 仅在切换输入和输出时保留的局部状态
 */
function mount(data: IFlameData, callbacks: IFlameCallbacks, previous?: IMetricView) {
	const { full, sequence } = data;
	const { rows, order, locations } = layout(data);
	const paint = painter(canvas, full, sequence);
	const events = new AbortController();
	const { signal } = events;
	const folded = previous?.folded ?? new Set<string>();
	const strips: IStrip[] = [];
	let state: IFlameState = { light: false, expanded: previous?.state.expanded ?? false, locate: previous?.state.locate, selected: "", marks: [] };
	let initial = !previous;
	let view = full;
	let frame = 0, ruler = 0, scroll = previous?.scroll ?? 0, extent = 0;
	let switching = false;
	let dragging = previous?.dragging;
	let regions: IRegion[] = [];
	let hover: IRegion | undefined;
	let pointerY = previous?.pointerY ?? -1;
	let hovered: Element | undefined;
	let controls: ReturnType<typeof usagePanel> | undefined;
	let usage: IStrip | undefined;

	document.querySelector("aside header")!.textContent = sequence ? w("sequence") : tr("web.relativeTime", "相对时间", "Relative time");

	/** 按轨道整行高亮，从标签移动到画布时保持连续 */
	function highlightRow() {
		const y = pointerY - ruler + scroll;
		const i = pointerY < ruler || pointerY >= canvas.clientHeight ? -1 : strips.findIndex(s => y >= s.top && y < s.top + s.height * s.count);
		const next = labels.children[i];
		if (next === hovered) return;
		hovered?.classList.remove("hovered");
		next?.classList.add("hovered");
		hovered = next;
	}

	/** 按视窗裁剪选中线、书签和框选区域，避免离屏坐标溢出 */
	function decorateView() {
		const section = dragging ?? state.range;
		const [lo, hi] = view;
		const content = document.createDocumentFragment();

		/**
		 * 按真实坐标叠加标记，点事件只画一条线
		 * @param kind 标记类别
		 * @param start 起点
		 * @param end 终点，点事件省略
		 */
		function line(kind: string, start: number, end = start) {
			if (end < lo || start > hi) return;
			const mark = document.createElement("i");
			mark.className = kind;
			if (start === hi) mark.classList.add("terminal");
			mark.style.left = (Math.max(lo, start) - lo) * 100 / (hi - lo) + "%";
			mark.style.width = (Math.min(hi, end) - Math.max(lo, start)) * 100 / (hi - lo) + "%";

			// 选中线贯穿所有轨道，只有书签需要避开压缩端点和标签
			if (kind === "mark") controls?.maskGuide(mark, start);
			content.append(mark);
		}
		if (section) line("range", section[0], section[1]);
		for (const id of state.marks) {
			const item = locations.get(id);
			if (item) line("mark", eventPosition(item.entry));
		}
		const current = locations.get(state.selected);
		if (current) line("current", eventPosition(current.entry));
		overlays.replaceChildren(content);
	}

	/** 清除上一帧的悬停预览，防止滚动后继续显示旧位置的活动 */
	function clearHover() {
		controls?.clear();
		controls?.refresh();
		if (!hover) return;
		hover = undefined;
		callbacks.hover();
		tooltip.hidden = true;
		canvas.style.cursor = "";
	}

	/**
	 * 压缩区间统一定位至完成时刻，选中线、标尺和读数不能各自使用不同端点
	 * @param entry 当前活动或书签
	 */
	function eventPosition(entry: IFlameEntry) {
		return entry.compaction?.end ?? entry.start;
	}

	/** 同时更新画面和命中区域，防止急速缩放后误选前一帧的活动 */
	function draw() {
		frame = 0;
		const item = locations.get(state.selected);
		regions = paint({ strips, view, ruler, scroll, light: state.light, selected: state.selected, root: item?.root.id,
			cursor: item && eventPosition(item.entry) });
		controls?.refresh();
	}

	/** 将同一帧的数次平移、定位与尺寸变化合并到一次绘制 */
	function schedule() {
		if (!frame) frame = requestAnimationFrame(draw);
	}

	/**
	 * 滚动标签和画布，内容高度不足时钳制到首行
	 * @param offset 相对标尺下边缘的滚动量，单位为 CSS 像素
	 */
	function scrollToRow(offset: number) {
		scroll = Math.round(Math.max(0, Math.min(offset, extent + ruler - canvas.clientHeight)));
		if (vertical.scrollTop !== scroll) vertical.scrollTop = scroll;
		labels.style.setProperty("--scroll", scroll + "px");
		if (usage?.row.track.usage?.hasMarks) decorateView();
		highlightRow();
		clearHover();
		schedule();
	}

	/** 更新行高与可见层数，复用轨道数据和点击索引 */
	function resizeRows() {
		const large = state.expanded;
		const height = canvas.clientHeight;
		const minimum = usage?.parts?.reduce((sum, part) => sum + (part.kind === "compactions" ? 20 : part.lane ? 26 : 22), 0) ?? 0;
		const tight = !large && height < 169 + minimum;
		ruler = large ? 31 : tight ? 20 : 24;
		document.documentElement.style.setProperty("--ruler-height", ruler + "px");
		const heights = large ? { prompt: 38, tokens: 82, file: 36, command: 36, agent: 40 } :
			tight ? { prompt: 19, tokens: 32, file: 17, command: 17, agent: 20 } :
				{ prompt: 25, tokens: 46, file: 23, command: 23, agent: 28 };
		// 五条主轨正好占满首屏时把不足一行的余量留给读数，避免底部露出半行标题
		const extra = height - (tight ? 125 : 169);
		if (!usage && !large && extra > 0 && extra < 17 && strips.length >= 5 && strips.slice(0, 5).every(s => s.row.track.visual)) heights.tokens += extra;
		extent = 0;
		for (const [index, strip] of strips.entries()) {
			const { track, lanes } = strip.row;
			const label = labels.children[index] as HTMLElement;
			const hidden = track.visual === "agent" ? !large : folded.has(track.key);
			strip.count = hidden ? 1 : lanes.length;
			strip.top = extent;
			const visual = isTokenMetric(track.visual) ? "tokens" : track.visual;
			strip.height = visual === "usage" ? 0 : visual ? heights[visual] : large ? 24 : 17;
			if (strip.parts) {
				// 标题容器保留原有柱图高度，额外的子行共用排序、滚动及隐藏偏好
				strip.bars = strip.height;
				strip.height = sizeUsage(strip, extra + heights.tokens - strip.bars, large);
				if (strip.bars) label.style.marginBottom = strip.height - strip.bars + "px";
			}
			label.style.setProperty("--offset", extent + "px");
			label.style.setProperty("--row-height", (strip.bars || strip.height) + "px");
			label.style.height = (strip.bars || strip.count * strip.height) + "px";
			extent += strip.count * strip.height;
			const button = label.querySelector<HTMLButtonElement>(":scope > button");
			if (button) {
				button.setAttribute("aria-expanded", String(!hidden));
				button.title = tr("web.trackAction", "{action}{title}轨道", "{action} {title} track", {
					action: hidden ? w("expand") : w("collapse"), title: track.title
				});
			}
		}
		vertical.hidden = extent <= canvas.clientHeight - ruler;
		vertical.firstElementChild!.setAttribute("style", "height:" + extent + "px");
		scrollToRow(scroll);
		if (canvas.clientWidth && callbacks.columns) callbacks.columns(Math.ceil(canvas.clientWidth / 64) * 64);
	}

	// 标题栏保持真实 DOM，折叠多层轨道后键盘焦点留在原按钮
	for (const row of rows) {
		const { track } = row;
		const strip: IStrip = { row, top: 0, height: 0, count: 0 };
		const label = document.createElement("div");
		label.dataset.track = track.key;
		if (track.visual) label.dataset.visual = track.visual;
		if (row.error) label.className = "error";
		if (isTokenMetric(track.visual) && data.tokenTitles && callbacks.metric) {
			// 只在两种增量均可用时提供切换，其他会话沿用普通轨道名
			const select = document.createElement("select");
			select.dataset.control = "metric";
			select.setAttribute("aria-label", w("tokenMetric"));
			select.title = track.title;
			for (const key of ["input", "output"] as const) select.add(new Option(data.tokenTitles[key], key));
			select.value = track.visual;
			select.onchange = () => {
				switching = true;
				callbacks.metric?.(select.value === "input" ? "input" : "output");
			};
			label.append(select);
		} else if (row.lanes.length > 1) {
			const button = document.createElement("button");
			button.textContent = track.title;
			button.onclick = () => {
				if (track.visual === "agent") {
					callbacks.expand();
					return;
				}
				if (!folded.delete(track.key)) folded.add(track.key);
				resizeRows();
			};
			label.append(button);
		} else if (track.visual !== "usage") {
			const title = document.createElement("span");
			title.textContent = title.title = track.title;
			label.append(title);
		}
		if (isTokenMetric(track.visual)) {
			label.dataset.trackPart = "bars";
			label.classList.add("tokens");
			strip.scale = document.createElement("small");
			label.append(strip.scale);
		}
		if (track.usage) {
			usage = strip;
			controls = usagePanel(strip, label, callbacks, () => {
				const selected = locations.get(state.selected)?.entry;
				const at = selected && eventPosition(selected);
				return { origin: full[0], view, sequence, selected: state.selected, scroll,
					at: at !== undefined && at >= view[0] && at <= view[1] ? at : view[1] };
			}, tooltip, signal);
		}
		labels.append(label);
		strips.push(strip);
	}
	if (previous?.focus) queueMicrotask(() => {
		if (!signal.aborted) labels.querySelector<HTMLElement>('[data-control="' + previous.focus + '"]')?.focus({ preventScroll: true });
	});

	/**
	 * 同步本地手势产生的视窗，宿主回传同一区间时避免递归
	 * @param start 可见区间左端
	 * @param end 可见区间右端
	 */
	function windowChanged(start: number, end: number) {
		if (end <= start || view[0] === start && view[1] === end) return;
		view = [start, end];
		updateScrollbar(view);
		clearHover();
		decorateView();
		schedule();
		callbacks.window(view);
	}

	const updateScrollbar = attachScrollbar(full, windowChanged, signal);
	updateScrollbar(view);
	vertical.addEventListener("scroll", () => {
		if (Math.round(vertical.scrollTop) !== scroll) scrollToRow(vertical.scrollTop);
	}, { signal });

	/**
	 * 平移或缩放至指定范围，保持左右两端都在当前时钟内
	 * @param start 目标起点
	 * @param span 目标跨度
	 */
	function move(start: number, span: number) {
		const lo = Math.max(full[0], Math.min(full[1] - span, start));
		windowChanged(lo, lo + span);
	}

	window.addEventListener("wheel", event => {
		event.preventDefault();
		const scale = event.deltaMode === 1 ? 17 : event.deltaMode === 2 ? host.clientHeight : 1;
		const span = view[1] - view[0];
		const rect = canvas.getBoundingClientRect();
		if (!rect.width) return;
		if (event.ctrlKey || event.metaKey) {
			// 每次以最新画布左端计算锚点，收起侧栏后也能就地缩放
			const anchor = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
			const width = Math.min(full[1] - full[0], Math.max(1, span * Math.exp(scale * event.deltaY * .0025)));
			move(view[0] + (span - width) * anchor, width);
		} else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
			const shift = event.shiftKey ? (event.deltaY || event.deltaX) / 2 : event.deltaX;
			move(view[0] + shift * scale * span / rect.width, span);
		} else scrollToRow(scroll + event.deltaY * scale);
	}, { signal, passive: false });

	// 更新可见层时画布节点仍持有指针，继续尚未完成的平移或框选
	let press = previous?.press;
	let lastX = previous?.lastX ?? 0;
	let selecting = previous?.selecting ?? false, moved = previous?.moved ?? false;

	/**
	 * 指针移出边界后仍能框选到视窗端点
	 * @param x 画布相对坐标，单位为 CSS 像素
	 */
	function position(x: number) {
		return view[0] + (view[1] - view[0]) * Math.max(0, Math.min(1, x / canvas.clientWidth));
	}

	/**
	 * 仅将活动标识交给工作台查询预览，气泡只使用脱敏摘要
	 * @param event 画布上的指针位置
	 */
	function preview(event: PointerEvent) {
		if (controls && usage && event.offsetY >= ruler) {
			const offset = event.offsetY - ruler + scroll - usage.top;
			if (controls.preview(position(event.offsetX), offset, event.clientX, event.clientY)) {
				if (hover) callbacks.hover();
				hover = undefined;
				canvas.style.cursor = "crosshair";
				return;
			}
			if (!hover) canvas.style.cursor = "";
		} else controls?.clear();
		const target = event.offsetY < ruler ? undefined : hitTest(regions, event.offsetX, event.offsetY);
		if (target === hover) return;
		if (!target) return clearHover();
		hover = target;
		const { entry } = target;
		canvas.style.cursor = "pointer";

		// 堆叠柱没有单一的活动、结果或响应时刻，避免把第一条的状态标成整个区间的结果
		const aggregate = isTokenMetric(target.track.visual) && !!target.candidates || !!target.compactions && !!target.detail;
		callbacks.hover(aggregate || target.expand ? undefined : entry.id);
		const outcome = entry.outcome === "denied" ? w("denied3") : entry.outcome === "failed" ? w("failed") : entry.outcome === "success" ? w("success") : "";
		const duration = sequence || entry.start === entry.end ? "" : formatTime(entry.end - entry.start, false);
		const time = formatTime(sequence ? entry.start : entry.start - full[0], sequence);
		const parts = aggregate ? [target.detail] : [target.detail,
			entry.cached === undefined ? undefined : w("cacheReadTokens") + " " + tokenCount.format(entry.cached),
			entry.created === undefined ? undefined : w("cacheCreatedTokens") + " " + tokenCount.format(entry.created),
			entry.title, time, duration, outcome, target.detail ? undefined : entry.value];
		tooltip.textContent = target.expand ? w("enlargeTimeline") : parts.filter(item => item !== undefined && item !== "").join(" · ");
		tooltip.hidden = false;
		tooltip.style.left = Math.max(2, Math.min(innerWidth - tooltip.offsetWidth - 3, event.clientX + 10)) + "px";
		const above = target.top - tooltip.offsetHeight - 3;
		const below = target.bottom + 3;
		tooltip.style.top = (above >= 0 ? above : below + tooltip.offsetHeight <= innerHeight ? below :
			event.clientY > tooltip.offsetHeight + 12 ? event.clientY - tooltip.offsetHeight - 9 : event.clientY + 12) + "px";
	}

	canvas.addEventListener("pointerdown", event => {
		if (event.button !== 0 || !event.isPrimary) return;
		clearHover();
		press = lastX = event.offsetX;
		selecting = event.shiftKey;
		moved = false;
		canvas.setPointerCapture(event.pointerId);
	}, { signal });

	canvas.addEventListener("pointermove", event => {
		if (!event.isPrimary) return;
		if (press === undefined) return preview(event);
		if (!moved && Math.abs(event.offsetX - press) < 3) return;
		moved = true;
		if (selecting) {
			const a = position(press), b = position(event.offsetX);
			dragging = [Math.min(a, b), Math.max(a, b)];
			decorateView();
		} else {
			canvas.style.cursor = "grabbing";
			const span = view[1] - view[0];
			move(view[0] + (lastX - event.offsetX) * span / canvas.clientWidth, span);
			lastX = event.offsetX;
		}
	}, { signal });

	canvas.addEventListener("pointerup", event => {
		if (!event.isPrimary || press === undefined) return;
		press = undefined;
		canvas.style.cursor = "";
		if (dragging) {
			const range = dragging;
			dragging = undefined;
			callbacks.range(range);
			return;
		}
		if (moved || event.offsetY < ruler) return;
		if (frame) {
			cancelAnimationFrame(frame);
			draw();
		}
		const target = hitTest(regions, event.offsetX, event.offsetY);
		if (!target) return preview(event);
		if (target.expand) return callbacks.expand();
		if (target.compactions) return callbacks.compactions?.(target.compactions.map(item => item.compaction!));
		const ids = candidates(regions, target, event.offsetX, event.offsetY);
		if (ids.length > 1) callbacks.cluster(ids, target.track.visual);
		else if (ids.length) callbacks.select(ids[0]!);
	}, { signal });
	canvas.addEventListener("lostpointercapture", () => {
		press = dragging = undefined;
		canvas.style.cursor = "";
		decorateView();
	}, { signal });
	// 触屏轻点结束即触发离开，保留读数至下一次轻点或焦点离开
	canvas.addEventListener("pointerleave", event => { if (event.pointerType !== "touch") clearHover(); }, { signal });
	window.addEventListener("blur", clearHover, { signal });
	document.addEventListener("pointerdown", event => { if (event.target !== canvas) clearHover(); }, { signal });
	window.addEventListener("pointermove", event => {
		pointerY = event.clientY;
		highlightRow();
	}, { signal, capture: true });
	document.documentElement.addEventListener("pointerleave", () => {
		pointerY = -1;
		highlightRow();
	}, { signal });

	/**
	 * 只在显式定位时让目标层进入可见区，普通平移不抢回滚动位置
	 * @param id 列表或键盘指定的目标活动
	 */
	function reveal(id: string) {
		const item = locations.get(id);
		const strip = strips.find(s => s.row === item?.row);
		if (!item || !strip) return;
		const top = strip.top + Math.min(item.level, strip.count - 1) * strip.height;
		if (top < scroll) scrollToRow(top);
		else if (top + strip.height > scroll + canvas.clientHeight - ruler) scrollToRow(top + strip.height - canvas.clientHeight + ruler);
	}

	canvas.addEventListener("keydown", event => {
		const pos = order.findIndex(e => e.id === state.selected);
		let next: number | undefined;
		switch (event.key) {
			case "ArrowLeft": next = Math.max(0, pos - 1); break;
			case "ArrowRight": next = Math.min(order.length - 1, pos + 1); break;
			case "Home": next = 0; break;
			case "End": next = order.length - 1; break;
			case "ArrowUp": scrollToRow(scroll - 24); break;
			case "ArrowDown": scrollToRow(scroll + 24); break;
			default: return;
		}
		event.preventDefault();
		const item = next === undefined ? undefined : order[next];
		if (!item) return;

		// 键盘可以直接跨过屏外活动，保持倍率并展开目标层
		const target = locations.get(item.id);
		if (target && target.level > 0 && folded.delete(target.row.track.key)) resizeRows();
		const span = view[1] - view[0];
		if (item.start < view[0] || item.start > view[1]) move(item.start - span / 2, span);
		reveal(item.id);
		if (item.compaction && callbacks.compactions) callbacks.compactions([item.compaction]);
		else callbacks.select(item.id);
	}, { signal });
	window.addEventListener("keydown", event => {
		const key = event.key.toLowerCase();
		const command = event.key === "Escape" ? "Escape" : event.altKey && /^[1-4]$/.test(key) ? "Alt+" + key :
			(event.ctrlKey || event.metaKey) && /^[kfp]$/.test(key) ? "Ctrl+" + key : undefined;
		if (!command || !callbacks.key) return;
		event.preventDefault();
		event.stopPropagation();
		callbacks.key(command);
	}, { signal: events.signal, capture: true });
	// 观察器挂载后的首次回调不重复重排，避免指标切换后清掉刚显示的明细
	let dimensions = "";
	/** 面板尺寸确实变化时才重排，保留布局未变时的光标读数 */
	function resized() {
		const next = canvas.clientWidth + "/" + canvas.clientHeight;
		if (next === dimensions) return;
		dimensions = next;
		resizeRows();
	}
	const resize = new ResizeObserver(resized);
	resize.observe(host);
	resized();

	return {
		/**
		 * 保留同一时钟内切换指标或语言时的展开状态与滚动位置
		 * @param fullRange 新轨道投影使用的完整时钟区间
		 * @param updating 是否仅更新显示语言
		 */
		metricView: (fullRange: TFlameInterval, updating: boolean) => (switching || updating || usage) &&
			fullRange[0] === full[0] && fullRange[1] === full[1] ?
			{ folded, scroll, state, press, lastX, selecting, moved, dragging, pointerY,
				focus: (document.activeElement as HTMLElement | null)?.dataset.control } : undefined,

		setState: (next: IFlameState) => {
			const locate = !!next.locate && next.locate !== state.locate;
			const selected = locations.get(next.selected);
			const expand = selected && selected.level > 0 && (locate || next.selected !== state.selected) && folded.delete(selected.row.track.key);
			const resized = next.expanded !== state.expanded || expand;
			const changed = view !== (next.window ?? full);
			const previous = state;
			state = next;
			if (resized) resizeRows();
			// 顺序轴可能把 Token 排在末尾，切换时带出已选压缩。之后的分桶更新保留用户滚动位置
			if (locate || initial && selected?.entry.compaction) reveal(next.selected);
			initial = false;

			// 本地连续手势已经更新滑块和覆盖层，回传相同状态时复用待绘制帧
			if (!changed && next.light === previous.light && next.selected === previous.selected &&
				next.range === previous.range && next.marks === previous.marks) return;
			document.documentElement.classList.toggle("light", next.light);
			view = next.window ?? full;
			if (changed || previous.selected !== next.selected) clearHover();
			updateScrollbar(view);
			decorateView();
			schedule();
		},
		dispose: () => {
			events.abort();
			resize.disconnect();
			if (frame && host.ownerDocument.defaultView) cancelAnimationFrame(frame);
			labels.replaceChildren();
			overlays.replaceChildren();
			tooltip.hidden = true;
			canvas.style.cursor = "";
		},
	};
}

let active: ReturnType<typeof mount> | undefined;
const api: IFlameApi = {
	mount: (data, callbacks) => {
		const next = data.language;
		if (next && next.revision < languageRevision) return;
		const updating = !!next && next.revision !== languageRevision;
		if (next && updating) applyLanguage(next);
		const previous = active?.metricView(data.full, updating);
		api.dispose();
		active = mount(data, callbacks, previous);
	},
	setState: state => active?.setState(state),
	dispose: () => {
		active?.dispose();
		active = undefined;
	},
};
Object.assign(window, { flame: api });
