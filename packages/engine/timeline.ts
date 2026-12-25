import type { IRow, IRowEndpoint } from "./protocol.js";

/** 真实时钟下的一条可见区间，单端证据的起止相等 */
export interface ITimeMark {
	/** 原始时钟标识 */
	clock: string;

	/** 真实起点或唯一时点，单位为毫秒 */
	start: number;

	/** 真实终点或唯一时点，单位为毫秒 */
	end: number;

	/** 对应的事实，展示原始载体时省略 */
	endpoint?: IRowEndpoint;
}

/**
 * 为索引和可视化生成相同的真实坐标，不从上报耗时反推任何时点
 * @param row 同时携带载体时钟和各自端点时钟的列表摘要
 */
export function timeMarks(row: IRow): ITimeMark[] {
	const marks: ITimeMark[] = [];
	for (const endpoint of row.endpoints ?? []) {
		const { role, start, end, at, durationMs } = endpoint;

		// 只有同一尝试的同钟有序起止可以构成执行条，异钟或逆序时逐端保留
		if (role === "execution" && (start || end)) {
			if (start && end && start.clock === end.clock && start.ms <= end.ms) {
				marks.push({ clock: start.clock, start: start.ms, end: end.ms, endpoint });
			} else {
				for (const time of [start, end]) if (time) marks.push({ clock: time.clock, start: time.ms, end: time.ms, endpoint });
			}
			continue;
		}

		// 仅以已确认响应跨度延展请求，观察者报告的一次时点不能成为执行跨度
		if (!at) continue;
		const span = role === "invocation" && !endpoint.conflict && durationMs !== undefined && durationMs >= 0 ? durationMs : 0;
		marks.push({ clock: at.clock, start: at.ms, end: at.ms + span, endpoint });
	}

	// 卡片自身的起止属于载体，缺少事实时间时也保留可定位的原始记录
	const stamp = row.start ?? row.end;
	const clock = row.clock ?? "unix";
	if (stamp !== undefined && !marks.some(mark => mark.clock === clock && mark.start === stamp) &&
		(!marks.length || row.endpoints?.some(endpoint => endpoint.role === "observation"))) {
		marks.push({ clock, start: stamp, end: Math.max(stamp, row.end ?? stamp) });
	}
	return marks;
}
