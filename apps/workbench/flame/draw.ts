import { getLocale, number, tr } from "../../../packages/i18n/index.ts";
import { quantity, tokenCount, w } from "../messages.ts";
import { isTokenMetric, type IFlameEntry, type IFlameTrack, type TFlameInterval } from "./contract.ts";
import { buckets, failed, firstVisible, step, type IRowLayout, type ISpan } from "./layout.ts";

/**
 * 同时列出过程标记和唯一终回执，普通活动无标记
 * @param entry 请求或执行条
 */
function markers(entry: IFlameEntry) {
	if (!entry.result) return entry.markers ?? [];
	return entry.markers ? [...entry.markers, entry.result] : [entry.result];
}
import type { IRegion } from "./hit-test.ts";

/** 两套主题共用同一语义，文字和浅色背景上的颜色分别调整对比度 */
const dark = {
	bg: "#181a1b", text: "#e2e6e5", dim: "#adb4b4", grid: "#303435", tick: "#565c5d", prompt: "#2a2e2f",
	file: "#9dcaf4", command: "#7adab8", agent: "#b69efb", error: "#ff8179", active: "#ff8652", neutral: "#a0adba"
};
const light = {
	bg: "#ffffff", text: "#222a30", dim: "#555e68", grid: "#e4e8ec", tick: "#9ba6ae", prompt: "#edf0f3",
	file: "#246fb0", command: "#147d63", agent: "#7352b6", error: "#b42927", active: "#b94b0c", neutral: "#566b81"
};

/** 轨道的屏幕位置，纵坐标以标尺下边缘为零点 */
export interface IStrip {
	/** 活动索引 */
	row: IRowLayout;

	/** 顶端相对未滚动内容的偏移，单位为 CSS 像素 */
	top: number;

	/** 每层高度，单位为 CSS 像素 */
	height: number;

	/** 可见层数，折叠时为一层 */
	count: number;

	/** 用量行显示当前分桶刻度的标签，其他轨道省略 */
	scale?: HTMLElement;
}

/** 当前帧的绘图参数 */
export interface IScene {
	/** 标尺高度，单位为 CSS 像素 */
	ruler: number;

	/** 当前视窗 */
	view: TFlameInterval;

	/** 选中活动的原始标识 */
	selected: string;

	/** 选中活动在轨道上的起点 */
	cursor?: number;

	/** 顶层派发标识，用于选择紧凑时可见的子代理 */
	root?: string;

	/** 当前主题是否为浅色 */
	light: boolean;

	/** 纵向滚动距离，单位为 CSS 像素 */
	scroll: number;

	/** 当前轨道布局 */
	strips: IStrip[];
}

const mono = '12px Consolas,"SFMono-Regular",monospace';
const small = '11px Consolas,"SFMono-Regular",monospace';
const tokenFont = '10px Consolas,"SFMono-Regular",monospace';
const sans = '12px "Segoe UI","Microsoft YaHei UI",sans-serif';

// 同一批用量柱复用格式器，避免在单位边界提前进位
let options: Intl.NumberFormatOptions = { notation: "compact", roundingMode: "trunc" };
let compactTokens: Intl.NumberFormat | undefined;
let compactLocale = "";

/**
 * 切换用量刻度的格式选项并丢弃旧的数字格式器
 * @param next 主页面使用的紧凑数值格式
 */
export function configureScale(next: Intl.NumberFormatOptions) {
	options = next;
	compactTokens = undefined;
}

/**
 * 缩写柱顶和刻度上的 Token 数，悬停明细仍显示完整读数
 * @param value 单次用量或区间合计，如 `22578` 显示为 `22k`
 */
export function formatTokens(value: number) {
	if (!compactTokens || compactLocale !== getLocale()) {
		compactLocale = getLocale();
		compactTokens = new Intl.NumberFormat(compactLocale, options);
	}
	return compactTokens.format(value);
}

/**
 * 格式化相对时刻或从一开始的顺序编号
 * @param value 毫秒数或活动序号
 * @param sequence 是否按顺序展示
 */
