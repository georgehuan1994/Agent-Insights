import { redactionMarker } from "../../packages/engine/redact.ts";
import { getLocale, message, number, tr } from "./i18n.ts";
import { pluginText, quantity, sourceError, w } from "./messages.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ToggleGroup } from "radix-ui";
import { ArrowRight, fileIcon, Search, X } from "./icons.ts";
import type { IContributions, IRevision } from "@agent-insights/sdk";
import type { IRow, IOverview } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, IconButton, ROW_HEIGHT, time, Summary } from "./display.tsx";
import { activityLabel, activityTitle, failuresIn } from "./conversation.ts";
import { diff, Evidence, Patch } from "./inspector.tsx";
import { summarize } from "./measurements.ts";
import { api, move, select, useApp, useSummary, type TInterval, type ILoaded } from "./model.ts";
import { pagesMode } from "./host.ts";
import { roleName, StatsPanel, useStatPart, type TFilePanel } from "./stats.tsx";
import type { IAxis } from "./timeline.tsx";

export { summarize };

/** 统计与文件所需的最小数据集，省略对话分段和父子索引 */
export type TScopeData = Pick<ILoaded, "snap" | "rows" | "info" | "byId" | "page">;

/** 共享分析视图所需的只读信息 */
export interface IView<T = ILoaded> {
	/** 当前视图需要的快照和索引 */
	data: T;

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
export function Files(props: IView<TScopeData>) {
	return props.data.snap.v3 && !pagesMode ? <ProjectedFiles {...props}/> : <FileHistory {...props}/>;
}

/**
 * 文件目录直接查询完整快照，切换版本、定位目标时只补读当前版本内容
 * @param props 当前可见页和快照身份
 */
function ProjectedFiles(props: IView<TScopeData>) {
	const result = useStatPart(props.data.snap.id, { part: "files" });
	if (result?.part !== "files") return <p className="empty" role="status">{result === null ? w("filterQueryFailed") : w("pageLoadingScope")}</p>;
	return <FileHistory {...props} projection={result}/>;
}

/** 具备协议证据的资源访问或尚未证实的操作目标 */
type TVisit = TFilePanel["targets"][number] | TFilePanel["effects"][number];

/** 读取请求的跨页导航，载体不在当前页时也能核对返回范围 */
interface IReadVisit {
	/** 请求所在的原始实体 */
	id: string;

	/** 实体在来源内的原始序号 */
	sequence: number;

