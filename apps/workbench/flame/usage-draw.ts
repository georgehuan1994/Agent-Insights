import { tr } from "../../../packages/i18n/index.ts";
import { compactionGeometry, COMPACTION_STYLE as style } from "../compaction-geometry.ts";
import { w } from "../messages.ts";
import type { IContextLane, IFlameEntry, IUsageTrack } from "./contract.ts";
import type { IScene, IStrip } from "./draw.ts";
import type { IRegion } from "./hit-test.ts";
import { formatTokens } from "./format.ts";
import { compactionCount, compactionLabel, contextValue } from "./usage.ts";

/** 与用量主轨共享垂直滚动和排序位置的子行 */
export interface IUsagePart {
	/** 子行展示内容 */
	kind: "cumulative" | "context" | "compactions";

	/** 分行显示的独立执行流 */
	lane?: IContextLane;

	/** 相对用量主轨的顶端偏移，单位为 CSS 像素 */
	top: number;

	/** 子行高度，单位为 CSS 像素 */
	height: number;

	/** 同步显示光标时刻读数的标题栏 */
	label: HTMLElement;

	/** 当前光标读数，压缩标记行没有读数 */
	value?: HTMLElement;
}

/** 用量区域使用的主题色 */
interface IUsageColors {
	/** 画布底色 */
	bg: string;

	/** 轨道分割线颜色 */
	grid: string;

	/** 上限参考线颜色 */
	dim: string;

	/** 累计消耗曲线颜色 */
	file: string;

	/** 主助手的上下文颜色 */
	command: string;

	/** 子代理的上下文颜色 */
	agent: string;

	/** 压缩和选中标记颜色 */
	active: string;
}

/** 当前倍率下共享一个标签和命中区的压缩标记 */
interface IMarkGroup {
	/** 标记对应的画布列 */
	x: number;

	/** 一个或多个真实区间，保留各自的起止和活动标识 */
	items: IFlameEntry[];

	/** 区间内包含的真实记录数 */
	count: number;
}

/**
 * 按真实端点筛选后合并相距不足一个短标签的标记，视窗外的活动不进入候选
 * @param usage 参与者筛选下的压缩标记
 * @param lo 可见范围起点
 * @param hi 可见范围终点
 * @param width 画布宽度，单位为 CSS 像素
 */
export function markGroups(usage: IUsageTrack, lo: number, hi: number, width: number) {
	const groups: IMarkGroup[] = [];
	for (const entry of usage.marks) {
		if (entry.end < lo || entry.start > hi) continue;
		const x = Math.max(0, (entry.start - lo) * width / (hi - lo));
		const count = entry.compaction?.count ?? 1;
		const last = groups.at(-1);
		if (last && x - last.x < 31) {
			last.items.push(entry);
			last.count += count;
		} else groups.push({ x, items: [entry], count });
	}
	return groups;
}

/**
 * 绘制与原始柱共享时钟的累计消耗、独立窗口和压缩区间
 * @param ctx 当前画布，坐标已转换到 CSS 像素
 * @param strip 用量轨布局
 * @param top 主轨屏幕顶部位置
 * @param scene 当前视窗和选中活动
 * @param colors 当前主题的语义色
 * @param targets 本帧可点击的真实标记
 */