export function formatTime(value: number, sequence: boolean) {
	if (sequence) return "#" + number(Math.round(value));
	return Math.abs(value) >= 1000 || !value ? tr("web.seconds", "{n} s", "{n} s", { n: +(value / 1000).toFixed(3) }) :
		tr("web.milliseconds", "{n} ms", "{n} ms", { n: +value.toFixed(2) });
}

/**
 * 为一次快照创建绘制器，聚合缓存的生命周期跟随轨道
 * @param canvas 当前工作台的可见画布
 * @param full 当前时钟的完整区间
 * @param sequence 是否按顺序展示
 */
export function painter(canvas: HTMLCanvasElement, full: TFlameInterval, sequence: boolean) {
	const ctx = canvas.getContext("2d")!;
	const cache = new WeakMap<IFlameTrack, Map<number, ReturnType<typeof buckets>>>();
	const widths = new Map<string, number>();
	let colors = dark;

	/**
	 * 复用短标签的测量结果，限制连续滚动时的缓存规模
	 * @param text 工具名或刻度
	 */
	function measure(text: string) {
		const key = ctx.font + text;
		let length = widths.get(key);
		if (length === undefined) {
			if (widths.size > 4096) widths.clear();
			length = Math.ceil(ctx.measureText(text).width);
			widths.set(key, length);
		}
		return length;
	}

	/**
	 * 保留完整字符并在尾端加省略号，过窄时只显示图形
	 * @param text 脱敏后的单行标题
	 * @param space 可用宽度，单位为 CSS 像素
	 */
	function fit(text: string, space: number) {
		if (space < 12) return "";
		if (measure(text) <= space) return text;
		const chars = Array.from(text);
		let lo = 0, hi = chars.length;
		while (lo < hi) {
			const mid = (lo + hi + 1) >>> 1;
			if (measure(chars.slice(0, mid).join("") + "…") <= space) lo = mid;
			else hi = mid - 1;
		}
		return lo ? chars.slice(0, lo).join("") + "…" : "";
	}

	/**
	 * 在当前坐标中绘制一次可见内容，同时返回本帧的点击区域
	 * @param scene 视窗、轨道高度和选择
	 */
	return (scene: IScene) => {
		const { ruler, view: [lo, hi], selected, scroll } = scene;
		const width = canvas.clientWidth, height = canvas.clientHeight;
		const targets: IRegion[] = [];
		if (!width || !height) return targets;

		// 缩放时仅调整变换，避免反复重建等尺寸的画布
		const dpr = devicePixelRatio;
		if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
		if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, height);
		ctx.textBaseline = "middle";
		colors = scene.light ? light : dark;
		const unit = (hi - lo) / width;

		/**
		 * 按窗口原点做差后再缩放，避免绝对时间戳造成像素误差
		 * @param time 同一时钟的坐标
		 */
		const x = (time: number) => (time - lo) / unit;

		/**
		 * 在极短事件上保留圆角，避免间隙被边框吞没
		 * @param left 左侧像素
		 * @param top 顶端像素
		 * @param length 矩形宽度
		 * @param h 矩形高度
		 * @param color 填充颜色
		 */
		function block(left: number, top: number, length: number, h: number, color: string) {
			ctx.fillStyle = color;
			if (length < 5) ctx.fillRect(left, top, length, h);
			else {
				ctx.beginPath();
				ctx.roundRect(left, top, length, h, 2);
				ctx.fill();
			}
		}

		/**
		 * 绘制等距标尺和游标读数，优先为选中时刻留出空间
		 */
		function axis() {
			const interval = step(unit * (sequence ? 61 : 57), sequence);
			const minor = sequence ? Math.max(1, interval / 5) : interval / 5;
			const base = full[0];
			const offset = lo - base;
			const value = scene.cursor;
			ctx.font = small;
			const caption = value === undefined || value < lo || value > hi ? "" : formatTime(sequence ? value : value - base, sequence);
			const length = measure(caption) + 12;
			const left = caption ? Math.max(0, Math.min(width - length, x(value!) - length / 2)) : -length - 10;
			const first = Math.ceil(offset / minor), last = Math.floor((hi - base) / minor);
			let until = -Infinity;
			for (let n = first; n <= last; n++) {
				const pos = n * minor;
				const major = Math.abs(pos / interval - Math.round(pos / interval)) < .00001;
				const pixel = Math.round((pos - offset) / unit);
				if (major) {
					ctx.fillStyle = colors.grid;
					ctx.fillRect(pixel, ruler, 1, height - ruler);
					const text = formatTime(sequence ? base + pos : pos, sequence).replace(" ", "");
					const size = measure(text);
					const a = Math.max(3, Math.min(width - size - 3, pixel - size / 2));
					if (a > until && (a + size < left - 3 || a > left + length + 3)) {
						ctx.fillStyle = colors.dim;
						ctx.fillText(text, a, ruler / 2 - 2);
						until = a + size + 7;
					}
				}
				ctx.fillStyle = colors.tick;
				ctx.fillRect(pixel, ruler - (major ? 7 : 4), 1, major ? 7 : 4);
			}
			ctx.fillStyle = colors.grid;
			ctx.fillRect(0, ruler - 1, width, 1);
			if (caption) {
				block(left, (ruler - 18) / 2, length, 18, colors.active);
				ctx.fillStyle = colors.bg;
				ctx.fillText(caption, left + 6, ruler / 2);
			}
		}

		/**
		 * 画逐次输入或输出用量，按固定区间汇总时区分主助手和子代理
		 * @param strip 当前用量轨道及刻度标签
		 * @param top 轨道顶端
		 */
		function tokens(strip: IStrip, top: number) {
			const { row: { track }, height: h, scale } = strip;
			const entries = track.entries;
			const size = step(unit * 9, sequence);

			// 相同区间的输入和输出各有独立总量与刻度，不能共享分桶结果
			let bins = cache.get(track);
			if (!bins) cache.set(track, bins = new Map());
			let groups = bins.get(size);
			if (!groups) {
				// 连续缩放通常在相邻档位来回切换，限制每份投影保留的聚合档位
				if (bins.size === 4) bins.delete(bins.keys().next().value!);
				groups = buckets(entries, full, size, sequence);
				bins.set(size, groups);
			}
			const { result, peak } = groups;

			// 相邻缩放档位的峰值可能缩写相同，按完整数值更新刻度和悬停提示
			const rangeLabel = number(0) + "–" + tokenCount.format(peak);
			if (scale && scale.title !== rangeLabel) {
				scale.title = rangeLabel;
				scale.textContent = number(0) + "–" + formatTokens(peak);
			}

			const bottom = top + h - 2;
			const drawn: Array<[number, number, string, boolean]> = [];
			let left = 0, right = result.length;
			while (left < right) {
				const mid = (left + right) >>> 1;
				if (result[mid]!.end < lo) left = mid + 1;
				else right = mid;
			}
			/**
			 * 单次响应保持原始时刻，聚合柱落在统计区间中心
			 * @param index 当前宽度下的非空区间下标
			 */
			const center = (index: number) => {
				const item = result[index]!;
				return x(item.count === 1 ? entries[item.first]!.start : (item.start + item.end) / 2);
			};
			for (let i = left; i < result.length; i++) {
				const bin = result[i]!;
				if (bin.start > hi) break;
				const entry = entries[bin.first]!;
				const total = bin.main + bin.child;
				const multiple = bin.count > 1;
				const pos = center(i);
				// 部分可见的区间仍保留完整合计，全部离屏的读数不能挤到窗口边缘
				if (entry.start > hi || entries[bin.first + bin.count - 1]!.start < lo) continue;
				const gap = Math.min(i ? pos - center(i - 1) : Infinity, result[i + 1] ? center(i + 1) - pos : Infinity);
				const bw = Math.max(3, Math.floor(Math.min(h >= 60 ? 21 : 16, gap * .7)));
				const a = Math.max(0, Math.min(width - bw, Math.round(pos - bw / 2)));
				const amount = Math.max(total ? 3 : 1, Math.round((h - 20) * total / peak));
				const chosen = entry.id === selected || multiple && scene.cursor !== undefined && scene.cursor >= bin.start &&
					scene.cursor <= bin.end && entries.slice(bin.first, bin.first + bin.count).some(e => e.id === selected);
				if (multiple) {
					// 共享的边界像素只分配一次，非零的小额贡献至少保留一像素
					const sub = !bin.child ? 0 : !bin.main ? amount : Math.min(amount - 1, Math.max(1, Math.round(amount * bin.child / total)));
					ctx.fillStyle = colors.agent;
					ctx.fillRect(a, bottom - amount, bw, sub);
					ctx.fillStyle = colors.command;
					ctx.fillRect(a, bottom - amount + sub, bw, amount - sub);
				} else {
					ctx.fillStyle = entry.child ? colors.agent : colors.command;
					for (let k = 0; k < amount; k += 5) ctx.fillRect(a, bottom - k, bw, -Math.min(3, amount - k));
				}
				if (chosen) {
					ctx.strokeStyle = colors.active;
					ctx.strokeRect(a - 1.5, bottom - amount - 1.5, bw + 3, amount + 2);
				}
				const value = quantity("tokens", total);
				drawn.push([a + bw / 2, amount, formatTokens(total), chosen]);
				const range = sequence ? "#" + number(bin.start) + "–" + number(Math.min(full[1], bin.start + size - 1)) :
					formatTime(bin.start - full[0], false) + "–" + formatTime(bin.end - full[0], false);
				targets.push({
					left: a - 2, right: a + bw + 2, top, bottom: top + h, entry, track,
					candidates: multiple ? () => entries.slice(bin.first, bin.first + bin.count).map(e => e.id) : undefined,
					detail: track.title + " · " + (multiple ? range + (sequence ? "" : " (" + formatTime(bin.end - bin.start, false) + ")") +
						" · " + value + " · " + w("mainAssistant") + " " + tokenCount.format(bin.main) + " · " + w("subagent") + " " + tokenCount.format(bin.child) :
						(entry.child ? w("subagent") : w("mainAssistant")) + " · " + value)
				});
			}

			// 标注优先于次要刻度，密集时仍可通过悬停和键盘查看精确读数
			ctx.font = tokenFont;
			const used = new Uint8Array(width);
			drawn.sort((a, b) => Number(b[3]) - Number(a[3]) || b[1] - a[1]);
			for (const [pos, amount, text, chosen] of drawn) {
				const length = measure(text) + 3;
				let a = Math.round(Math.max(0, Math.min(width - length, pos - length / 2)));
				if (used.subarray(a, a + length).includes(1)) {
					// 两根相邻的短柱可以略向两侧让开，超出柱宽时让位给高读数
					const shift = used[a] ? 5 : -5;
					if (a + shift < 0 || a + length + shift > width || used.subarray(a + shift, a + length + shift).includes(1)) continue;
					a += shift;
				}
				used.fill(1, a, a + length);
				ctx.fillStyle = colors.bg;
				ctx.fillRect(a, bottom - amount - 15, length, 13);
				ctx.fillStyle = chosen ? colors.active : colors.dim;
				ctx.fillText(text, a + 2, bottom - amount - 9);
			}
		}

		/**
		 * 在真实回执时刻绘制圆点，视窗边缘由画布裁剪，不移到可见条带的最小宽度处
		 * @param result 可见的工具回执
		 * @param cy 条带中心的纵坐标，单位为 CSS 像素
		 */
		function resultDot(result: IFlameEntry, cy: number) {
			const active = result.id === selected;
			ctx.beginPath();
			ctx.arc(x(result.start), cy, active ? 3.5 : 2.5, 0, 2 * Math.PI);
			ctx.fillStyle = active ? colors.active : failed(result) ? colors.error : colors.text;
			ctx.fill();
			ctx.strokeStyle = colors.bg;
			ctx.lineWidth = 1.5;
			ctx.stroke();
			ctx.lineWidth = 1;
		}

		/**
		 * 为每个阶段登记可独立选择的标记，短条无法可靠分开两端时保留双方候选
		 * @param target 调用的可选区域
		 * @param cy 条带中心的纵坐标，单位为 CSS 像素
		 * @returns 文字标签需为标记预留的像素数
		 */
		function endpoint(target: IRegion, cy: number) {
			for (const marker of markers(target.entry)) {
				if (marker.start < lo || marker.start > hi) continue;
				const px = x(marker.start);
				resultDot(marker, cy);
				(target.endpoints ??= []).push({
					entry: marker, parent: target.parent, track: target.track,
					left: px - 4, right: px + 4, top: cy - 5, bottom: cy + 5,
					candidates: px - x(target.entry.start) < 10 ? () => [target.entry.id, marker.id] : undefined,
				});
			}
			return target.endpoints ? 4 : 0;
		}

		/**
		 * 在派发条内部递归绘制已确认的调用，同级重叠时以直接父级区分候选
		 * @param parent 本次派发或内嵌派发
		 * @param track 代理所在轨道
		 * @param start 父条可见左边界，单位为像素
		 * @param end 父条可见右边界，单位为像素
		 * @param cy 轨道中心纵坐标
		 * @param height 内条高度，单位为像素
		 */
		function children(parent: IFlameEntry, track: IFlameTrack, start: number, end: number, cy: number, height: number) {
			const top = Math.round(cy - height / 2);
			for (const child of parent.children ?? []) {
				if (child.end < lo) continue;
				if (child.start > hi) break;
				const l = Math.max(start, Math.min(end - 3, Math.round(x(child.start))));
				const r = Math.max(l + 3, Math.min(end, Math.round(x(child.end))));
				const active = selected === child.id;
				const ink = failed(child) ? colors.error : active ? colors.active : colors.agent;
				const nested = !!child.children?.length;
				block(l, top, r - l, height, nested ? ink + "65" : ink);
				if (active) {
					ctx.strokeStyle = colors.active;
					ctx.strokeRect(l - 1.5, top - 1.5, r - l + 3, height + 3);
				}
				const target = { left: l - 1, right: r + 1, top: top - 1, bottom: top + height + 1, entry: child, parent: parent.id, track };
				targets.push(target);
				const inset = endpoint(target, cy);
				if (nested) children(child, track, l, r, cy, Math.max(4, height - 4));
				else if (r - l > 29 && height >= 11) {
					ctx.font = small;
					ctx.fillStyle = colors.bg;
					ctx.fillText(fit(child.label ?? child.title, r - l - 5 - inset), l + 3, cy);
				}
			}
		}

		/**
		 * 绘制普通活动、工具区间与内嵌代理，按像素合并远小于一列的相邻标记
		 * @param row 轨道数据与最大值
		 * @param lane 当前层的有序活动
		 * @param y 该层在画布中的纵坐标
		 * @param h 每层高度
		 * @param compact 是否合并并行代理
		 */
		function drawLane(row: IRowLayout, lane: ISpan[], y: number, h: number, compact: boolean) {
			const { track } = row;
			const kind = track.visual;
			const cy = Math.round(y + h / 2);
			const casual = !kind;
			const barHeight = Math.min(23, h - (casual ? 8 : 10));
			let occupied = 0;
			for (let i = firstVisible(lane, lo); i < lane.length;) {
				const start = i;
				const span = lane[i++]!;
				if (span.start > hi) break;
				let e = span.entry;
				const column = Math.floor(x(span.start));
				if (compact && span.members) {
					e = span.members.find(item => item.id === scene.root && item.end >= lo && item.start <= hi) ??
						span.members.find(item => item.end >= lo && item.start <= hi) ?? e;
				}

				// 同一像素的小事件只画一次，保留选中或异常项作为代表，点击时还原候选
				if (span.end - span.start < unit) {
					while (i < lane.length && lane[i]!.start <= hi && Math.floor(x(lane[i]!.start)) === column && lane[i]!.end - lane[i]!.start < unit) {
						const other = lane[i++]!.entry;
						if (other.id === scene.root || e.id !== scene.root && failed(other)) e = other;
					}
				}
				const stop = i;
				const dense = stop - start > 1;
				const overflow = !compact && span.members;
				if (overflow && (e.end < lo || e.start > hi)) e = overflow.find(item => item.end >= lo && item.start <= hi) ?? e;
				const chosen = e.id === selected || kind === "agent" && dense && e.id === scene.root;
				const error = failed(e);
				// 最后一层的重叠区间共用一道条带，代表项可能比整段更早结束
				const extent = overflow ? span : e;
				const point = extent.start === extent.end;
				const raw = x(extent.start);
				const length = x(extent.end) - raw;
				const min = dense ? 1 : casual && point ? 2 : 5;
				const a = Math.min(width - min, Math.max(0, Math.round(raw - (point ? min / 2 : 0))));
				const b = Math.max(a + min, Math.min(width, Math.round(raw + length)));
				const space = b - a;
				const target: IRegion = { left: a - 2, right: b + 2, top: y, bottom: y + h, entry: e, track };
				targets.push(target);
				const base = kind === "file" || kind === "command" || kind === "agent" ? colors[kind] :
					e.role === "user" ? colors.file : e.role ? colors.command : colors.neutral;
				const ink = error ? colors.error : chosen ? colors.active : base;
				if (dense || overflow) {
					// 只根据视窗内的真实成员恢复候选，条身的像素容差不能带入已经离屏的回执
					target.candidates = (px, py) => lane.slice(start, stop).flatMap(item => item.members ?? [item.entry])
						.filter(item => item.start <= hi && item.end >= lo && x(item.start) <= px + 3 && x(item.end) >= px - 3)
						.flatMap(item => [item.id, ...markers(item).filter(marker => marker.start >= lo && marker.start <= hi &&
							Math.abs(x(marker.start) - px) <= 3 && Math.abs(py - cy) < 5).map(marker => marker.id)]);

					// 同一像素仅画代表项，跨多列的重叠区间按各自的结束时刻标记
					ctx.fillStyle = ink;
					ctx.fillRect(a, cy - Math.floor(barHeight / 2), dense ? 1 : space, barHeight);
					if (dense) {
						for (const marker of markers(e)) if (marker.start >= lo && marker.start <= hi) resultDot(marker, cy);
					} else if (overflow) {
						const dots = new Map<number, IFlameEntry>();
						for (const item of overflow) for (const marker of markers(item)) {
							if (marker.start < lo || marker.start > hi) continue;
							const col = Math.round(x(marker.start));
							if (!dots.has(col) || marker.id === selected) dots.set(col, marker);
						}
						for (const dot of dots.values()) resultDot(dot, cy);
					}
					occupied = b;
					continue;
				}

				if (kind === "prompt") {
					ctx.fillStyle = colors.prompt;
					ctx.fillRect(a, y + 3, space, h - 6);
					ctx.fillStyle = chosen ? colors.active : colors.dim;
					ctx.fillRect(a, y + 3, 2, h - 6);
					ctx.font = sans;
					const index = String(start + 1).padStart(2, "0");
					if (space > 35) ctx.fillText(index, a + 7, cy);
					ctx.fillStyle = colors.text;
					ctx.fillText(fit(e.label ?? e.title, space - 33), a + 27, cy);
					continue;
				}
				if (e.value !== undefined) {
					const size = Math.max(1, Math.round((h - 6) * e.value / row.peak));
					ctx.fillStyle = ink;
					ctx.fillRect(a, y + h - 3 - size, space, size);
					continue;
				}
				if (e.role && !error) {
					ctx.fillStyle = ink;
					ctx.beginPath();
					const px = Math.max(4, Math.min(width - 4, raw));
					if (e.role === "user") {
						ctx.moveTo(px, cy - 6);
						ctx.lineTo(px + 4, cy - 2);
						ctx.lineTo(px, cy + 2);
						ctx.lineTo(px - 4, cy - 2);
					} else ctx.arc(px, cy + 3, 3, 0, 2 * Math.PI);
					ctx.fill();
					target.left = px - 5;
					target.right = px + 5;
					continue;
				}

				const agent = kind === "agent" && e.children !== undefined;
				const top = Math.round(cy - barHeight / 2);
				if (agent) {
					ctx.fillStyle = colors.agent + "38";
					ctx.fillRect(a, y + 3, space, h - 6);
					ctx.fillStyle = colors.agent;
					ctx.fillRect(a, y + 3, 2, h - 6);
					ctx.fillRect(b - 2, y + 3, 2, h - 6);
					children(e, track, a, b, cy, barHeight - 4);
				} else {
					const fill = casual && !error && !chosen && !point ? ink + "45" : ink;
					block(a, top, space, barHeight, fill);
				}
				if (chosen && !casual) {
					ctx.strokeStyle = colors.active;
					ctx.strokeRect(a - 1.5, top - 1.5, space + 3, barHeight + 3);
				}

				const inset = endpoint(target, cy);

				// 长区间内部标注，短区间在实际空位中择侧标注，禁止覆盖邻近调用
				if (casual && point || space <= 2) {
					occupied = b;
					continue;
				}
				const next = Math.min(width, lane[i] ? x(lane[i]!.start) : width);
				let right = next;
				if (compact && span.members) {
					const hiddenError = span.members.some(member => member !== e && failed(member));
					const extra = "+" + (span.members.length - 1) + (hiddenError ? " ×" : "");
					ctx.font = mono;
					const button = measure(extra) + 12;
					right = Math.max(0, next - button - 4);
					block(right, cy - 9, button, 18, colors.prompt);
					ctx.fillStyle = hiddenError ? colors.error : colors.agent;
					ctx.fillText(extra, right + 6, cy);
					targets.push({ ...target, endpoints: undefined, left: right, right: right + button, expand: true, detail: w("expandTimeline") });
				}
				ctx.font = casual || kind === "file" || h < 24 ? small : mono;
				const title = e.label ?? e.title;
				const check = kind === "command" && e.outcome === "success" && space - inset >= measure(title + " ✓") + 5;
				const name = title + (error ? " ×" : check ? " ✓" : "");
				const label = agent ? name + " · " + tr("web.timelineCalls", "{n} 次调用", "{n} calls", { n: e.children!.length }) +
					(sequence || point ? "" : " · " + formatTime(e.end - e.start, false)) : name;
				const inside = !agent && space - inset >= measure(name) + 5;
				const after = b + inset;
				let text = label;
				let where = 0;
				if (inside) where = a + Math.round((space - inset - measure(text)) / 2);
				else if (casual) {
					text = fit(label, space - 8 - inset);
					where = a + 4;
				} else if (right - after >= measure(name) + 5 || right - after >= a - occupied) {
					where = after + 3;
					text = fit(label, right - after - 5);
					if (error && !text && right - after >= 13) text = "×";
				} else {
					text = fit(label, a - occupied - 5);
					where = a - 3 - measure(text);
				}
				if (text) {
					ctx.fillStyle = casual ? colors.text : inside ? colors.bg : ink;
					ctx.fillText(text, where, cy);
					target.left = Math.min(target.left, where);
					target.right = Math.max(target.right, where + measure(text));
				}
				occupied = Math.max(occupied, target.right, after);
			}
		}

		axis();
		ctx.save();
		ctx.beginPath();
		ctx.rect(0, ruler, width, Math.max(0, height - ruler));
		ctx.clip();
		for (const strip of scene.strips) {
			const { row, height: h, count } = strip;
			const y = strip.top + ruler - scroll;
			if (y >= height || y + count * h <= ruler) continue;
			if (isTokenMetric(row.track.visual)) tokens(strip, y);
			else {
				const compact = row.track.visual === "agent" && count === 1;
				for (let n = Math.max(0, Math.floor((ruler - y) / h)); n < count && y + h * n < height; n++) {
					drawLane(row, compact ? row.groups : row.lanes[n]!, y + n * h, h, compact);
				}
			}
		}
		ctx.restore();
		return targets;
	};
}
