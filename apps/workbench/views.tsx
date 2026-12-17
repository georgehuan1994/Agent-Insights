import { useEffect, useMemo, useState } from "react";
import { ArrowRight, ArrowUpRight, ChevronRight, FileDiff } from "lucide-react";
import type { Contributions, Measurement, Revision } from "@agent-insights/sdk";
import type { Row } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, format, time } from "./display.tsx";
import { diff, Evidence, Patch } from "./inspector.tsx";
import { api, move, select, useApp, type Interval, type Loaded } from "./model.ts";
import type { Axis } from "./timeline.tsx";

/** 共享分析视图所需的只读信息 */
export interface IView {
	/** 整体索引 */
	data: Loaded;

	/** 当前过滤结果 */
	rows: Row[];

	/** 插件视图声明 */
	extensions?: Contributions;

	/** 活动时钟 */
	axis: Axis;
}

/**
 * 独立读取单一文件版本，选择切换时丢弃过期数据
 * @param snapshot 版本所属快照
 * @param id 版本键
 */
function useRevision(snapshot: string,id?: string) {
	const [result,setResult] = useState<Revision | string>();
	useEffect(() => {
		setResult(undefined);
		if (!id) return;
		const c = new AbortController();
		void api<Revision>("revision",{snapshot,id},c.signal).then(data => {
			if (!c.signal.aborted) setResult(data);
		}).catch(e => {
			if (!c.signal.aborted) setResult((e as Error).message);
		});
		return () => c.abort();
	},[snapshot,id]);
	return result;
}

/**
 * 以文件身份分组，按保存版本展示历史，避免补入本机目录的现状
 * @param props 已选分析范围和文件清单
 */
export function Files({data,rows}: IView) {
	const at = useApp(s=>s.at);
	const [baseline,setBaseline] = useState("");
	const [mode,setMode] = useState("差异");
	const [query,setQuery] = useState("");
	const {artifacts,revisions} = data.info;
	const subjects = useMemo(() => new Set(rows.map(r=>r.id)),[rows]);
	const versions = useMemo(() => {
		const map = new Map<string, typeof revisions>();
		for (const v of revisions) {
			if (!subjects.has(v.entity) && !(at.reveal && v.entity===at.selected)) continue;
			if (!map.has(v.artifact)) map.set(v.artifact,[]);
			map.get(v.artifact)!.push(v);
		}
		return map;
	},[revisions,subjects,at.selected,at.reveal]);
	const files = artifacts.filter(f=>versions.has(f.id) || rows.length===data.rows.length);
	const active = revisions.find(v => v.id===at.version && v.entity===at.selected && versions.has(v.artifact)) ??
		revisions.find(v => v.entity===at.selected && versions.has(v.artifact)) ?? versions.values().next().value?.[0];
	const file = files.find(f=>f.id===active?.artifact) ?? files[0];
	const peers = versions.get(file?.id ?? "") ?? [];
	const rev = useRevision(data.snap.id,active?.id);
	const compare = peers.find(v=>v.id===baseline);
	const base = useRevision(data.snap.id,compare?.id);
	const target = typeof rev==="object" && rev.id===active?.id ? rev : undefined;
	const text = useMemo(() => {
		if (!target) return;
		if (mode!=="差异") return mode==="修改前" ? target.before : target.after;
		if (compare) {
			if (typeof base!=="object" || base.id!==compare.id || base.after===undefined || target.after===undefined) return;
			return diff(base.after,target.after);
		}
		if (target.patch !== undefined) return target.patch;
		if (target.before!==undefined && target.after!==undefined) return diff(target.before,target.after);
	},[target,mode,compare,base]);
	if (!files.length) return <p className="empty">当前范围没有文件记录</p>;
	return <div className="scroll files" id="events">
		<div className="bar">
			<FileDiff/>
			<input type="search" placeholder="筛选路径" aria-label="筛选路径" value={query} onChange={e=>setQuery(e.target.value)}/>
			<i/><small>{files.length} 个文件</small>
		</div>
		<div className="filelist">
			{files.filter(f=>f.path.toLowerCase().includes(query.toLowerCase())).map(f=>{
				const changes = versions.get(f.id) ?? [];
				return <button key={f.id} className="stretch" aria-pressed={file?.id===f.id} title={f.path} disabled={!changes.length} onClick={()=>{
					const latest = changes.at(-1)!;
					setBaseline(""); select(latest.entity,true,{version:latest.id});
				}}><ChevronRight/><span className="path truncate">{f.path}</span><i/><small>{changes.length}</small></button>;
			})}
		</div>
		{file && <h3 className="mono">{file.path}</h3>}
		<div className="history">
			{peers.map((v,i)=>{
				const row = data.byId.get(v.entity);
				return <button key={v.id} className="stretch" aria-pressed={v.id===active?.id} onClick={()=>{
					select(v.entity,true,{version:v.id});
				}}>
					<small>v{i+1}</small>
					<span className="truncate">{row?.title} · {row?.actor}</span><i/>
					{v.checkpoint!==undefined && <span className="tag">检查点 {v.checkpoint}</span>}
					{v.active===false && <small>未生效</small>}
					<small>{row && time(row)}</small><ArrowUpRight/>
				</button>;
			})}
		</div>
		{active && <>
			<div className="bar">
				{["差异","修改前","修改后"].map(m=><button key={m} aria-pressed={m===mode} onClick={()=>setMode(m)}>{m}</button>)}
				<i/>
				{mode==="差异" && <select aria-label="比较文件版本" value={compare?.id ?? ""} onChange={e=>setBaseline(e.target.value)}>
					<option value="">本次修改</option>{peers.map((v,i)=><option key={v.id} value={v.id}>对比 v{i+1}</option>)}
				</select>}
				{text!==undefined && <CopyButton text={text}/>}
			</div>
			{typeof rev==="string" ? <p className="note">{rev}</p> : !target || compare && !base && mode==="差异" ? <p className="note">正在加载版本…</p> :
				text!==undefined ? mode==="差异" ? <Patch text={text}/> : <pre>{text}</pre> :
				<p className="note">{compare && typeof base==="string" ? base : "未采集完整的版本内容，请查看修改描述和证据"}</p>}
			{target?.evidence?.map((ref,i)=><details key={i}><summary>文件证据 {i+1}</summary><Evidence refData={ref}/></details>)}
			<button className="stretch" onClick={()=>select(active.entity,true,{view:"事件",panel:"详情"})}>定位执行活动<i/><ArrowRight/></button>
		</>}
	</div>;
}

