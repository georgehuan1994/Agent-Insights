import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ToggleGroup } from "radix-ui";
import { ArrowRight, fileIcon, Search, X } from "./icons.ts";
import type { IContributions, IDiagnostic, IMeasurement, IRevision } from "@agent-insights/sdk";
import type { IRow } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, IconButton, ROW_HEIGHT, time, Summary } from "./display.tsx";
import { activityLabel, activityTitle, failuresIn } from "./conversation.ts";
import { diff, Evidence, Patch } from "./inspector.tsx";
import { api, move, select, useApp, type TInterval, type ILoaded } from "./model.ts";
import type { IAxis } from "./timeline.tsx";

/** 共享分析视图所需的只读信息 */
export interface IView {
	/** 整体索引 */
	data: ILoaded;

	/** 当前过滤结果 */
	rows: IRow[];

	/** 插件视图声明 */
	extensions?: IContributions;

	/** 活动时钟 */
	axis: IAxis;
}

/**
 * 独立读取单一文件版本，选择切换时丢弃过期数据
 * @param snapshot 版本所属快照
 * @param id 版本键
 */
function useRevision(snapshot: string, id?: string) {
	const [result, setResult] = useState<[string, string, IRevision | string]>();
	useEffect(() => {
		if (!id) return;
		const c = new AbortController();
		void api<IRevision>("revision", { snapshot, id }, c.signal).then(data => {
			if (!c.signal.aborted) setResult([snapshot, id, data]);
		}).catch(e => {
			if (!c.signal.aborted) setResult([snapshot, id, (e as Error).message]);
		});
		return () => c.abort();
	}, [snapshot, id]);

	// 切换版本的首帧也要排除上一份正文和错误消息
	return result?.[0] === snapshot && result[1] === id ? result[2] : undefined;
}

/**
 * 以文件身份分组，按保存版本展示历史，避免补入本机目录的现状
 * @param props 已选分析范围和文件清单
 */
