import { isTokenMetric, type IFlameData, type IFlameEntry, type IFlameTrack, type TFlameInterval } from "./contract.ts";

/** 同层互不重叠的区间，超出普通轨道层数的候选共享一段 */
export interface ISpan {
	/** 选作标签和着色依据的活动 */
	entry: IFlameEntry;

	/** 区间左端，包含被合并的候选 */
	start: number;

	/** 区间右端，包含被合并的候选 */
	end: number;

	/** 密集区间内的全部原始活动，单条时省略 */
	members?: IFlameEntry[];
}

/** 时间轴布局索引，按同一份快照复用 */
export interface IRowLayout {
	/** 来自工作台的有序轨道 */
	track: IFlameTrack;

	/** 按开始时间排列的非重叠层 */
	lanes: ISpan[][];

	/** 紧凑代理轨中按重叠区间合并的派发 */
	groups: ISpan[];

	/** 是否有失败或被拒绝的调用 */
	error: boolean;

	/** 普通计量轨道的全局最大值 */
	peak: number;
}

/** 反向定位的目标，嵌套子调用使用所属派发的行 */
export interface ILocation {
	/** 选中或标记的真实活动 */
	entry: IFlameEntry;

	/** 所在的顶层活动 */
	root: IFlameEntry;

	/** 轨道布局 */
	row: IRowLayout;

	/** 展开后的层号，从零开始 */
	level: number;
}

/**
 * 判定调用或子调用是否需要异常提示
 * @param entry 当前活动
 */
export function failed(entry: IFlameEntry): boolean {
	return entry.outcome === "failed" || entry.outcome === "denied" || entry.outcome === "conflict" ||
		(entry.result && failed(entry.result)) || !!entry.children?.some(failed);
}

/**
 * 建立各轨道的布局和反向索引，选择和视窗变化不重建索引
 * @param data 工作台在当前时钟下提供的轨道摘要
 */
export function layout(data: IFlameData) {
	const locations = new Map<string, ILocation>();
	const rows: IRowLayout[] = [];
	const order: IFlameEntry[] = [];

	for (const track of data.tracks) {
		if (!track.entries.length && !track.usage) continue;
		const row: IRowLayout = { track, lanes: [], groups: [], peak: 1, error: false };
		rows.push(row);
		const agents = track.visual === "agent";
		const tokens = isTokenMetric(track.visual) || !!track.usage;

		/**
		 * 将子调用绑定到派发所在层，重复出现在计量轨和事件轨时优先使用专用轨
		 * @param entry 当前可选活动
		 * @param root 参与顶层分行的原始活动
		 * @param level 当前层号，从零开始
		 */
		function remember(entry: IFlameEntry, root: IFlameEntry, level: number) {
			if (!locations.has(entry.id) || track.visual && !locations.get(entry.id)?.row.track.visual) {
				if (!locations.has(entry.id)) order.push(entry);
				locations.set(entry.id, { entry, root, row, level });
			}

			// 末端点与调用共用轨道和层号，键盘导航、游标和书签仍指向各自的真实时刻
			for (const marker of entry.markers ?? []) remember(marker, root, level);
			if (entry.result) remember(entry.result, root, level);
			for (const child of entry.children ?? []) remember(child, root, level);
		}

		for (const entry of track.entries) {
			const { start, end } = entry;
			const error = failed(entry);
			row.error ||= error;
			row.peak = Math.max(row.peak, entry.value ?? 0);
			let level = 0;

			if (agents) {
				// 连通的并行区间共享紧凑父条，展开后每个派发独占一行
				const last = row.groups.at(-1);
				if (last && (last.end > start || last.start === start)) {
					const members = last.members ??= [last.entry];
					level = members.length;
					members.push(entry);
					last.end = Math.max(end, last.end);
				} else row.groups.push({ entry, start, end });
			} else if (!tokens) {
				// 同时刻的点也要分层，半开区间首尾相接时则可以复用同一行
				while (level < 7) {
					const prev = row.lanes[level]?.at(-1);
					if (!prev || prev.end <= start && prev.start !== start) break;
					level++;
				}
			}

			remember(entry, entry, level);
			const lane = row.lanes[level] ??= [];
			const last = lane.at(-1);
			if (!tokens && !agents && last && (last.end > start || last.start === start)) {
				// 第八层保留全部候选，避免数万条同刻活动撑高页面
				(last.members ??= [last.entry]).push(entry);
				last.end = Math.max(last.end, end);
				if (error) last.entry = entry;
			} else lane.push({ entry, start, end });
		}
		// 压缩标记与增量使用不同的纵向命中区，采样点不占键盘导航位置
		if (track.usage) {
			row.lanes[0] ??= [];
			for (const mark of track.usage.marks) remember(mark, mark, 0);
		}
	}
	return { rows, locations, order };
}

/**
 * 二分定位第一个右端不早于窗口起点的区间
 * @param spans 按右端递增排列的同层区间
 * @param start 可见区间左端
 */
export function firstVisible(spans: ISpan[], start: number) {
	let lo = 0, hi = spans.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (spans[mid]!.end < start) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * 计算下一档易读的刻度间隔，顺序轴使用整数
 * @param size 期望的最小间隔，单位为毫秒或活动序号
 * @param sequence 是否使用顺序轴
 */
export function step(size: number, sequence: boolean) {
	const unit = Math.pow(10, Math.floor(Math.log10(Math.max(size, .001))));
	const value = unit * (size <= unit ? 1 : size <= 2 * unit ? 2 : size <= 5 * unit ? 5 : 10);
	return Math.max(sequence ? 1 : .001, value);
}

/** 同一统计区间的用量，仅记录读数下标以便按需取回候选 */
export interface IBucket {
	/** 区间起点，取自同一时钟 */
	start: number;

	/** 区间右边界，最后一个区间包含会话末端 */
	end: number;

	/** 第一条读数在原轨中的下标，从零开始 */
	first: number;

	/** 区间内读数数量 */
	count: number;

	/** 主助手在当前指标下的 Token 总数 */
	main: number;

	/** 子代理在当前指标下的 Token 总数 */
	child: number;
}

/**
 * 将同一时钟同一指标的逐次用量按固定边界汇总，平移时复用，空区间不产生读数
 * @param entries 以响应时刻排序的已去重增量
 * @param full 当前时钟的完整边界
 * @param size 统计区间宽度，单位为毫秒或活动序号
 * @param sequence 是否按离散序号分桶，末项独占最后一个编号
 */
export function buckets(entries: IFlameEntry[], full: TFlameInterval, size: number, sequence = false) {
	const result: IBucket[] = [];
	const last = Math.max(0, Math.ceil((full[1] - full[0] + Number(sequence)) / size) - 1);
	let index = -1, peak = 1;
	for (const [i, e] of entries.entries()) {
		// 正好落在分界点的响应只计入右区间，最后一条不能落到画布之外
		const next = Math.max(0, Math.min(last, Math.floor((e.start - full[0]) / size)));
		if (next !== index) {
			index = next;
			const start = full[0] + index * size;
			result.push({ start, end: Math.min(start + size, full[1]), first: i, count: 0, main: 0, child: 0 });
		}
		const group = result.at(-1)!;
		group.count++;
		if (e.child) group.child += e.value ?? 0;
		else group.main += e.value ?? 0;
		peak = Math.max(peak, group.main + group.child);
	}
	return { result, peak, size };
}
