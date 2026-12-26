import { useEffect, useState } from "react";
import type { IOverview, ITimelinePage } from "../../packages/engine/protocol.ts";
import type { ICompactionMark, ITokenSeries } from "../../packages/engine/token-protocol.ts";
import { pluginText, w } from "./messages.ts";
import { number, tr } from "./i18n.ts";
import { api } from "./model.ts";
import { Dialog } from "./display.tsx";
import { compactionGeometry } from "./compaction-geometry.ts";
import { formatTime } from "./flame/format.ts";
import { compactionCount, compactionLabel, usageSteps } from "./flame/usage.ts";
import type { IContextLane, IUsageTrack } from "./flame/contract.ts";

/**
 * 将参与者范围与本地对照分别投影，不能因观察子代理而改变累计序列
 * @param series 可见范围内独立于活动采样的指标
 * @param actors 快照中的执行者目录
 * @param stream 用户明确查看的上下文
 * @param compare 是否同时查看主助手与指定子代理
 * @param filtered 是否按参与者限定范围
 */
export function projectUsage(series: ITokenSeries | undefined, actors: IOverview["actors"],
	stream: string | undefined, compare: boolean, filtered: boolean): IUsageTrack | undefined {
	if (!series) return;
	const { coverage, base, buckets, contexts, compactions } = series;
	const hasUsage = series.hasUsage || buckets.length > 0 || base.total !== undefined;
	const separateMissing = filtered && !hasUsage && coverage.unattributed;
	// 即使来源没有单独上报占用采样，压缩活动本身的实测端点也可独立显示
	const hasContext = series.hasContext || contexts.length > 0 || compactions.some(mark => {
		const geometry = compactionGeometry(mark);
		return geometry?.before !== undefined || geometry?.after !== undefined;
	});
	if (!hasUsage && !separateMissing && !hasContext && !series.hasCompaction && !compactions.length && !coverage.untimed && !coverage.partial) return;

	// 同名代理也保留可区分的序号，执行流标识仅用作内部定位键
	const names = new Map(actors.map(actor => [actor.id, pluginText(actor.name, actor.nameMessage)]));
	let child = 0;
	const streams: IContextLane[] = series.streams.map(item => {
		const label = item.actor && names.get(item.actor);
		const suffix = label && label !== w("subagent") ? " · " + label : "";
		const name = item.child ? w("subagent") + " " + number(++child) + suffix : w("mainAssistant");
		return { ...item, name, samples: [] };
	});
	const byId = new Map(streams.map(item => [item.stream, item]));
	for (const point of contexts) byId.get(point.stream)?.samples.push(point);

	// 主助手与子代理不能共用纵向容量，只有对照模式并且存在第二个窗口时才分行
	const main = streams.find(item => !item.child);
	const current = stream && byId.get(stream) || main || streams[0];
	const other = current?.child ? current : streams.find(item => item.child);
	const lanes = !hasContext || !current ? [] : compare && main && other ? [main, other] : [current];
	const marks = compactions.map(mark => {
		const owner = byId.get(mark.stream)?.name ?? w(mark.child ? "subagent" : "mainAssistant");
		const title = mark.count && mark.count > 1 ? compactionCount(mark.count) : owner + " · " + compactionLabel(mark, false);
		return { id: mark.entity, start: mark.start, end: mark.end, title, label: owner, child: mark.child, compaction: mark };
	});
	return { streams, lanes, marks, coverage, separateMissing, steps: usageSteps(series), hasMarks: !!series.hasCompaction || marks.length > 0,
		base: hasUsage || separateMissing || coverage.partial || coverage.untimed ? base : undefined };
}

/** 同刻压缩候选的分页选择器参数 */
interface ICompactionPicker {
	/** 命中区域包含的压缩记录及聚合标记 */
	marks: ICompactionMark[];

	/** 快照、时钟与参与者选择 */
	params: Record<string, string>;

	/** 全域起点，用于显示相对时刻 */
	start: number;

	/** 当前范围内可供选择的线程 */
	streams: IContextLane[];

	/** 选取一条真实记录，定位到活动与详情 */
	onPick: (mark: ICompactionMark) => void;

	/** 取消选择 */
	onClose: () => void;
}

/**
 * 逐页读取压缩标记中未随首屏返回的候选，允许选中活动页外的记录
 * @param props 聚合标记与定位回调
 */
export function CompactionPicker({ marks, params, start, streams, onPick, onClose }: ICompactionPicker) {
	const [rows, setRows] = useState<ICompactionMark[]>([]);
	const [failed, setFailed] = useState(false);
	const [limit, setLimit] = useState(80);
	const count = marks.reduce((total, item) => total + (item.count ?? 1), 0);

	useEffect(() => {
		if (failed || rows.length >= Math.min(limit, count)) return;
		const controller = new AbortController();
		const { signal } = controller;

		/** 按压缩起点和裁切边界复查每组，首屏已返回的单条记录直接沿用 */
		async function load() {
			// 加载下一页时沿用已显示的记录，跨过已读完的组并从组内偏移继续
			const result = [...rows];
			let skip = rows.length;
			for (const item of marks) {
				if (result.length >= limit) break;
				const size = item.count ?? 1;
				if (skip >= size) {
					skip -= size;
					continue;
				}
				if (!item.count || item.count <= 1) {
					result.push(item);
					continue;
				}

				// 同一像素可以有多个分页，不能用代表活动替代未返回的其他候选
				let offset: number | undefined = skip;
				skip = 0;
				while (offset !== undefined && result.length < limit) {
					const response: ITimelinePage = await api("timeline", {
						...params, tokenView: "members", offset: String(offset), limit: String(Math.min(size - offset, limit - result.length)),
						start: String(item.firstStart ?? item.start), end: String(item.lastStart ?? item.end),
						...(item.overlapAt !== undefined && { overlapAt: String(item.overlapAt) })
					}, signal);
					if (signal.aborted) return;
					const page = response.tokens?.compactions;
					if (!page?.length) break;
					result.push(...page);
					offset = response.tokens?.nextOffset;
				}
			}
			setRows(result);
			if (result.length < Math.min(limit, count)) setFailed(true);
		}
		void load().catch(() => { if (!signal.aborted) setFailed(true); });
		return () => controller.abort();
	}, [marks, params, limit, count, rows, failed]);

	const sequence = params.clock === "sequence";
	return <Dialog title={tr("web.tokenPickCompaction", "选择压缩活动 · {n}", "Select compaction · {n}", { n: count })} onClose={onClose}>
		<div className="scroll">
			{rows.map(item => <button className="stretch" key={item.entity} onClick={() => onPick(item)}>
				<small>{formatTime(sequence ? item.start : item.start - start, sequence)}</small>
				<small className={"output-key" + (item.child ? " child" : "")}>
					{streams.find(s => s.stream === item.stream)?.name ?? w(item.child ? "subagent" : "mainAssistant")}
				</small>
				{compactionLabel(item, false)}
			</button>)}
			{failed ? <p>{w("timelineUnavailableReloadTheWorkbench")}</p> : rows.length < Math.min(count, limit) ? <p>{w("loading")}</p> :
				limit < count && <button onClick={() => setLimit(limit + 80)}>{w("showMore")}</button>}
		</div>
	</Dialog>;
}