export function Files({ data, rows }: IView) {
	const at = useApp(s => s.at);
	const [baseline, setBaseline] = useState("");
	const [mode, setMode] = useState("差异");
	const [query, setQuery] = useState("");
	const { artifacts, revisions } = data.info;

	// 范围外的活动仅在从检查器或关联面板明确定位时临时展示
	const subjects = useMemo(() => new Set(rows.map(r => r.id)), [rows]);
	const versions = useMemo(() => {
		const map = new Map<string, typeof revisions>();
		for (const v of revisions) {
			if (!subjects.has(v.entity) && !(at.reveal && v.entity === at.selected)) continue;
			if (!map.has(v.artifact)) map.set(v.artifact, []);
			map.get(v.artifact)!.push(v);
		}
		return map;
	}, [revisions, subjects, at.selected, at.reveal]);

	// 文件可以只被读取而没有版本，按确认过的读取关系独立索引，避免将读操作解释成差异
	const reads = useMemo(() => {
		const map = new Map<string, IRow[]>();
		for (const relation of data.info.relations) {
			if (relation.kind !== "reads" || relation.confidence !== "confirmed") continue;
			const row = data.byId.get(relation.from);
			if (!row || !subjects.has(row.id) && !(at.reveal && row.id === at.selected)) continue;
			if (!map.has(relation.to)) map.set(relation.to, []);
			map.get(relation.to)!.push(row);
		}
		return map;
	}, [data, subjects, at.selected, at.reveal]);

	// 路径筛选同时约束文件列表、版本历史和正文，输入时不改写事件选择
	const files = useMemo(() => artifacts.filter(f => versions.has(f.id) || reads.has(f.id) || rows.length === data.rows.length),
		[artifacts, versions, reads, rows.length, data.rows.length]);
	const filter = query.trim().toLowerCase();
	const matches = useMemo(() => filter ? files.filter(f => f.path.toLowerCase().includes(filter)) : files, [files, filter]);
	const selected = revisions.find(v => v.entity === at.selected && (!at.version || v.id === at.version) && versions.get(v.artifact)?.includes(v));
	const selectedRead = matches.find(f => reads.get(f.id)?.some(r => r.id === at.selected));
	const file = matches.find(f => f.id === selected?.artifact) ?? selectedRead ?? matches.find(f => versions.has(f.id)) ?? matches[0];
	const peers = versions.get(file?.id ?? "") ?? [];
	const visits = reads.get(file?.id ?? "") ?? [];
	const active = selected && selected.artifact === file?.id ? selected : selectedRead ? undefined : peers[0];
	const compare = peers.find(v => v.id === baseline);

	// 保留文件路径的尾部，长目录和大量文件只渲染视窗附近的固定高度行
	const scroller = useRef<HTMLDivElement>(null);
	const getItemKey = useMemo(() => (index: number) => matches[index]!.id, [matches]);
	const virtual = useVirtualizer({
		count: matches.length, getScrollElement: () => scroller.current, estimateSize: () => ROW_HEIGHT,
		getItemKey, overscan: 6
	});
	const position = matches.findIndex(f => f.id === file?.id);
	useLayoutEffect(() => {
		if (position >= 0) virtual.scrollToIndex(position, { align: "auto" });
	}, [virtual, position, query]);

	const rev = useRevision(data.snap.id, active?.id);
	const base = useRevision(data.snap.id, mode === "差异" ? compare?.id : undefined);
	const target = typeof rev === "object" ? rev : undefined;
	const before = compare ? typeof base === "object" ? base.after : undefined : target?.before;
	const after = target?.after;
	const patch = compare ? undefined : target?.patch;

	// 宿主可能遮盖整个文件，占位符相同无法证明正文相同，也不能据此推断整份文件被删除
	const hidden = "〔内容已遮盖〕";
	const masked = mode === "修改前" ? target?.before === hidden : mode === "修改后" ? after === hidden :
		patch !== undefined ? patch === hidden : before === hidden || after === hidden;
	const text = useMemo(() => {
		if (masked) return;
		if (mode === "修改前") return target?.before;
		if (mode === "修改后") return after;

		// 单次修改优先使用来源保存的补丁，跨版本比较只取双方完整的修改后内容
		if (patch !== undefined) return patch;
		if (before !== undefined && after !== undefined) return diff(before, after);
	}, [target, mode, masked, patch, before, after]);

	if (!files.length) return <p className="empty">当前范围没有文件记录</p>;
	return <div className="files scroll" id="events">
		<div className="file-layout">
			<section className="file-sidebar" aria-label="文件列表">
				<div className="bar">
					<div className="input"><Search aria-hidden/>
						<input type="search" placeholder="筛选路径" aria-label="筛选路径" value={query} onChange={e => setQuery(e.target.value)}/>
						{query && <IconButton icon={X} label="清除路径筛选" onClick={() => setQuery("")}/>}
					</div>
					<small role="status">{query && matches.length + " / "}{files.length} 个文件</small>
				</div>
				<div className="filelist scroll" ref={scroller}>
					<div style={{ height: virtual.getTotalSize(), position: "relative" }}>
						{virtual.getVirtualItems().map(item => {
							const f = matches[item.index]!;
							const changes = versions.get(f.id) ?? [];
							const opened = reads.get(f.id);
							return <button key={item.key} className="stretch virtual" style={{ transform: "translateY(" + item.start + "px)" }}
								aria-pressed={file?.id === f.id} title={f.path} disabled={!changes.length && !opened} onClick={() => {
									const latest = changes.at(-1);
									setBaseline("");
									if (latest) select(latest.entity, true, { version: latest.id });
									else if (opened) select(opened[0]!.id, true, { panel: "详情" });
								}}>{fileIcon}<span className="path truncate"><bdi>{f.path}</bdi></span>
								{opened && <small>读取 {opened.length}</small>}
								{(!opened || changes.length > 0) && <small title={changes.length + " 个版本"}>{changes.length}</small>}
							</button>;
						})}
					</div>
				</div>
			</section>
			{!file ? <p className="empty">没有匹配的文件</p> : <section className="file-content" aria-label="文件版本">
				<h3 className="mono">{file.path}</h3>
				{visits.length > 0 && <div className="history" aria-label="读取记录">
					{visits.map(row => {
						const a = row.attributes;
						const start = a?.readStartLine, count = a?.readLineCount;
						return <button key={row.id} className="stretch" aria-pressed={row.id === at.selected}
							onClick={() => select(row.id, true, { panel: "详情" })}>
							<small className="mono">#{row.sequence}</small>读取文件
							{typeof start === "number" && <span>起始行 {start}</span>}
							{typeof count === "number" && <span>读取 {count} 行</span>}
							{typeof a?.totalLines === "number" && <span>文件共 {a.totalLines} 行</span>}
							<i/><small className="mono">{time(row)}</small>
						</button>;
					})}
				</div>}
				<div className="history">
					{peers.map((v, i) => {
						const row = data.byId.get(v.entity);
						return <button key={v.id} className="stretch" aria-pressed={v.id === active?.id} onClick={() => select(v.entity, true, { version: v.id })}>
							<small className="mono">v{i + 1}</small>
							<span className="truncate">{row && activityTitle(row)}{row?.actor && " · " + row.actor}</span><i/>
							{v.checkpoint !== undefined && <span className="tag truncate">检查点 {v.checkpoint}</span>}
							{v.active === false && <small>未生效</small>}
							<small className="mono">{row && time(row)}</small>
						</button>;
					})}
				</div>
				{active ? <>
					<div className="bar version-tools">
						<ToggleGroup.Root className="detail-mode row" type="single" aria-label="文件内容" value={mode}
							onValueChange={v => {if (v) setMode(v);}}>
							{["差异", "修改前", "修改后"].map(m => <ToggleGroup.Item key={m} value={m}>{m}</ToggleGroup.Item>)}
						</ToggleGroup.Root>
						<i/>
						{mode === "差异" && <select aria-label="比较文件版本" value={compare?.id ?? ""} onChange={e => setBaseline(e.target.value)}>
							<option value="">本次修改</option>{peers.map((v, i) => <option key={v.id} value={v.id}>对比 v{i + 1}</option>)}
						</select>}
						{text !== undefined && <CopyButton text={text} label={"复制文件" + mode}/>}
					</div>
					{typeof rev === "string" ? <p className="note">{rev}</p> : !target || compare && !base && mode === "差异" ? <p className="note">正在加载版本…</p> :
						masked ? <p className="note">{mode === "差异" ? "文件内容已遮盖，无法比较差异。可查看文件证据。" : "此版本的文件内容已遮盖。"}</p> :
						text !== undefined ? mode === "差异" ? <Patch text={text}/> : <pre>{text || "（空文件）"}</pre> :
						<p className="note">{compare && typeof base === "string" ? base : before !== undefined && after !== undefined ?
							"差异过大，请分别查看版本内容" : "未采集完整的版本内容，请查看修改描述和证据"}</p>}
					{target?.evidence?.map((ref, i) => <details key={i}><Summary>文件证据 {i + 1}</Summary><Evidence refData={ref}/></details>)}
					<button className="stretch locate-version" onClick={() => select(active.entity, true, { view: "事件", panel: "详情" })}>定位执行活动<i/><ArrowRight/></button>
				</> : visits.length > 0 ? <>
					<p className="note">读取记录未生成文件版本，读取范围和返回内容见活动详情。</p>
					<button className="stretch locate-version" onClick={() => select((visits.find(r => r.id === at.selected) ?? visits[0]!).id, true, { view: "事件", panel: "详情" })}>定位读取活动<i/><ArrowRight/></button>
				</> : <p className="empty">此文件没有可查看的历史版本</p>}
			</section>}
		</div>
	</div>;
}