/**
 * 同一时钟内分别计算自然跨度、活动区间并集及耗时之和
 * @param rows 所选活动
 * @param axis 当前时钟轴
 * @param range 框选范围
 */
export function measure(rows: Row[], axis: Axis, range?: Interval) {
	const spans: Interval[] = [];
	let start=Infinity, end=-Infinity, known=0, total=0, timed=0;
	for (const row of rows) {
		const point = axis.points.get(row.id);
		const value = elapsed(row);
		if (axis.name==="sequence" || !point) continue;
		const [a,b] = point;
		const lo = Math.max(a,range?.[0] ?? -Infinity);
		const hi = Math.min(b,range?.[1] ?? Infinity);
		if (lo>hi) continue;
		start=Math.min(start,lo); end=Math.max(end,hi); timed++;
		if (value===undefined) continue;
		known++;
		total+=range ? hi-lo : value;
		if (b>a) spans.push([lo,hi]);
	}
	let last = -Infinity, active = 0;
	for (const [lo,hi] of spans.sort((a,b)=>a[0]-b[0])) {
		active+=Math.max(0,hi-Math.max(lo,last)); last=Math.max(last,hi);
	}
	return {span:timed>1 || end>start ? end-start : undefined,active:spans.length ? active : undefined,total:known ? total : undefined,known,timed};
}

/**
 * 保留指标口径、单位和覆盖范围边界，同一去重键采用最后一条更新
 * @param metrics 当前范围的读数
 * @param extensions 插件指标定义
 */
export function summarize(metrics: Measurement[],extensions?: Contributions) {
	const groups = new Map<string,Map<string,Measurement>>();
	for (const [i,m] of metrics.entries()) {
		const key = JSON.stringify([m.scope,m.metric,m.mode,m.unit]);
		if (!groups.has(key)) groups.set(key,new Map());
		const values = groups.get(key)!;
		const id = m.deduplicationKey===undefined ? "#"+i : "k"+m.deduplicationKey;
		values.delete(id);
		values.set(id,m);
	}
	return [...groups].map(([key,group])=>{
		const values = [...group.values()];
		const item = values.at(-1)!;
		const metric = extensions?.metrics?.find(m=>m.id===item.metric && m.mode===item.mode && m.unit===item.unit);
		const rule = metric?.aggregation ?? (item.mode==="delta" ? "sum" : item.mode==="cumulative" ? "last" : "none");
		const value = rule==="sum" && item.mode==="delta" ? values.reduce((s,m)=>s+m.value,0) :
			rule==="last" ? item.value : rule==="max" ? values.reduce((s,m)=>Math.max(s,m.value),-Infinity) : values.length===1 ? item.value : undefined;
		return {key,values,item,title:metric?.title ?? item.metric,rule,value};
	});
}

/**
 * 呈现活动组成、计量和可反查的数据质量诊断
 * @param props 当前搜索结果与概览
 */
