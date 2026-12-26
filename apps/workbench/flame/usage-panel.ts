import { w } from "../messages.ts";
import { compactionGeometry, COMPACTION_STYLE } from "../compaction-geometry.ts";
import type { IContextLane, IFlameCallbacks, TFlameInterval } from "./contract.ts";
import type { IStrip } from "./draw.ts";
import { afterPoint, contextAt, contextLabel, samplePosition, usageAt, usageLabel } from "./usage.ts";
import { formatTime, formatTokens } from "./format.ts";
import type { IUsagePart } from "./usage-draw.ts";

/** 可由工作台同步的光标与用量轨道状态 */
interface IUsageCursor {
	/** 首次可核实的时点，顺序轴不做相减 */
	origin: number;

	/** 是否显示活动序号 */
	sequence: boolean;

	/** 布局变化后的实际可见区间 */
	view: TFlameInterval;

	/** 选中记录可见时使用它的时刻，否则读取视窗末端 */
	at: number;

	/** 当前选中活动，用于跳到下一条压缩 */
	selected: string;

	/** 轨道区在标尺下方的滚动偏移，单位为 CSS 像素 */
	scroll: number;
}

/**
 * 为当前画布生成真实的按钮和选择框，同时协调光标读数与精确悬停查询
 * @param strip 含辅助曲线的用量轨
 * @param label 当前轨道对应的标题容器
 * @param callbacks 宿主查询和活动定位入口
 * @param cursor 读取当前时钟和最新可见区间
 * @param tooltip 与原始柱共用的浮层
 * @param signal 重建画布时释放未完成查询和全局监听
 */