/**
 * 同一时钟内分别计算自然跨度、活动区间并集及耗时之和
 * @param rows 所选活动
 * @param axis 当前时钟轴
 * @param range 框选范围
 * @param subjects 统计范围内的全部活动标识，分组统计时用来避免跨组重复计时
 */
export function measure(rows: IRow[], axis: IAxis, range?: TInterval, subjects?: ReadonlySet<string>) {
	const spans: TInterval[] = [];
	let included = subjects;
	let start = Infinity, end = -Infinity, known = 0, total = 0, timed = 0;
	for (const row of rows) {
		const point = axis.points.get(row.id);
		const value = elapsed(row);
		if (axis.name === "sequence" || !point) continue;
		const [a, b] = point;
		const lo = Math.max(a, range?.[0] ?? -Infinity);
		const hi = Math.min(b, range?.[1] ?? Infinity);
		if (lo > hi) continue;
		start = Math.min(start, lo); end = Math.max(end, hi); timed++;
		if (value === undefined) continue;

		// 工具提议和执行卡片同时命中时只累计一次，单独筛选提议时仍能查看其执行耗时
		const source = axis.timingSources.get(row.id);
		if (source) {
			included ??= new Set(rows.map(item => item.id));
			if (included.has(source)) continue;
		}

		// 全选与部分框选共用时间轴区间，工具自行报告的耗时可能不含调度或返回前的等待
		known++;
		total += hi - lo;
		if (b > a) spans.push([lo, hi]);
	}
	let last = -Infinity, active = 0;
	for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
		active += Math.max(0, hi - Math.max(lo, last)); last = Math.max(last, hi);
	}
	return { span: timed > 1 || end > start ? end - start : undefined, active: spans.length ? active : undefined, total: known ? total : undefined, known, timed };
}