export function Stats({rows,data,axis,extensions}: IView) {
	const range = useApp(s=>s.at.range);
	const [field,setField] = useState("kind");
	const [limit,setLimit] = useState(100);
	const subjects = useMemo(()=>new Set(rows.map(r=>r.id)),[rows]);
	const counts = useMemo(()=>measure(rows,axis,range),[rows,axis,range]);
	const groups = useMemo(()=>{
		const groups = new Map<string,Row[]>();
		for (const row of rows) {
			const key = field==="kind" ? row.kind : field==="actor" ? row.actor ?? "未知" : field==="model" ? String(row.attributes?.model ?? "未知") : row.title;
			if (!groups.has(key)) groups.set(key,[]);
			groups.get(key)!.push(row);
		}
		return [...groups].map(([name,items])=>({
			name,items,total:measure(items,axis,range).total,
			failed:items.filter(r=>r.outcome==="failed").length,success:items.filter(r=>r.outcome==="success").length
		})).sort((a,b)=>(b.total ?? 0)-(a.total ?? 0) || b.items.length-a.items.length);
	},[rows,axis,range,field]);
	const metrics = useMemo(()=>summarize(data.info.measurements.filter(m=>subjects.has(m.subject)),extensions),[data,subjects,extensions]);
	const diagnostics = data.info.diagnostics.filter(d=>!d.entity || subjects.has(d.entity));
	const versions = data.info.revisions.filter(v=>subjects.has(v.entity));
	return <div className="scroll stats" id="events">
		<h3>{range?"分析区间":"当前范围"} · {rows.length.toLocaleString()} 项 · {axis.name}</h3>
		<div className="numbers">
			{[["经过时间",duration(counts.span)],["区间并集",duration(counts.active)],["累计耗时",duration(counts.total)],["已知耗时",counts.known+" / "+rows.length]].map(([k,v])=><div key={k}><small>{k}</small><b>{v}</b></div>)}
		</div>
		<p className="note">{axis.name==="sequence" ? "顺序轴不推算时间，切换到指定时钟可查看计时覆盖" :
			"当前时钟覆盖 "+counts.timed+" 项。累计包含嵌套与并行活动，区间并集仅计算已知起止的区间。"}</p>
		<div className="bar"><b>活动分布</b><i/><select aria-label="统计分组" value={field} onChange={e=>setField(e.target.value)}>
			<option value="kind">类别</option><option value="actor">执行者</option><option value="title">名称</option><option value="model">模型</option></select>
		</div>
		<div className="summary"><span>分组</span><span>数量</span><span>成功</span><span>失败</span><span>累计耗时</span></div>
		{groups.slice(0,limit).map(g=><details key={g.name}>
			<summary className="summary"><span className="truncate"><ChevronRight/>{g.name}</span><span>{g.items.length}</span><span>{g.success}</span><span className={g.failed?"failed":""}>{g.failed}</span><span>{duration(g.total)}</span></summary>
			<Members rows={g.items}/>
		</details>)}
		{groups.length>limit && <button onClick={()=>setLimit(limit+100)}>更多分组 · 共 {groups.length} 项</button>}
		<h3>用量与读数 · {metrics.length}</h3>
		{metrics.slice(0,limit).map(({key,values,title,item,value,rule})=><details key={key}>
			<summary>{title}<small>{item.mode} · {rule}</small><i/>{value===undefined ? values.length+" 项" : value.toLocaleString()+" "+item.unit}</summary>
			<p className="note">范围 · {item.scope}</p>
			{values.slice(0,limit).map((v,i)=><button key={i} className="stretch" onClick={()=>select(v.subject,true,{view:"事件"})}>
				<span className="truncate">{data.byId.get(v.subject)?.title}</span><i/>{v.value.toLocaleString()} {v.unit}<ArrowRight/></button>)}
			{values.length>limit && <button onClick={()=>setLimit(limit+100)}>更多读数 · 共 {values.length} 项</button>}
		</details>)}
		{metrics.length>limit && <button onClick={()=>setLimit(limit+100)}>更多指标 · 共 {metrics.length} 项</button>}
		<button className="stretch" onClick={()=>move({view:"文件"},true)}>文件历史<i/>{new Set(versions.map(v=>v.artifact)).size} 个文件 · {versions.length} 个版本<ArrowRight/></button>
		<h3>诊断 · {diagnostics.length}</h3>
		{diagnostics.slice(0,limit).map((d,i)=><section key={i}>
			<button className="stretch" disabled={!d.entity} onClick={()=>d.entity && select(d.entity,true,{view:"事件"})}>
				<span className={d.severity==="error"?"failed":d.severity==="warning"?"warn":""}>{d.message}</span><i/>{d.entity && <ArrowRight/>}
			</button>
			{d.candidates?.map(c=><button key={c} disabled={!data.byId.has(c)} onClick={()=>select(c,true,{view:"事件"})}>候选 · {data.byId.get(c)?.title ?? c}</button>)}
			{d.evidence?.map((ref,j)=><details key={j}><summary>诊断依据</summary><Evidence refData={ref}/></details>)}
		</section>)}
		{diagnostics.length>limit && <button onClick={()=>setLimit(limit+100)}>更多诊断 · 共 {diagnostics.length} 项</button>}
	</div>;
}

/**
 * 分批展示参与统计的活动，避免一次插入大量 DOM 节点
 * @param props 同组活动
 */
function Members({rows}: {
	/** 参与计算的对象 */
	rows: Row[];
}) {
	const [limit,set] = useState(50);
	return <>{rows.slice(0,limit).map(r=><button key={r.id} className="stretch" title={format(r.title)} onClick={()=>select(r.id,true,{view:"事件"})}>
		<small>#{r.sequence}</small><span className="truncate">{r.title}</span><i/>{duration(elapsed(r))}<ArrowRight/>
	</button>)}{rows.length>limit && <button onClick={()=>set(limit+100)}>继续展开</button>}</>;
}