export function usagePanel(strip: IStrip, label: HTMLElement, callbacks: IFlameCallbacks, cursor: () => IUsageCursor,
	tooltip: HTMLElement, signal: AbortSignal) {
	const usage = strip.row.track.usage!;
	const parts: IUsagePart[] = strip.parts = [];
	const line = document.createElement("i");
	line.className = "usage-cursor";
	line.hidden = true;
	const chart = document.querySelector<HTMLElement>("#chart")!;
	chart.append(line);
	let lookup: AbortController | undefined;
	let timer: number | undefined;
	let active = false;
	let pin: number | undefined;

	/** 光标或查询范围变化时，丢弃前次探测结果 */
	function cancel() {
		clearTimeout(timer);
		lookup?.abort();
		lookup = undefined;
	}

	/**
	 * 在书签与悬停线经过实测斜线或压缩标题处留空，选中线始终保持连续
	 * @param guide 当前竖线
	 * @param at 竖线所在的时刻或顺序号
	 */
	function maskGuide(guide: HTMLElement, at: number) {
		if (!usage.marks.length) return;
		const { view, scroll, selected } = cursor();
		const units = (view[1] - view[0]) / Math.max(1, chart.clientWidth);
		const gaps = new Set<string>();
		let flag = false;
		for (const entry of usage.marks) {
			if (entry.end < view[0] || entry.start > view[1]) continue;
			const mark = entry.compaction!;
			if (Math.abs(entry.start - at) < 2 * units || entry.id === selected && entry.end === at) flag = true;
			if (mark.after === undefined && mark.before === undefined || at > entry.end + units * 2) continue;
			const shape = compactionGeometry(mark);
			if (!shape || shape.before === undefined && shape.after === undefined) continue;
			const left = shape.interval ? shape.start : shape.end - (shape.change ? units * COMPACTION_STYLE.pointWidth : 0);
			if (at >= left - units * 2) gaps.add(mark.stream);
		}
		const stops = [];
		for (const part of parts) {
			if (part.lane ? !gaps.has(part.lane.stream) : part.kind !== "compactions" || !flag) continue;
			const y = strip.top + part.top - scroll;
			stops.push("#000 " + y + "px,transparent " + y + "px " + (y + part.height) + "px,#000 " + (y + part.height) + "px");
		}
		guide.style.maskImage = stops.length ? "linear-gradient(" + stops.join(",") + ")" : "";
	}

	/**
	 * 按光标时刻刷新累计及各线程占用，聚合桶内的值等待精确查询
	 * @param at 当前光标位置
	 * @param part 查看明细的子行，省略时只更新读数
	 * @param left 浮层左侧参考点，单位为 CSS 像素
	 * @param top 浮层上方参考点，单位为 CSS 像素
	 */
	function show(at: number, part?: IUsagePart, left = 0, top = 0) {
		const { sequence, origin, view } = cursor();
		const { totals, pending } = usageAt(usage, at);
		const cumulative = parts.find(row => row.kind === "cumulative");
		const stamp = formatTime(sequence ? at : at - origin, sequence);
		const time = stamp + " · ";
		const selected = (at - view[0]) / (view[1] - view[0]);

		/**
		 * 读数标注真实采样时刻，不能让上一笔测量看起来像发生在光标位置
		 * @param row 当前线程的占用行
		 * @param sample 可见层中最近的点或服务端补读的确切读数
		 */
		function showSample(row: IUsagePart, sample: ReturnType<typeof contextAt>) {
			if (!row.value || !row.lane) return;
			const when = sample && sample !== "compacting" ? formatTime(sequence ? sample.at : sample.at - origin, sequence) : stamp;
			row.value.textContent = contextLabel(sample);
			row.label.title = when + " · " + row.lane.name + " · " + w("tokenContext") + " " + contextLabel(sample, false);
		}
		// 标题与悬停、触屏、键盘共享同一份读数，长内容在浮层中换行
		let needsPoint = false;
		for (const row of parts) if (row.lane) {
			const sample = contextAt(row.lane, usage, at);
			if (part === row && sample !== "compacting" && sample?.at !== at) needsPoint = true;
			showSample(row, sample);
		}
		if (cumulative?.value) {
			cumulative.value.textContent = pending ? "…" : totals?.total !== undefined ? formatTokens(totals.total) :
				usage.separateMissing ? w("tokenNoBreakdown") : "—";
			cumulative.label.title = time + (pending ? w("loading") : usageLabel(totals, usage));
		}
		if (!part) return;
		active = true;
		line.hidden = false;
		line.style.left = "clamp(0px, " + 100 * selected + "%, 100% - 1px)";
		maskGuide(line, at);

		/**
		 * 在短面板和窄屏上也将浮层留在可见范围
		 * @param text 当前语言下的完整提示
		 */
		function display(text: string) {
			tooltip.textContent = text;
			tooltip.hidden = false;
			tooltip.style.left = Math.max(2, Math.min(innerWidth - tooltip.offsetWidth - 4, left + 10)) + "px";
			const above = top - tooltip.offsetHeight - 5;
			tooltip.style.top = Math.max(2, above >= 0 ? above : Math.min(top + 9, innerHeight - tooltip.offsetHeight - 4)) + "px";
		}

		// 聚合列的最后时刻才具备完整累计，不能在查询返回之前提前显示桶尾值
		cancel();
		if (!callbacks.probe || !needsPoint && (!pending || part !== cumulative)) return display(part.label.title);
		const range = pending ? [pending.start, pending.at].map(t => formatTime(sequence ? t : t - origin, sequence)).join(" – ") : stamp;
		display(needsPoint ? part.label.title : range + " · " + w("loading"));
		const request = lookup = new AbortController();
		timer = window.setTimeout(() => {
			void callbacks.probe!(at, request.signal).then(result => {
				if (request.signal.aborted) return;
				if (cumulative?.value) {
					const total = result?.probe?.total;
					cumulative.value.textContent = total === undefined ? usage.separateMissing ? w("tokenNoBreakdown") : "—" : formatTokens(total);
					cumulative.label.title = time + usageLabel(result?.probe, usage);
				}
				for (const row of parts) if (row.lane && contextAt(row.lane, usage, at) !== "compacting") {
					showSample(row, result?.contexts.find(point => point.stream === row.lane!.stream));
				}
				display(part.label.title);
			}).catch(() => {
				if (!request.signal.aborted) display(range + " · " + w("timelineUnavailableReloadTheWorkbench"));
			});
		}, 85);
	}

	/** 恢复当前活动的光标读数，不改变工作台的选择 */
	function clear() {
		if (!active) return;
		cancel();
		pin = undefined;
		active = false;
		line.hidden = true;
		tooltip.hidden = true;
		show(cursor().at);
	}

	/**
	 * 通过真实按钮查看累计明细，键盘可沿当前轨道读数前后移动
	 * @param part 当前子行
	 * @param button 接收键盘输入的按钮
	 */
	function bind(part: IUsagePart, button: HTMLButtonElement) {
		/** 由按钮的屏幕位置而不是鼠标位置决定键盘提示的锚点 */
		function read() {
			const rect = button.getBoundingClientRect();
			show(pin ?? cursor().at, part, rect.right, rect.top);
		}
		button.onfocus = read;
		button.onclick = read;
		button.onblur = clear;
		button.onkeydown = e => {
			if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
			const { view, at } = cursor();
			const points = part.lane?.samples ?? usage.steps;
			const pos = pin ?? at;
			let i = afterPoint(points, pos);
			if (e.key === "ArrowLeft") {
				while (i > 0 && points[i - 1]!.at === pos) i--;
				i--;
			}
			const next = points[i]?.at;
			if (next !== undefined && next >= view[0] && next <= view[1]) {
				pin = next;
				read();
			}
			e.preventDefault();
		};
	}

	/**
	 * 生成累计读数、占用或压缩标记行的标题和可访问控件
	 * @param kind 标题对应的读数
	 * @param lane 上下文的归属，累计与压缩行省略
	 */
	function add(kind: IUsagePart["kind"], lane?: IContextLane) {
		const element = document.createElement("span");
		element.className = "usage-part";
		element.dataset.trackPart = kind;
		const part: IUsagePart = { kind, lane, label: element, height: 0, top: 0 };
		parts.push(part);
		label.append(element);
		const button = document.createElement("button");
		button.type = "button";
		button.dataset.control = kind + parts.length;
		if (kind === "compactions") {
			button.textContent = w("tokenCompaction") + " ›";
			button.setAttribute("aria-label", w("tokenNextCompaction"));
			button.title = w("tokenNextCompaction");
			button.disabled = !usage.marks.length;
			button.onclick = () => {
				const previous = usage.marks.findIndex(item => item.id === cursor().selected);
				const mark = usage.marks[(previous + 1) % usage.marks.length]?.compaction;
				if (mark) callbacks.compactions?.([mark]);
			};
			element.append(button);
			return;
		}

		if (lane) {
			element.classList.add(lane.child ? "child" : "primary");
			const options = usage.lanes.length === 1 ? usage.streams : usage.streams.filter(s => s.child);
			if (callbacks.context && options.length > 1 && options.includes(lane)) {
				const select = document.createElement("select");
				select.setAttribute("aria-label", w("tokenContextPicker"));
				select.title = w("tokenContext") + " · " + lane.name;
				select.dataset.control = "contextPicker";
				for (const item of options) select.add(new Option(item.name, item.stream));
				select.value = lane.stream;
				select.onchange = () => callbacks.context?.(select.value);
				element.append(select);
			} else button.textContent = usage.streams.length === 1 && !lane.child ? w("tokenContext") : lane.name;
			button.setAttribute("aria-label", lane.name + " · " + w("tokenContext"));
		} else {
			button.textContent = w("tokenCumulative");
			button.setAttribute("aria-label", w("tokenCumulativeDetails"));
			if (usage.coverage.partial || usage.coverage.untimed) button.textContent += " *";
		}
		button.setAttribute("aria-describedby", "tooltip");
		part.value = document.createElement("small");
		button.append(part.value);
		element.append(button);
		bind(part, button);
	}

	if (usage.base) add("cumulative");
	for (const lane of usage.lanes) add("context", lane);
	if (usage.hasMarks) add("compactions");
	window.addEventListener("keydown", e => {
		if (active && e.key === "Escape") {
			e.stopImmediatePropagation();
			clear();
		}
	}, { signal, capture: true });
	signal.addEventListener("abort", () => { cancel(); line.remove(); }, { once: true });

	return {
		clear,
		maskGuide,
		/** 更新窗口基准、选择和布局变化后的读数 */
		refresh() {
			if (!active) show(cursor().at);
		},
		/**
		 * 只在曲线行显示明细，原有用量柱继续使用活动提示和点击行为
		 * @param at 鼠标指向的时点或序号
		 * @param offset 指针相对轨道顶部的纵坐标
		 * @param left 鼠标横坐标
		 * @param top 鼠标纵坐标
		 */
		preview(at: number, offset: number, left: number, top: number) {
			const part = parts.find(item => item.kind !== "compactions" && offset >= item.top && offset < item.top + item.height);
			if (part) {
				if (part.lane) {
					const { view } = cursor();
					const snapped = samplePosition(part.lane.samples, at, 5 * (view[1] - view[0]) / Math.max(1, chart.clientWidth));
					if (snapped >= view[0] && snapped <= view[1]) at = snapped;
				}
				show(at, part, left, top);
				return true;
			}
			clear();
			if (offset >= 0 && offset < strip.height) show(at);
			return false;
		}
	};
}

/**
 * 优先保留紧凑读数，扩大面板或主动对照时显示更多占用刻度
 * @param strip 用量行及其子行
 * @param available 当前首屏扣除其他主轨与柱图后的可用高度
 * @param expanded 是否放大整个时间轴
 */
export function sizeUsage(strip: IStrip, available: number, expanded: boolean) {
	const parts = strip.parts ?? [];
	const curves = parts.filter(p => p.kind !== "compactions").length;
	const flags = curves < parts.length;
	const remaining = available - (flags ? 20 : 0);
	const size = Math.floor(remaining / Math.max(1, curves));
	let offset = strip.bars ?? 0;
	for (const part of parts) {
		part.top = offset;
		part.height = part.kind === "compactions" ? expanded ? 25 : 20 :
			expanded ? part.lane ? 76 : 58 : Math.min(54, Math.max(part.lane ? 26 : 22, size));
		part.label.style.top = offset + "px";
		part.label.style.height = part.height + "px";
		part.label.classList.toggle("tight", part.height < 36);
		offset += part.height;
	}
	return offset;
}