export function drawUsage(ctx: CanvasRenderingContext2D, strip: IStrip, top: number, scene: IScene,
	colors: IUsageColors, targets: IRegion[]) {
	const { track } = strip.row;
	const usage = track.usage!;
	const [lo, hi] = scene.view;
	const width = ctx.canvas.clientWidth;
	const groups = markGroups(usage, lo, hi, width);

	/**
	 * 计算时点在本帧的横坐标
	 * @param at 同一时钟下的真实位置
	 */
	const x = (at: number) => width * (at - lo) / (hi - lo);

	// 先按真实端点筛选。单点固定宽度只用于示意，不能成为时间刻度、点击区域或聚合范围
	const heat = scene.light ? style.lightHeat : style.heat;
	const edges = groups.flatMap(group => group.items.flatMap(entry => {
		if (group.count > 1 && entry.id !== scene.selected) return [];
		const item = entry.compaction!;
		const geometry = compactionGeometry(item);
		if (!geometry) return [];
		const right = x(geometry.end);
		const left = geometry.interval ? x(geometry.start) : right - (geometry.change ? style.pointWidth : 0);
		return [{ ...geometry, left, right, stream: item.stream }];
	}));

	// 背景只覆盖明确上报的时段，对照时不把一个窗口的压缩画进另一个窗口
	const parts = strip.parts ?? [];
	const common = parts.find(part => part.kind !== "cumulative")?.top ?? strip.height;
	ctx.save();
	ctx.fillStyle = heat;
	ctx.strokeStyle = scene.light ? style.lightEdge : style.edge;
	ctx.lineWidth = 1;
	ctx.setLineDash(style.edgeDash);
	for (const edge of edges) {
		if (!edge.interval) continue;
		const lane = parts.find(part => part.lane?.stream === edge.stream);
		if (usage.lanes.length && !lane) continue;
		const left = Math.max(0, edge.left);
		const span = Math.min(width, edge.right) - left;
		const height = common || (lane ? 0 : strip.height);
		ctx.globalAlpha = style.opacity;
		if (height) ctx.fillRect(left, top, span, height);
		if (lane) ctx.fillRect(left, top + lane.top, span, lane.height);

		// 起点离屏时只裁剪底色，不能在视窗左边界补一条起始线
		if (edge.left < 0) continue;
		const px = Math.min(width - .5, Math.floor(edge.left) + .5);
		ctx.globalAlpha = 1;
		ctx.beginPath();
		if (height) {
			ctx.moveTo(px, top);
			ctx.lineTo(px, top + height);
		}
		if (lane) {
			ctx.moveTo(px, top + lane.top);
			ctx.lineTo(px, top + lane.top + lane.height);
		}
		ctx.stroke();
	}
	ctx.restore();

	/**
	 * 在同一刻度内画阶梯，每次跃升只对应当前桶内已确认的用量
	 * @param y 子行的画布顶部位置
	 * @param h 子行高度
	 */
	function cumulative(y: number, h: number) {
		let previous = usage.base?.total;
		let peak = previous ?? 0;
		let recorded = previous !== undefined;
		for (const point of usage.steps) {
			if (point.at > hi) break;
			if (point.total === undefined) continue;
			recorded = true;
			peak = Math.max(peak, point.total);
			if (point.at < lo) previous = point.total;
		}

		/**
		 * 累计读数使用单独的满量程，起点和终点分别保留边距
		 * @param value 已消耗的 Token 总数
		 */
		const level = (value: number) => y + h - 4 - (h - 8) * value / Math.max(1, peak);
		if (!recorded) {
			ctx.fillStyle = colors.dim;
			ctx.fillText(w(usage.separateMissing ? "tokenNoBreakdown" : usage.coverage.partial ? "tokenPartial" : "tokenMissing"), 6, y + h / 2);
			return;
		}
		if (previous === undefined && !usage.coverage.partial && !usage.coverage.untimed &&
			!usage.steps[0]?.restart && usage.steps[0]?.total !== undefined) previous = 0;
		ctx.beginPath();
		if (previous !== undefined) ctx.moveTo(0, level(previous));
		let last = 0;
		ctx.fillStyle = ctx.strokeStyle = colors.file;
		ctx.lineWidth = 1.6;
		for (const point of usage.steps) {
			if (point.at < lo) continue;
			if (point.at > hi) break;
			const px = Math.max(0, x(point.at));
			if (previous !== undefined) {
				ctx.lineTo(px, level(previous));
				ctx.globalAlpha = .09;
				ctx.fillRect(last, level(previous), px - last, y + h - level(previous));
				ctx.globalAlpha = 1;
			}
			if (point.total !== undefined) {
				if (point.restart || previous === undefined) ctx.moveTo(px, level(point.total));
				else ctx.lineTo(px, level(point.total));
				if (point.restart && h >= 36) ctx.fillText(w("tokenRestart"), px + 3, y + 9);
			}
			last = px;
			previous = point.total;
		}
		if (previous !== undefined) {
			ctx.lineTo(width, level(previous));
			ctx.globalAlpha = .09;
			ctx.fillRect(last, level(previous), width - last, y + h - level(previous));
			ctx.globalAlpha = 1;
		}
		ctx.stroke();
		if (h >= 34 && width > 150 && previous !== undefined) {
			const amount = formatTokens(previous);
			const cy = level(previous);
			ctx.fillText(amount, width - ctx.measureText(amount).width - 5, cy + (cy - y > 17 ? -9 : 10));
		}
	}

	/**
	 * 分段绘制独立线程的占用，实线代表实测，虚线代表估算
	 * @param lane 当前线程的占用点
	 * @param y 子行的画布顶部位置
	 * @param h 子行高度
	 */
	function context(lane: IContextLane, y: number, h: number) {
		const { samples } = lane;
		const endpoints = edges.filter(edge => edge.stream === lane.stream && (edge.before !== undefined || edge.after !== undefined));
		if (!samples.length && !endpoints.length) {
			ctx.fillStyle = colors.dim;
			ctx.fillText(w("tokenMissing"), 6, y + h / 2);
			return;
		}

		// 低占用时放大实际读数，容量只标数字，避免把上限画在截断后的图顶
		let maximum = 1, capacity = 0;
		for (const point of samples) {
			maximum = Math.max(maximum, point.value);
			capacity = Math.max(capacity, point.limit ?? 0);
		}
		// Claude 等来源只把压缩后占用写入采样，压缩前实测也必须进入同一纵轴
		for (const edge of endpoints) maximum = Math.max(maximum, edge.before ?? 0, edge.after ?? 0);
		const tight = capacity > maximum * 2.5;
		const peak = tight ? maximum * 1.1 : Math.max(maximum, capacity);
		const pad = h >= 54 || tight && h >= 32 ? 13 : 5;

		/**
		 * 以本行已知窗口上限及采样峰值计算纵坐标
		 * @param value 占用或窗口容量
		 */
		const level = (value: number) => y + h - 5 - (h - pad - 5) * value / peak;
		const ink = lane.child ? colors.agent : colors.command;
		const breaks = usage.marks.filter(mark => mark.compaction?.stream === lane.stream && (mark.compaction.count ?? 1) === 1);
		let boundary = 0;
		let textEdge = 0, limitEdge = 0;
		ctx.lineJoin = "round";
		for (let i = 0; i < samples.length; i++) {
			const first = samples[i]!;
			if (first.at > hi) break;
			if (first.at < lo && samples[i + 1] && samples[i + 1]!.at < lo) continue;

			// 在压缩、断档、容量变化处断开，同一段内所有阶梯共享虚线节奏
			while (boundary < breaks.length && breaks[boundary]!.start <= first.at) boundary++;
			const cutoff = breaks[boundary]?.start ?? Infinity;
			const estimated = first.quality === "estimated";
			const start = Math.max(0, x(first.at));
			const begin = i;
			let last = first;
			let end = start;
			let before: number | undefined;
			ctx.beginPath();
			ctx.moveTo(start, level(first.value));
			while (true) {
				const next = samples[i + 1];
				// 仅把同一流紧邻的末次采样接到已实测的区间起点，不向读数序列插入合成采样
				if ((!next || next.at >= cutoff) && cutoff <= hi && cutoff >= lo &&
					(boundary === 0 || breaks[boundary - 1]!.end <= last.at)) {
					const edge = endpoints.find(item => item.interval && item.start === cutoff);
					if (edge?.before !== undefined) {
						end = edge.left;
						before = edge.before;
						break;
					}
				}
				if (!next) {
					// 只有实测窗口可延续到视窗末端，估算止于最后一次采样
					if (!estimated) end = x(Math.min(hi, cutoff));
					break;
				}
				if (next.breakBefore || next.limit !== first.limit || next.at >= cutoff) break;
				end = Math.min(width, x(next.at));
				if (next.at > hi || next.quality !== first.quality) break;
				ctx.lineTo(end, level(last.value));
				ctx.lineTo(end, level(next.value));
				last = next;
				i++;
			}

			// 先描边再向基线闭合整段填色，避免逐格填充留下竖缝
			ctx.fillStyle = ctx.strokeStyle = ink;
			if (end > start) {
				ctx.lineTo(end, level(last.value));
				if (before !== undefined) ctx.lineTo(end, level(before));
				ctx.lineWidth = 1.5;
				if (estimated) ctx.setLineDash([5, 3]);
				ctx.stroke();
				ctx.setLineDash([]);
				ctx.lineTo(end, y + h);
				ctx.lineTo(start, y + h);
				ctx.globalAlpha = .1;
				ctx.fill();
				ctx.globalAlpha = 1;
			} else if (last.at >= lo) {
				// 不足以连线的孤立读数只画短刻度，不能把视窗前的时刻挪到左端
				ctx.fillRect(start - 2.5, level(last.value) - 1, 5, 2);
			}

			// 容量参考线与占用共用断点，密集切换窗口时为标签预留间距
			const limit = first.limit;
			if (limit && limit <= peak && end > start) {
				ctx.strokeStyle = colors.dim;
				ctx.setLineDash([3, 4]);
				ctx.lineWidth = .7;
				ctx.beginPath();
				ctx.moveTo(start, level(limit));
				ctx.lineTo(end, level(limit));
				ctx.stroke();
				ctx.setLineDash([]);
			}
			if (limit && pad > 5 && start >= limitEdge && (start === 0 || limit !== samples[begin - 1]?.limit)) {
				const amount = tr("web.tokenLimit", "上限 {n}", "Limit {n}", { n: formatTokens(limit) });
				const edge = start + 4 + ctx.measureText(amount).width;
				if (edge < width && !endpoints.some(point => point.left <= edge && point.right >= start)) {
					ctx.fillStyle = colors.dim;
					ctx.fillText(amount, start + 4, y + 7);
					limitEdge = edge + 8;
				}
			}

			// 只标注真实段首和段尾，窄段优先保留末值，逐次读数由悬停和键盘提供
			if (h < 30 || last.at < lo) continue;
			ctx.fillStyle = ink;

			/**
			 * 检查文字覆盖宽度内的所有阶梯，把读数放在曲线与上限之间或曲线下方
			 * @param text 含估算标识的短读数
			 * @param left 文字左端的像素位置
			 * @param size 文字实际宽度，单位为像素
			 * @param value 段首或段尾的实际占用量
			 */
			function caption(text: string, left: number, size: number, value: number) {
				// 为压缩实测端点让出空间，避免同一读数又被普通采样标签遮住
				if (endpoints.some(point => left < point.right + 50 && left + size > point.left - 50)) return;
				let high = level(value), low = high;
				for (let j = begin; j <= i; j++) {
					const point = samples[j]!;
					if (x(point.at) > left + size + 2) break;
					if (j < i && x(samples[j + 1]!.at) < left - 2) continue;
					const cy = level(point.value);
					high = Math.min(high, cy);
					low = Math.max(low, cy);
				}

				// 孤立刻度可直接在右侧标数，空间不足时不让文字压住相邻轨道
				const above = high - y - (limit && (limit <= peak || pad > 5) ? pad : 0);
				const below = y + h - low;
				if (start === end) ctx.fillText(text, left, Math.max(y + (left < limitEdge ? 21 : 8), Math.min(y + h - 8, high)));
				else if (above >= 16 && above >= below) ctx.fillText(text, left, high - Math.min(10, above / 2));
				else if (below >= 16) ctx.fillText(text, left, low + Math.min(10, below / 2));
				else return;
				textEdge = left + size + 14;
			}

			const final = contextValue(last.value, estimated);
			const size = ctx.measureText(final).width;
			const px = x(last.at);
			const left = px - size - 5;
			if (first.at >= lo && start >= textEdge && first.value !== last.value) {
				const initial = contextValue(first.value, estimated);
				const span = ctx.measureText(initial).width;
				if (start + span + 20 < left) caption(initial, start + 4, span, first.value);
			}
			const place = left >= Math.max(start, textEdge) ? left : px + 6;
			const nextX = x(Math.min(hi, cutoff, samples[i + 1]?.at ?? hi));
			if (place >= textEdge && place + size + 3 <= nextX) caption(final, place, size, last.value);
		}

		// 不在估算值或缺失的一侧补高度，单点的右端始终锚定唯一记录时刻
		let occupied = 0;
		for (const [index, edge] of endpoints.entries()) {
			const { before, after, left, right, change } = edge;
			if (change && right > left) {
				const a = level(change.before), b = level(change.after);
				const from = Math.max(0, left), to = Math.min(width, right);
				const slope = (b - a) / (right - left);

				// 先按原始斜率裁切再绘制，极端倍率也不会从屏幕边缘重算落差
				ctx.strokeStyle = heat;
				ctx.lineWidth = style.lineWidth;
				ctx.setLineDash(style.dash);
				ctx.lineDashOffset = (from - left) * Math.hypot(1, slope) % (style.dash[0]! + style.dash[1]!);
				ctx.beginPath();
				ctx.moveTo(from, a + (from - left) * slope);
				ctx.lineTo(to, b - (right - to) * slope);
				ctx.stroke();
				ctx.lineDashOffset = 0;
				ctx.setLineDash([]);
			}

			// 端点使用短刻度，文字优先放在连线外侧，离屏端点不挪到视窗边界
			for (const prior of [true, false]) {
				const value = prior ? before : after;
				const px = prior ? left : right;
				if (value === undefined || px < 0 || px > width) continue;
				const cy = level(value);
				ctx.fillStyle = heat;
				ctx.fillRect(px - 2, cy - .75, 4, 1.5);
				if (h < 30) continue;
				const text = formatTokens(value);
				const size = ctx.measureText(text).width;
				const at = prior ? px - size - 7 : px + 7;
				const until = prior ? left : endpoints[index + 1]?.left ?? width;
				if (at < occupied || at + size + 3 > Math.min(until, width)) continue;
				ctx.fillStyle = ink;
				ctx.fillText(text, at, cy + (cy < y + h / 2 ? 10 : -10));
				occupied = at + size + 8;
			}
		}
	}

	/**
	 * 分配不重叠的标记和点击区域，紧凑状态保留数量和压缩阶段
	 * @param y 子行的画布顶部位置
	 * @param h 子行高度
	 */
	function flags(y: number, h: number) {
		ctx.font = '11px "Segoe UI","Microsoft YaHei UI",sans-serif';
		let edge = 0;
		for (const [i, group] of groups.entries()) {
			const entry = group.items[0]!;
			const mark = entry.compaction!;
			const selected = group.items.some(item => item.id === scene.selected);
			const multiple = group.count > 1;
			const short = multiple ? "×" + group.count : compactionLabel(mark, true);
			const title = multiple ? compactionCount(group.count) : (entry.label ?? "") + " " + short;
			const end = Math.min(width, (groups[i + 1]?.x ?? width + 11) - 11);
			const space = end - edge;
			const change = compactionGeometry(mark)?.change;
			const prefix = multiple ? "≡ " : !change ? "◆ " : change.before > change.after ? "↘ " : change.before < change.after ? "↗ " : "→ ";
			const text = [prefix + title, prefix + short, multiple ? short : prefix.trim()].find(t => ctx.measureText(t).width + 9 <= space) ?? prefix;
			const size = Math.min(width, Math.max(17, Math.ceil(ctx.measureText(text).width) + 9));
			const left = Math.max(0, Math.min(end - size, Math.max(edge, group.x - 8)));
			const color = multiple ? colors.active : entry.child ? colors.agent : colors.command;
			ctx.fillStyle = selected ? color : colors.bg;
			ctx.strokeStyle = color;
			ctx.lineWidth = selected ? 1.5 : 1;
			ctx.beginPath();
			ctx.roundRect(left + .5, y + 1.5, size - 1, h - 3, 3);
			ctx.fill();
			ctx.stroke();
			ctx.fillStyle = selected ? colors.bg : color;
			ctx.fillText(text, left + 4, y + h / 2);
			edge = left + size + 2;
			targets.push({ top: y, bottom: y + h, left, right: left + size, track, entry,
				compactions: group.items, detail: multiple ? compactionCount(group.count) : undefined });
		}
	}

	for (const part of parts) {
		const y = top + part.top;
		if (y + part.height <= scene.ruler || y >= ctx.canvas.clientHeight) continue;
		ctx.save();
		ctx.beginPath();
		ctx.rect(0, y, width, part.height);
		ctx.clip();
		ctx.font = '11px Consolas,"Microsoft YaHei UI",monospace';
		ctx.fillStyle = colors.grid;
		ctx.fillRect(0, y, width, 1);
		if (part.lane) context(part.lane, y, part.height);
		else if (part.kind === "cumulative") cumulative(y, part.height);
		else flags(y, part.height);
		ctx.restore();
	}
}