/**
 * 保留指标口径、单位和覆盖范围边界，同一去重键采用最后一条更新
 * @param metrics 当前范围的读数
 * @param extensions 插件指标定义
 */
export function summarize(metrics: IMeasurement[], extensions?: IContributions) {
	const groups = new Map<string, Map<string, IMeasurement>>();
	for (const [i, m] of metrics.entries()) {
		const key = JSON.stringify([m.scope, m.metric, m.mode, m.unit]);
		if (!groups.has(key)) groups.set(key, new Map());
		const values = groups.get(key)!;
		const id = m.deduplicationKey === undefined ? "#" + i : "k" + m.deduplicationKey;
		values.delete(id);
		values.set(id, m);
	}
	return [...groups].map(([key, group]) => {
		const values = [...group.values()];
		const item = values.at(-1)!;
		// 同一指标在本地会话和 SDK 可能采用不同计量方式，名称可共用，聚合方式必须逐项匹配
		const definitions = extensions?.metrics?.filter(m => m.id === item.metric && m.unit === item.unit);
		const metric = definitions?.find(m => m.mode === item.mode);
		const rule = metric?.aggregation ?? (item.mode === "delta" ? "sum" : item.mode === "cumulative" ? "last" : "none");
		const value = rule === "sum" && item.mode === "delta" ? values.reduce((s, m) => s + m.value, 0) :
			rule === "last" ? item.value : rule === "max" ? values.reduce((s, m) => Math.max(s, m.value), -Infinity) : values.length === 1 ? item.value : undefined;
		return { key, values, item, title: metric?.title ?? definitions?.[0]?.title ?? item.metric, rule, value };
	});
}

/**
 * 呈现活动组成、计量和可反查的数据质量诊断
 * @param props 当前搜索结果与概览
 */