	/** 声明读取目标的端点及确认的返回范围 */
	point?: TFilePanel["targets"][number];
}

/**
 * 将命令目标和已确认文件分开标识，只有显式提供资源 ID 时才归入同一条记录
 * @param projection 已按分析范围过滤的文件集合
 */
function resources(projection?: TFilePanel) {
	const paths = new Map(Object.entries(projection?.paths ?? {}));
	const visits = new Map<string, TVisit[]>();
	if (projection) {
		for (const item of [...projection.effects, ...projection.targets]) {
			const ids = "change" in item ? [item.artifact, ...(item.previousArtifact ? [item.previousArtifact] : [])] :
				[item.artifact ?? item.read?.artifact ?? JSON.stringify(["target", item.kind, item.base, item.value])];
			for (const id of ids) {
				if (!paths.has(id) && "value" in item) paths.set(id, item.value);
				const entries = visits.get(id) ?? [];
				entries.push(item);
				visits.set(id, entries);
			}
		}
	}
	const refs = new Map(projection?.revisions.map(item => [item.id, item]));
	return { artifacts: [...paths].map(([id, path]) => ({ id, path })), visits, refs };
}

/**
 * 使用事实身份区分读取意图、访问提示和资源变更
 * @param visit 单独可定位的事实
 */
function visitName(visit: TVisit) {
	if ("change" in visit) {
		switch (visit.change) {
			case "read": return w("fileReadConfirmed");
			case "create": return tr("web.statCreate", "创建", "Created");
			case "modify": return tr("web.statModify", "修改", "Modified");
			case "delete": return w("deleted");
			case "move": return w("moved");
		}
	}
	const basis = visit.basis === "hint" ? tr("web.statHint", "资源提示", "Resource hint") :
		visit.basis === "static" ? tr("web.statStatic", "静态目标", "Static target") :
			visit.basis === "observed" ? tr("web.statReported", "上报目标", "Reported target") : tr("web.statArgument", "参数目标", "Argument target");
	return [roleName(visit.role), basis, visit.outcome === "denied" && w("denied2"), visit.outcome === "failed" && w("failed")].filter(Boolean).join(" · ");
}

/**
 * 目录与版本比较共享正文加载和遮盖规则，V3 目录不依赖活动页的局部关系
 * @param props 当前作用域和可用的资源投影
 */
function FileHistory({ data, rows, projection }: IView<TScopeData> & {
	/** 仅已发布 V3 投影具有全局资源端点 */
	projection?: TFilePanel;
}) {
	const at = useApp(s => s.at);
	const [baseline, setBaseline] = useState("");
	const modes = ["diff", "before2", "after2"] as const;
	const [mode, setMode] = useState<(typeof modes)[number]>("diff");
	const [query, setQuery] = useState("");
	const projected = useMemo(() => resources(projection), [projection]);
	const artifacts = projection ? projected.artifacts : data.info.artifacts;
	const revisions: IOverview["revisions"] = projection?.revisions ?? data.info.revisions;
	const [chosen, setChosen] = useState("");

	// 范围外的活动仅在从检查器或关联面板明确定位时临时展示
	const subjects = useMemo(() => new Set(rows.map(r => r.id)), [rows]);
	const versions = useMemo(() => {
		const map = new Map<string, typeof revisions>();
		for (const v of revisions) {
			if (!projection && !subjects.has(v.entity) && !(at.reveal && v.entity === at.selected)) continue;
			if (!map.has(v.artifact)) map.set(v.artifact, []);
			map.get(v.artifact)!.push(v);
		}
		return map;
	}, [revisions, subjects, at.selected, at.reveal, projection]);

	// 文件可以只被读取而没有版本，按确认过的读取关系独立索引，避免将读操作解释成差异
	const reads = useMemo(() => {
		const map = new Map<string, IReadVisit[]>();
		if (projection) {
			// 既保留原始请求的导航，也允许单独选择与之关联的效果事实
			for (const item of projection.targets) {
				if (!item.read) continue;
				const id = item.read.artifact;
				const entries = map.get(id) ?? [];
				entries.push({ id: item.ref.entity, sequence: item.ref.sequence, point: item });
				map.set(id, entries);
			}
			return map;
		}
		for (const relation of data.info.relations) {
			if (relation.kind !== "reads" || relation.confidence !== "confirmed") continue;
			const row = data.byId.get(relation.from);
			if (!row || !subjects.has(row.id) && !(at.reveal && row.id === at.selected)) continue;
			if (!map.has(relation.to)) map.set(relation.to, []);
			map.get(relation.to)!.push(row);
		}
		return map;
	}, [data, subjects, at.selected, at.reveal, projection]);

	// 路径筛选同时约束文件列表、版本历史和正文，输入时不改写事件选择
	// 大入口按查询装入匹配行，仅无筛选的完整范围可以补入没有版本与读取关系的文件
	const files = useMemo(() => projection ? artifacts : artifacts.filter(f => versions.has(f.id) || reads.has(f.id) || rows.length === data.snap.count),
		[artifacts, versions, reads, rows.length, data.snap.count, projection]);
	const filter = query.trim().toLowerCase();
	const matches = useMemo(() => filter ? files.filter(f => f.path.toLowerCase().includes(filter)) : files, [files, filter]);
	const selected = revisions.find(v => v.entity === at.selected && (!at.version || v.id === at.version) && versions.get(v.artifact)?.includes(v));
	const selectedRead = matches.find(f => reads.get(f.id)?.some(r => r.id === at.selected));
	const selectedVisit = (item: TVisit) => item.ref.entity === at.selected && (!at.fact || item.ref.fact === at.fact);
	const direct = matches.filter(f => projected.visits.get(f.id)?.some(selectedVisit));
	const pinned = direct.find(f => f.id === chosen) ?? direct[0];
	const file = (at.version || !at.fact ? matches.find(f => f.id === selected?.artifact) : undefined)
		?? pinned ?? selectedRead ?? matches.find(f => versions.has(f.id)) ?? matches[0];
	const points = projected.visits.get(file?.id ?? "") ?? [];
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
	const base = useRevision(data.snap.id, mode === "diff" ? compare?.id : undefined);
	const target = typeof rev === "object" ? rev : undefined;
	const before = compare ? typeof base === "object" ? base.after : undefined : target?.before;
	const after = target?.after;
	const patch = compare ? undefined : target?.patch;

	// 宿主可能遮盖整个文件，占位符相同无法证明正文相同，也不能据此推断整份文件被删除
	const hidden = redactionMarker;
	const masked = mode === "before2" ? target?.before === hidden : mode === "after2" ? after === hidden :
		patch !== undefined ? patch === hidden : before === hidden || after === hidden;
	const text = useMemo(() => {
		if (masked) return;
		if (mode === "before2") return target?.before;
		if (mode === "after2") return after;

		// 单次修改优先使用来源保存的补丁，跨版本比较只取双方完整的修改后内容
		if (patch !== undefined) return patch;
		if (before !== undefined && after !== undefined) return diff(before, after);
	}, [target, mode, masked, patch, before, after]);

	if (!files.length) return <p className="empty">{w("noFileRecordsInThisRange")}</p>;
	return <div className="files scroll" id="events">
		<div className="file-layout">
			<section className="file-sidebar" aria-label={w("fileList")}>
				<div className="bar">
					<div className="input"><Search aria-hidden/>
						<input type="search" placeholder={w("filterPaths")} aria-label={w("filterPaths")} value={query} onChange={e => setQuery(e.target.value)}/>
						{query && <IconButton icon={X} label={w("clearPathFilter")} onClick={() => setQuery("")}/>}
					</div>
					<small role="status">{query && matches.length + " / "}{quantity("files", files.length)}</small>
				</div>
				<div className="filelist scroll" ref={scroller}>
					<div style={{ height: virtual.getTotalSize(), position: "relative" }}>
						{virtual.getVirtualItems().map(item => {
							const f = matches[item.index]!;
							const changes = versions.get(f.id) ?? [];
							const opened = reads.get(f.id);
							return <button key={item.key} className="stretch virtual" style={{ transform: "translateY(" + item.start + "px)" }}
								aria-pressed={file?.id === f.id} title={f.path} disabled={!changes.length && !opened && !projected.visits.has(f.id)} onClick={() => {
									const latest = changes.at(-1);
									const visit = projected.visits.get(f.id)?.[0];
									setChosen(f.id);
									setBaseline("");
									if (latest) select(latest.entity, true, { version: latest.id, fact: projected.refs.get(latest.id)?.ref?.fact });
									else if (visit) select(visit.ref.entity, true, { fact: visit.ref.fact, record: visit.ref.record, panel: "details" });
									else if (opened) select(opened[0]!.id, true, { panel: "details" });
								}}>{fileIcon}<span className="path truncate"><bdi>{f.path}</bdi></span>
								{opened && !projection && <small>{tr("web.fileReadCount", "读取 {count}", "Reads {count}", { count: opened.length })}</small>}
								{projected.visits.has(f.id) && <small className="stat-target">{visitName(projected.visits.get(f.id)![0]!)}</small>}
								{(changes.length > 0 || !opened && !projection) && <small title={quantity("versions", changes.length)}>{changes.length}</small>}
							</button>;
						})}
					</div>
				</div>
			</section>
			{!file ? <p className="empty">{w("noMatchingFiles")}</p> : <section className="file-content" aria-label={w("fileVersions2")}>
				<h3 className="mono">{file.path}</h3>
				{points.length > 0 && <div className="history">
					{points.map((item, index) => <button className="stretch" key={index} aria-pressed={selectedVisit(item)}
						onClick={() => select(item.ref.entity, true, { fact: item.ref.fact, record: item.ref.record, panel: "details", view: "events" })}>
						<small className="mono">#{number(item.ref.sequence)}</small><span className="stat-target">{visitName(item)}</span>
						{item.range && <small>{tr("web.statFileRange", "第 {first} 行起 · {count} 行", "From line {first} · {count} lines",
							{ first: item.range.firstLine, count: item.range.lineCount ?? w("unknown") })}</small>}
						<i/><ArrowRight/>
					</button>)}
				</div>}
				{visits.length > 0 && <div className="history" aria-label={w("reads2")}>
					{visits.map(({ id, sequence, point }, index) => {
						const row = data.byId.get(id);
						const a = row?.attributes;
						const start = point?.read?.range?.firstLine ?? a?.readStartLine, count = point?.read?.range?.lineCount ?? a?.readLineCount;
						return <button key={index} className="stretch" aria-pressed={id === at.selected}
							onClick={() => select(id, true, { panel: "details", fact: point?.ref.fact, record: point?.ref.record ?? 0 })}>
							<small className="mono">#{sequence}</small>{w("readFile")}
							{point?.read?.context && <span>{tr("web.statReadContext", "关联依据", "Context evidence")}</span>}
							{typeof start === "number" && <span>{tr("web.fileStartLine", "起始行 {line}", "Start line {line}", { line: start })}</span>}
							{typeof count === "number" && <span>{message("web.readLines", "Reads {count} lines", {
								zh: "读取 {count} 行", en: { one: "Reads {count} line", other: "Reads {count} lines" }
							}, { count }, "count")}</span>}
							{typeof a?.totalLines === "number" && <span>{message("web.totalLines", "Total {count} lines", {
								zh: "文件共 {count} 行", en: { one: "Total {count} line", other: "Total {count} lines" }
							}, { count: a.totalLines }, "count")}</span>}
							<i/><small className="mono">{row && time(row)}</small>
						</button>;
					})}
				</div>}
				<div className="history">
					{peers.map((v, i) => {
						const row = data.byId.get(v.entity);
						const source = projected.refs.get(v.id);
						return <button key={v.id} className="stretch" aria-pressed={v.id === active?.id} onClick={() => select(v.entity, true, {
							version: v.id, fact: source?.ref?.fact, record: source?.ref?.record ?? 0,
						})}>
							<small className="mono">v{i + 1}</small>
							{source && <span>{source.kind === "baseline" ? tr("web.statBaseline", "基线", "Baseline") :
								source.kind === "snapshot" ? tr("web.statSnapshot", "快照", "Snapshot") : tr("web.statChange", "变更", "Change")}</span>}
							<span className="truncate">{row && activityTitle(row)}{row?.actor && " · " + row.actor}</span><i/>
							{v.checkpoint !== undefined && <span className="tag truncate">{tr("web.fileCheckpoint", "检查点 {id}", "Checkpoint {id}", { id: v.checkpoint })}</span>}
							{v.active === false && <small>{w("inactive2")}</small>}
							<small className="mono">{row && time(row)}</small>
						</button>;
					})}
				</div>
				{active ? <>
					<div className="bar version-tools">
						<ToggleGroup.Root className="detail-mode row" type="single" aria-label={w("fileContents")} value={mode}
							onValueChange={v => {if (v === "diff" || v === "before2" || v === "after2") setMode(v);}}>
							{modes.map(m => <ToggleGroup.Item key={m} value={m}>{w(m)}</ToggleGroup.Item>)}
						</ToggleGroup.Root>
						<i/>
						{mode === "diff" && <select aria-label={w("compareFileVersions")} value={compare?.id ?? ""} onChange={e => setBaseline(e.target.value)}>
							<option value="">{w("thisEdit")}</option>{peers.map((v, i) => <option key={v.id} value={v.id}>{tr("web.compareVersion", "对比 v{index}", "Compare with v{index}", { index: i + 1 })}</option>)}
						</select>}
						{text !== undefined && <CopyButton text={text} label={tr("web.copyFileMode", "复制文件{mode}", "Copy file {mode}", { mode: w(mode) })}/>}
					</div>
					{typeof rev === "string" ? <p className="note">{rev}</p> : !target || compare && !base && mode === "diff" ? <p className="note">{w("loadingVersion")}</p> :
						masked ? <p className="note">{mode === "diff" ? w("fileContentRedactedSeeFileEvidenceFor") : w("thisVersionIsRedacted")}</p> :
						text !== undefined ? mode === "diff" ? <Patch text={text}/> : <pre>{text || w("emptyFile")}</pre> :
						<p className="note">{compare && typeof base === "string" ? base : before !== undefined && after !== undefined ?
							w("diffTooLargeViewEachVersionSeparately") : w("completeVersionsUnavailableSeeEditDetailsAnd")}</p>}
					{target?.evidence?.map((ref, i) => <details key={i}><Summary>{tr("web.fileEvidenceNumber", "文件证据 {index}", "File evidence {index}", { index: i + 1 })}</Summary><Evidence refData={ref}/></details>)}
					<button className="stretch locate-version" onClick={() => select(active.entity, true, { view: "events", panel: "details",
						fact: projected.refs.get(active.id)?.ref?.fact, record: projected.refs.get(active.id)?.ref?.record ?? 0,
					})}>{w("goToActivity")}<i/><ArrowRight/></button>
				</> : visits.length > 0 ? <>
					<p className="note">{w("thisReadCreatedNoFileVersionSee")}</p>
					<button className="stretch locate-version" onClick={() => {
						const read = visits.find(r => r.id === at.selected) ?? visits[0]!;
						select(read.id, true, { view: "events", panel: "details", fact: read.point?.ref.fact, record: read.point?.ref.record ?? 0 });
					}}>{w("goToRead")}<i/><ArrowRight/></button>
				</> : <p className="empty">{w("noHistoricalVersionsForThisFile")}</p>}
			</section>}
		</div>
	</div>;
}

/**
 * 同一时钟内分别计算自然跨度、活动区间并集及耗时之和
 * @param rows 所选活动
 * @param axis 当前时钟轴
 * @param range 框选范围
 */
export function measure(rows: IRow[], axis: IAxis, range?: TInterval) {
	const spans: TInterval[] = [];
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
 * 呈现活动组成、计量和可反查的数据质量诊断
 * @param props 当前搜索结果与概览
 */
export function Stats(props: IView<TScopeData>) {
	return props.data.snap.v3 && !pagesMode ? <ProjectedStats key={props.data.snap.id} {...props}/> : <RecordStats {...props}/>;
}

/**
 * 查询完整快照的规范事实，独立分析器完成后仅轮询诊断，不重复下载活动
 * @param props 当前快照和分析轴
 */
function ProjectedStats({ data, axis, extensions }: IView<TScopeData>) {
	const snapshot = data.snap.id;
	const result = useStatPart(snapshot, { part: "summary", axis: axis.name });
	const [info, setInfo] = useState<IOverview>();
	const compact = !!data.page;
	useEffect(() => {
		if (!compact) return;
		const controller = new AbortController();
		void api<IOverview>("summary", { snapshot }, controller.signal).then(value => {
			if (!controller.signal.aborted) setInfo(value);
		}).catch(() => {
			if (!controller.signal.aborted) setInfo(undefined);
		});
		return () => controller.abort();
	}, [snapshot, compact]);
	const refresh = useCallback((next: IOverview) => setInfo(next), []);
	useSummary(snapshot, info?.pending, refresh);
	const subjects = useMemo(() => new Set(result?.part === "summary" ? result.scoped : []), [result]);
	if (result?.part !== "summary") return <p className="empty" role="status">{result === null ? w("filterQueryFailed") : w("pageLoadingScope")}</p>;
	return <div className="scroll stats" id="events">
		<StatsPanel snapshot={snapshot} stats={result} extensions={extensions}/>
		<Diagnostics data={info ? { ...data, info } : data} subjects={subjects}/>
	</div>;
}

/**
 * 按作用域展示发布时的诊断和后来到达的独立分析结果
 * @param props 诊断数据与活动范围
 */
function Diagnostics({ data, subjects }: {
	/** 当前入口的诊断与可见活动标题 */
	data: TScopeData;

	/** 受范围限定的原始主体 */
	subjects: ReadonlySet<string>;
}) {
	const [limit, setLimit] = useState(100);
	// 同一响应可多次更新用量，普通信息按内容折叠，避免淹没需要核对的诊断
	const { diagnostics, notices } = useMemo(() => {
		const diagnostics: IOverview["diagnostics"] = [];
		const notices = new Map<string, IOverview["diagnostics"]>();
		for (const d of data.info.diagnostics) {
			if (d.entity && !subjects.has(d.entity)) continue;
			if (d.severity !== "info") diagnostics.push(d);
			else {
				const key = JSON.stringify([d.message, d.messageRef]);
				if (!notices.has(key)) notices.set(key, []);
				notices.get(key)!.push(d);
			}
		}
		return { diagnostics, notices };
	}, [data, subjects]);

	/**
	 * 提供诊断或同类提示的独立定位入口，保留候选对象和原始证据
	 * @param d 当前记录
	 * @param index 同一组中的下标，从 0 开始
	 */
	function diagnostic(d: IOverview["diagnostics"][number], index: number) {
		const row = d.entity ? data.byId.get(d.entity) : undefined;
		const label = d.severity === "info" && row ? "#" + row.sequence + " · " + activityTitle(row) :
			d.analysisFailure ? tr("web.analysisFailed", "{id} 分析失败", "{id} analysis failed", { id: d.analysisFailure }) :
				d.code && !d.messageRef ? sourceError(d.code, d.args) : pluginText(d.message, d.messageRef);
		return <section key={index}>
			<button className="stretch" disabled={!d.entity} onClick={() => d.entity && select(d.entity, true, { view: "events" })}>
				<span className={d.severity === "error" ? "failed" : d.severity === "warning" ? "warn" : ""}>{label}</span><i/>{d.entity && <ArrowRight/>}
			</button>
			{d.analysisFailure && d.code && <p className="note">{sourceError(d.code, d.args)}</p>}
			{d.candidates?.map(c => <button key={c} disabled={!data.byId.has(c)} onClick={() => select(c, true, { view: "events" })}>
				{tr("web.candidateName", "候选 · {name}", "Candidate · {name}", { name: data.byId.has(c) ? activityTitle(data.byId.get(c)!) : c })}
			</button>)}
			{d.evidence?.map((ref, j) => <details key={j}><Summary>{w("diagnosticEvidence")}</Summary><Evidence refData={ref}/></details>)}
		</section>;
	}

	return <>
		<h3>{tr("web.diagnosticCount", "诊断 · {count}", "Diagnostics · {count}", { count: diagnostics.length })}</h3>
		{diagnostics.slice(0, limit).map(diagnostic)}
		{diagnostics.length > limit && <button onClick={() => setLimit(limit + 100)}>{tr("web.moreDiagnosticsTotalCount", "更多诊断 · 共 {count} 项", "More diagnostics · Total {count} items", { count: diagnostics.length })}</button>}
		{notices.size > 0 && <h3>{w("notes2")}</h3>}
		{[...notices].map(([description, items]) => <details key={description}>
			<Summary><span className="truncate" title={pluginText(items[0]!.message, items[0]!.messageRef)}>{pluginText(items[0]!.message, items[0]!.messageRef)}</span><i/><small>{message("web.noteCount", "{count} notes", {
				zh: "{count} 条", en: { one: "{count} note", other: "{count} notes" }
			}, { count: items.length }, "count")}</small></Summary>
			{items.slice(0, limit).map(diagnostic)}
			{items.length > limit && <button onClick={() => setLimit(limit + 100)}>{tr("web.moreNotesTotalCount", "更多提示 · 共 {count} 条", "More notes · Total {count} notes", { count: items.length })}</button>}
		</details>)}
	</>;
}

/**
 * 没有事实索引的早期来源与静态演示仅展示原始载体汇总
 * @param props 已完整加载的记录
 */
function RecordStats({ rows, data, axis, extensions }: IView<TScopeData>) {
	const range = useApp(s => s.at.range);
	const [field, setField] = useState("kind");
	const [limit, setLimit] = useState(100);
	const subjects = useMemo(() => new Set(rows.map(r => r.id)), [rows]);
	const counts = useMemo(() => measure(rows, axis, range), [rows, axis, range]);
	const groups = useMemo(() => {
		const groups = new Map<string | undefined, IRow[]>();
		const failed = new Set(failuresIn(rows).targets.map(row => row.id));
		for (const row of rows) {
			// 使用原始名称与消息标识分组，翻译相同的不同活动不合并，展开状态不随换语言重置
			const key = field === "kind" ? row.kind : field === "actor" ? row.actor :
				field === "model" ? row.attributes?.model == null ? undefined : String(row.attributes.model) :
					JSON.stringify([row.title, row.titleMessage]);
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key)!.push(row);
		}
		return [...groups].map(([key, items]) => ({
			key, items, total: measure(items, axis, range).total,
			abnormal: items.filter(r => failed.has(r.id)).length, success: items.filter(r => r.outcome === "success").length
		})).sort((a, b) => (b.total ?? 0) - (a.total ?? 0) || b.items.length - a.items.length);
	}, [rows, axis, range, field]);
	const metrics = useMemo(() => summarize(data.info.measurements, extensions, subjects), [data, subjects, extensions]);

	const versions = data.info.revisions.filter(v => subjects.has(v.entity));
	const reads = data.info.relations.filter(r => r.kind === "reads" && r.confidence === "confirmed" && subjects.has(r.from));
	const files = new Set([...versions.map(v => v.artifact), ...reads.map(r => r.to)]);

	// 累计耗时按最大分组归一化，只用于比较各组的相对耗时，不表示占全局时间的比例
	const longest = groups[0]?.total ?? 0;
	return <div className="scroll stats" id="events">
		<div className="bar"><b>{range ? w("selectedRange") : w("currentScope")}</b><small>{quantity("items", rows.length)}</small><i/>
			<small>{axis.name === "sequence" ? w("sequence") : axis.name === "unix" ? w("timeline") : axis.name}</small></div>
		<div className="numbers">
			{[[w("elapsed"), duration(counts.span)], [w("combinedIntervals"), duration(counts.active)], [w("totalDuration"), duration(counts.total)], [w("knownDuration"), number(counts.known) + " / " + number(rows.length)]].map(([k, v]) => <div key={k}><small>{k}</small><b>{v}</b></div>)}
		</div>
		<p className="note">{axis.name === "sequence" ? w("selectAClockToSeeTimingCoverage") :
			tr("web.clockCoverage",
				"当前时钟覆盖 {n} 项。累计耗时按时间轴起止计算，包含嵌套与并行区间。工具报告耗时见详情，共享计时仅计一次。",
				"Items covered by this clock: {n}. Totals include nested and parallel intervals. See details for tool-reported durations. Shared timing counts once.", { n: counts.timed })}</p>
		<div className="bar"><b>{w("activityBreakdown")}</b><i/><select aria-label={w("groupStatistics")} value={field} onChange={e => setField(e.target.value)}>
			<option value="kind">{w("category")}</option><option value="actor">{w("actor")}</option><option value="title">{w("name")}</option><option value="model">{w("model")}</option></select>
		</div>
		<div className="summary"><span>{w("group")}</span><span>{w("count")}</span><span>{w("success")}</span><span title={w("oneIssuePerFailedOrDeniedCall")}>{w("issues3")}</span><span>{w("totalDuration")}</span></div>
		{!groups.length && <p className="note">{w("noMatchingActivitiesInThisRange")}</p>}
		{groups.slice(0, limit).map(g => <details key={g.items[0]!.id}>
			<Summary className="summary">
				<span className="truncate" title={field === "title" ? activityTitle(g.items[0]!) : g.key ?? w("unknown")}>{field === "title" ? activityTitle(g.items[0]!) : g.key ?? w("unknown")}</span>
				<span>{g.items.length.toLocaleString(getLocale())}</span>
				<span>{g.success.toLocaleString(getLocale())}</span>
				<span className={g.abnormal ? "failed" : ""}>{g.abnormal.toLocaleString(getLocale())}</span>
				<span className="timing">{longest > 0 && !!g.total && <span aria-hidden style={{ width: g.total / longest * 100 + "%" }}/>}{duration(g.total)}</span>
			</Summary>
			<Members rows={g.items} axis={axis} range={range}/>
		</details>)}
		{groups.length > limit && <button onClick={() => setLimit(limit + 100)}>{tr("web.moreGroupsTotalCount", "更多分组 · 共 {count} 项", "More groups · Total {count} items", { count: groups.length })}</button>}
		<h3>{tr("web.usageAndReadingsCount", "用量与读数 · {count}", "Usage and readings · {count}", { count: metrics.length })}</h3>
		{metrics.slice(0, limit).map(({ key, values, title, item, value, rule }) => <details key={key}>
			<Summary><span className="truncate" title={title}>{title}</span><small>{item.mode} · {rule}</small><i/>
				<span className="mono">{value === undefined ? quantity("items", values.length) : value.toLocaleString(getLocale()) + " " + item.unit}</span>
			</Summary>
			<p className="note">{tr("web.readingRange", "范围 · {scope}", "Range · {scope}", { scope: item.scope })}</p>
			{values.slice(0, limit).map((v, i) => <button key={i} className="stretch" onClick={() => select(v.subject, true, { view: "events" })}>
				<span className="truncate">{data.byId.has(v.subject) && activityTitle(data.byId.get(v.subject)!)}</span><i/>{v.value.toLocaleString(getLocale())} {v.unit}<ArrowRight/></button>)}
			{values.length > limit && <button onClick={() => setLimit(limit + 100)}>{tr("web.moreReadingsTotalCount", "更多读数 · 共 {count} 项", "More readings · Total {count} items", { count: values.length })}</button>}
		</details>)}
		{metrics.length > limit && <button onClick={() => setLimit(limit + 100)}>{tr("web.moreMetricsTotalCount", "更多指标 · 共 {count} 项", "More metrics · Total {count} items", { count: metrics.length })}</button>}
		<button className="stretch" onClick={() => move({ view: "files" }, true)}>{w("fileHistory")}<i/>{quantity("files", files.size)} · {quantity("versions", versions.length)}{reads.length > 0 && " · " + quantity("reads", reads.length)}<ArrowRight/></button>
		<Diagnostics data={data} subjects={subjects}/>
	</div>;
}

/**
 * 分批展示参与统计的活动，避免一次插入大量 DOM 节点
 * @param props 同组活动
 */
function Members({ rows, axis, range }: {
	/** 参与计算的对象 */
	rows: IRow[];

	/** 分配计时来源和区间的当前时钟 */
	axis: IAxis;

	/** 在当前时钟上框选的区间，缺省时展示全部 */
	range?: TInterval;
}) {
	const [limit, set] = useState(50);
	return <>{rows.slice(0, limit).map(r => {
		const value = duration(measure([r], axis, range).total);
		return <button key={r.id} className="stretch" title={activityLabel(r)} onClick={() => select(r.id, true, { view: "events" })}>
			<small>#{r.sequence}</small><span className="truncate">{activityTitle(r)}</span><i/>{value}<ArrowRight/>
		</button>;
	})}{rows.length > limit && <button onClick={() => set(limit + 100)}>{w("showMore2")}</button>}</>;
}