export function Stats({ rows, data, axis, extensions }: IView) {
	const range = useApp(s => s.at.range);
	const [field, setField] = useState("kind");
	const [limit, setLimit] = useState(100);
	const subjects = useMemo(() => new Set(rows.map(r => r.id)), [rows]);
	const counts = useMemo(() => measure(rows, axis, range, subjects), [rows, axis, range, subjects]);
	const groups = useMemo(() => {
		const groups = new Map<string, IRow[]>();
		const failed = new Set(failuresIn(rows).targets.map(row => row.id));
		for (const row of rows) {
			const key = field === "kind" ? row.kind : field === "actor" ? row.actor ?? "未知" : field === "model" ? String(row.attributes?.model ?? "未知") : row.title;
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key)!.push(row);
		}
		return [...groups].map(([name, items]) => ({
			name, items, total: measure(items, axis, range, subjects).total,
			abnormal: items.filter(r => failed.has(r.id)).length, success: items.filter(r => r.outcome === "success").length
		})).sort((a, b) => (b.total ?? 0) - (a.total ?? 0) || b.items.length - a.items.length);
	}, [rows, axis, range, field, subjects]);
	const metrics = useMemo(() => summarize(data.info.measurements.filter(m => subjects.has(m.subject)), extensions), [data, subjects, extensions]);
	// 同一响应可多次更新用量，普通信息按内容折叠，避免淹没需要核对的诊断
	const { diagnostics, notices } = useMemo(() => {
		const diagnostics: IDiagnostic[] = [];
		const notices = new Map<string, IDiagnostic[]>();
		for (const d of data.info.diagnostics) {
			if (d.entity && !subjects.has(d.entity)) continue;
			if (d.severity !== "info") diagnostics.push(d);
			else {
				if (!notices.has(d.message)) notices.set(d.message, []);
				notices.get(d.message)!.push(d);
			}
		}
		return { diagnostics, notices };
	}, [data, subjects]);
	const versions = data.info.revisions.filter(v => subjects.has(v.entity));
	const reads = data.info.relations.filter(r => r.kind === "reads" && r.confidence === "confirmed" && subjects.has(r.from));
	const files = new Set([...versions.map(v => v.artifact), ...reads.map(r => r.to)]);

	/**
	 * 提供诊断或同类提示的独立定位入口，保留候选对象和原始证据
	 * @param d 当前记录
	 * @param index 同一组中的下标，从 0 开始
	 */
	function diagnostic(d: IDiagnostic, index: number) {
		const row = d.entity ? data.byId.get(d.entity) : undefined;
		const label = d.severity === "info" && row ? "#" + row.sequence + " · " + activityTitle(row) : d.message;
		return <section key={index}>
			<button className="stretch" disabled={!d.entity} onClick={() => d.entity && select(d.entity, true, { view: "事件" })}>
				<span className={d.severity === "error" ? "failed" : d.severity === "warning" ? "warn" : ""}>{label}</span><i/>{d.entity && <ArrowRight/>}
			</button>
			{d.candidates?.map(c => <button key={c} disabled={!data.byId.has(c)} onClick={() => select(c, true, { view: "事件" })}>候选 · {data.byId.get(c)?.title ?? c}</button>)}
			{d.evidence?.map((ref, j) => <details key={j}><Summary>诊断依据</Summary><Evidence refData={ref}/></details>)}
		</section>;
	}

	// 累计耗时按最大分组归一化，只用于比较各组的相对耗时，不表示占全局时间的比例
	const longest = groups[0]?.total ?? 0;
	return <div className="scroll stats" id="events">
		<div className="bar"><b>{range ? "分析区间" : "当前范围"}</b><small>{rows.length.toLocaleString()} 项</small><i/>
			<small>{axis.name === "sequence" ? "顺序轴" : axis.name === "unix" ? "时间轴" : axis.name}</small></div>
		<div className="numbers">
			{[["经过时间", duration(counts.span)], ["区间并集", duration(counts.active)], ["累计耗时", duration(counts.total)], ["已知耗时", counts.known + " / " + rows.length]].map(([k, v]) => <div key={k}><small>{k}</small><b>{v}</b></div>)}
		</div>
		<p className="note">{axis.name === "sequence" ? "顺序轴不推算时间，切换到指定时钟可查看计时覆盖" :
			"当前时钟覆盖 " + counts.timed + " 项。累计耗时按时间轴起止计算，包含嵌套与并行区间。工具报告耗时见详情，共享计时仅计一次。"}</p>
		<div className="bar"><b>活动分布</b><i/><select aria-label="统计分组" value={field} onChange={e => setField(e.target.value)}>
			<option value="kind">类别</option><option value="actor">执行者</option><option value="title">名称</option><option value="model">模型</option></select>
		</div>
		<div className="summary"><span>分组</span><span>数量</span><span>成功</span><span title="同一次失败或拒绝只计一次，优先计入调用所在组">异常</span><span>累计耗时</span></div>
		{!groups.length && <p className="note">当前范围没有匹配的活动</p>}
		{groups.slice(0, limit).map(g => <details key={g.name}>
			<Summary className="summary">
				<span className="truncate" title={g.name}>{g.name}</span>
				<span>{g.items.length.toLocaleString()}</span>
				<span>{g.success.toLocaleString()}</span>
				<span className={g.abnormal ? "failed" : ""}>{g.abnormal.toLocaleString()}</span>
				<span className="timing">{longest > 0 && !!g.total && <span aria-hidden style={{ width: g.total / longest * 100 + "%" }}/>}{duration(g.total)}</span>
			</Summary>
			<Members rows={g.items} axis={axis} range={range} subjects={subjects}/>
		</details>)}
		{groups.length > limit && <button onClick={() => setLimit(limit + 100)}>更多分组 · 共 {groups.length} 项</button>}
		<h3>用量与读数 · {metrics.length}</h3>
		{metrics.slice(0, limit).map(({ key, values, title, item, value, rule }) => <details key={key}>
			<Summary><span className="truncate" title={title}>{title}</span><small>{item.mode} · {rule}</small><i/>
				<span className="mono">{value === undefined ? values.length + " 项" : value.toLocaleString() + " " + item.unit}</span>
			</Summary>
			<p className="note">范围 · {item.scope}</p>
			{values.slice(0, limit).map((v, i) => <button key={i} className="stretch" onClick={() => select(v.subject, true, { view: "事件" })}>
				<span className="truncate">{data.byId.get(v.subject)?.title}</span><i/>{v.value.toLocaleString()} {v.unit}<ArrowRight/></button>)}
			{values.length > limit && <button onClick={() => setLimit(limit + 100)}>更多读数 · 共 {values.length} 项</button>}
		</details>)}
		{metrics.length > limit && <button onClick={() => setLimit(limit + 100)}>更多指标 · 共 {metrics.length} 项</button>}
		<button className="stretch" onClick={() => move({ view: "文件" }, true)}>文件历史<i/>{files.size} 个文件 · {versions.length} 个版本{reads.length > 0 && " · " + reads.length + " 次读取"}<ArrowRight/></button>
		<h3>诊断 · {diagnostics.length}</h3>
		{diagnostics.slice(0, limit).map(diagnostic)}
		{diagnostics.length > limit && <button onClick={() => setLimit(limit + 100)}>更多诊断 · 共 {diagnostics.length} 项</button>}
		{notices.size > 0 && <h3>信息提示</h3>}
		{[...notices].map(([message, items]) => <details key={message}>
			<Summary><span className="truncate" title={message}>{message}</span><i/><small>{items.length.toLocaleString()} 条</small></Summary>
			{items.slice(0, limit).map(diagnostic)}
			{items.length > limit && <button onClick={() => setLimit(limit + 100)}>更多提示 · 共 {items.length} 条</button>}
		</details>)}
	</div>;
}

/**
 * 分批展示参与统计的活动，避免一次插入大量 DOM 节点
 * @param props 同组活动
 */
function Members({ rows, axis, range, subjects }: {
	/** 参与计算的对象 */
	rows: IRow[];

	/** 分配计时来源和区间的当前时钟 */
	axis: IAxis;

	/** 在当前时钟上框选的区间，缺省时展示全部 */
	range?: TInterval;

	/** 用于核对共享计时的全部命中项 */
	subjects: ReadonlySet<string>;
}) {
	const [limit, set] = useState(50);
	return <>{rows.slice(0, limit).map(r => {
		// 成员显示与分组相同的选区时长，已经记在执行卡片上的提议明确标注来源
		const source = axis.timingSources.get(r.id);
		const value = source && subjects.has(source) ? "与卡片共享" : duration(measure([r], axis, range, subjects).total);
		return <button key={r.id} className="stretch" title={activityLabel(r)} onClick={() => select(r.id, true, { view: "事件" })}>
			<small>#{r.sequence}</small><span className="truncate">{activityTitle(r)}</span><i/>{value}<ArrowRight/>
		</button>;
	})}{rows.length > limit && <button onClick={() => set(limit + 100)}>继续展开</button>}</>;
}
