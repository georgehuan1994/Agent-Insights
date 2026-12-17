import { useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowRight, Boxes, ChevronDown, Folder, GitBranch, RefreshCw, Search, SlidersHorizontal, Star, Stethoscope, X } from "lucide-react";
import type { SessionRow } from "../../packages/engine/protocol.ts";
import { Dialog, duration, IconButton, pref, save } from "./display.tsx";
import { discover, move, open, preferred, select, update, useApp, views } from "./model.ts";

/**
 * 按日期显示会话最近活跃时间
 * @param date 更新时间，毫秒
 */
function stamp(date?: number) {
	if (!date) return "";
	const d=new Date(date), today=new Date();
	if (d.toDateString()===today.toDateString()) return d.toTimeString().slice(0,5);
	return (today.getFullYear()===d.getFullYear()?"":d.getFullYear()+"/")+(d.getMonth()+1)+"/"+d.getDate();
}

/** 左侧浏览器按客户端、项目和来源筛选原生会话或诊断入口 */
export function Library() {
	const {catalog,at} = useApp();
	const [text,setText] = useState("");
	const [plugin,setPlugin] = useState("");
	const [client,setClient] = useState("");
	const [workspace,setWorkspace] = useState("");
	const [extra,setExtra] = useState(false);
	const [kind,setKind] = useState("");
	const [period,setPeriod] = useState(0);
	const [host,setHost] = useState("");
	const [favorites,setFavorites] = useState(()=>pref<string[]>("stars",[]));
	const scroller = useRef<HTMLDivElement>(null);
	const diagnostic = catalog.plugins.filter(p=>p.diagnostic);
	const setMode = (kind:string) => {
		setKind(kind); setText(""); setWorkspace(""); setClient(""); setPeriod(0); setPlugin("");
	};
	const items = useMemo(()=>{
		const rows: (SessionRow | string)[]=[];
		const groups = new Map<string,SessionRow[]>();
		const active = catalog.sessions.filter(s=>{
			if (host ? s.plugin!==host || s.diagnostic!==kind : s.diagnostic || plugin && plugin!==s.plugin) return false;
			if (client && client!==s.client || workspace && workspace!==s.workspace || period && (s.updatedAt ?? 0)<Date.now()-period*86400000) return false;
			if (!host && !text && !kind && (s.parent || s.archived)) return false;
			if (kind==="children" && !s.parent || kind==="archived" && !s.archived || kind==="unavailable" && s.entries.length || kind==="star" && !favorites.includes(preferred(s)?.id ?? "")) return false;
			return [s.title,s.workspace,s.agent,s.client,s.id].join(" ").toLowerCase().includes(text.toLowerCase());
		}).sort((a,b)=>(b.updatedAt ?? 0)-(a.updatedAt ?? 0));
		for (const s of active) {
			const key = favorites.includes(preferred(s)?.id ?? "") ? "收藏" : s.workspace || (host?"诊断记录":"未指定项目");
			if (!groups.has(key)) groups.set(key,[]);
			groups.get(key)!.push(s);
		}
		for (const [name,list] of [...groups].sort(([a],[b])=>+(b==="收藏")-+(a==="收藏"))) {
			rows.push(name);
			for (const item of list) rows.push(item);
		}
		return rows;
	},[catalog,host,kind,text,plugin,client,workspace,period,favorites]);
	const virtual = useVirtualizer({count:items.length,getScrollElement:()=>scroller.current,estimateSize:()=>53,overscan:8});
	const distinct = (field:"workspace"|"client")=>[...new Set(catalog.sessions.filter(s=>!s.diagnostic).map(s=>s[field]).filter(Boolean))].sort();
	return <nav className="library">
		<div className="bar"><Boxes/><b>{host?"宿主诊断":"会话"}</b><small>{items.filter(x=>typeof x!=="string").length}</small><i/>
			{!host && <IconButton label="更多筛选" icon={SlidersHorizontal} active={extra || !!(client||workspace||period||kind)} onClick={()=>setExtra(!extra)}/>}
			<IconButton label="重新扫描目录" icon={RefreshCw} onClick={()=>void discover(true)}/>
			<button className="mobile square" aria-label="关闭会话" onClick={()=>update({drawer:undefined})}><X/></button>
		</div>
		<div className="filter-box">
			<label className="input"><Search/><input type="search" id="findSession" placeholder="搜索会话、项目…" aria-label="搜索会话" value={text} onChange={e=>setText(e.target.value)}/></label>
			{host ? <select aria-label="诊断类别" value={kind} onChange={e=>setKind(e.target.value)}>
				<option value="window">窗口日志</option><option value="session">宿主会话</option><option value="files">文件追踪</option>
			</select> : <>
				<select aria-label="Agent" value={plugin} onChange={e=>setPlugin(e.target.value)}>
					<option value="">全部 Agent</option>
					{catalog.plugins.filter(p=>!p.diagnostic).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
				</select>
				{extra && <>
					<select aria-label="客户端" value={client} onChange={e=>setClient(e.target.value)}><option value="">全部客户端</option>{distinct("client").map(c=><option key={c}>{c}</option>)}</select>
					<select aria-label="项目" value={workspace} onChange={e=>setWorkspace(e.target.value)}><option value="">全部项目</option>{distinct("workspace").map(c=><option key={c}>{c}</option>)}</select>
					<select aria-label="时间" value={period} onChange={e=>setPeriod(+e.target.value)}><option value={0}>全部日期</option>{[1,7,30].map(n=><option key={n} value={n}>最近 {n} 天</option>)}</select>
					<select aria-label="状态" value={kind} onChange={e=>setKind(e.target.value)}>
						<option value="">常规会话</option><option value="all">全部会话</option><option value="star">已收藏</option><option value="archived">已归档</option><option value="children">子代理</option><option value="unavailable">无法打开</option>
					</select>
					<button onClick={()=>setMode("")}>重置筛选</button>
				</>}
			</>}
		</div>
		<div className="scroll sessions" ref={scroller}>
			{!items.length && <p className="empty">{catalog.plugins.some(p=>p.status==="loading") ? "正在发现会话…" : "没有匹配的会话"}</p>}
			<div style={{height:virtual.getTotalSize(),position:"relative"}}>
				{virtual.getVirtualItems().map(v=>{
					const row=items[v.index]!;
					const style={transform:"translateY("+v.start+"px)"};
					if (typeof row==="string") return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual row folder" title={row}><ChevronDown/>{row==="收藏"?<Star/>:<Folder/>}<span className="truncate">{row.split(/[\\/]/).filter(Boolean).at(-1) ?? row}</span></div>;
					const entry=preferred(row)?.id;
					const star=!!entry && favorites.includes(entry);
					return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual session">
						<button data-entry={entry} aria-pressed={row.entries.some(e=>e.id===at.entry)} title={row.notice || row.title} onClick={()=>entry ? open(entry) : update({notice:row.notice ?? "此记录没有可用的入口"})}>
							<div className="row"><span className="truncate">{row.title}</span><i/><small>{stamp(row.updatedAt)}</small></div>
							<div className="row"><span className="badge">{row.agent}</span><small className="truncate">{row.client}</small>{row.entries.length>1 && <GitBranch/>}{!entry && <small className="warn">不可用</small>}</div>
						</button>
						{entry && <button className="square star" aria-pressed={star} aria-label={star?"取消收藏":"收藏"} onClick={()=>{
							const next = star?favorites.filter(k=>k!==entry):[...favorites,entry];
							setFavorites(next);save("stars",next);
						}}><Star/></button>}
					</div>;
				})}
			</div>
		</div>
		{diagnostic.map(p=><button key={p.id} className="stretch diag" aria-pressed={host===p.id} onClick={()=>{
			const next = host===p.id?"":p.id;
			setHost(next); setMode(next?"window":"");
			const target = catalog.sessions.find(s=>s.plugin===next && s.diagnostic==="window" && preferred(s));
			if (target) open(preferred(target)!.id);
		}}><Stethoscope/>{host===p.id?"返回会话":p.name+" 诊断"}<i/><ArrowRight/></button>)}
	</nav>;
}

/** 关闭当前模态面板 */
const close = ()=>update({modal:undefined});

/** 展示独立插件的状态、扫描耗时和扩展声明 */
export function Plugins() {
	const catalog = useApp(s=>s.catalog);
	return <Dialog title="插件管理" onClose={close}><div className="plugins scroll">
		{catalog.plugins.map(p=><details key={p.id} open={p.status==="error"}>
			<summary><Boxes/>{p.name} <small>{p.version}</small><i/><small>{p.count ?? "—"} 项 · {duration(p.elapsed)}</small>
				<span className={p.status==="ready"?"success":"warn"}>{{ready:"就绪",loading:"扫描中",error:"异常",missing:"未安装"}[p.status]}</span></summary>
			<p className="note">{p.id} · {p.message || "无异常提示"}</p>
			{Object.entries(p.contributes ?? {}).map(([key,values])=><p className="note" key={key}>{key} · {values.map((v:{
				/** 插件声明标题 */
				title:string;
			})=>v.title).join("、")}</p>)}
		</details>)}
	</div><div className="bar"><small>本地插件由命令行安装和启用</small><i/><button onClick={()=>void discover(true)}><RefreshCw/>重新扫描</button></div></Dialog>;
}

/**
 * 全局命令面板提供跨视图搜索和快捷键帮助
 * @param props 工作台布局与主题操作
 */
export function Commands({theme,reset,focusLibrary}: {
	/** 切换主题 */
	theme:()=>void;

	/** 恢复布局 */
	reset:()=>void;

	/** 展开会话面板并聚焦搜索框 */
	focusLibrary:()=>void;
}) {
	const {catalog,data,at}=useApp();
	const [q,setQ]=useState("");
	const [index,setIndex]=useState(0);
	const ref=useRef<HTMLDivElement>(null);
	const results: [string,string,()=>void][]=[
		["定位会话","Ctrl + P",focusLibrary],
		["筛选活动","Ctrl + F",()=>document.getElementById("query")?.focus()],
		["切换主题","",theme],["重置布局","",reset],["插件管理","",()=>update({modal:"plugin"})],
		["重新读取快照","",()=>at.entry && open(at.entry,at.selected)],
		...views.map((view,i):[string,string,()=>void]=>["切换至"+view,"Alt + "+(i+1),()=>move({view},true)])
	];
	const search=q.toLowerCase().trim();
	const hits=results.filter(([title])=>title.includes(search));
	if (search) {
		const match=(s:string)=>s.toLowerCase().includes(search);
		for (const s of catalog.sessions.filter(s=>preferred(s) && match(s.title)).slice(0,12)) hits.push([s.title,s.agent,()=>open(preferred(s)!.id)]);
		for (const r of data?.rows.filter(r=>match(r.title+" "+(r.text ?? ""))).slice(0,36) ?? []) hits.push([r.title,"#"+r.sequence,()=>select(r.id,true,{view:"事件"})]);
		for (const f of data?.info.artifacts.filter(f=>match(f.path)).slice(0,12) ?? []) {
			const rev=data!.info.revisions.find(v=>v.artifact===f.id);
			if (rev) hits.push([f.path,"文件",()=>select(rev.entity,true,{view:"文件",version:rev.id})]);
		}
	}
	const run = (i:number)=>{
		const choice=hits[i];
		if (!choice) return;
		close();
		requestAnimationFrame(()=>choice[2]());
	};
	return <Dialog title="命令与搜索" onClose={close}>
		<div className="bar"><Search/><input placeholder="搜索会话、活动、文件和命令" value={q} onChange={e=>{setQ(e.target.value);setIndex(0);}} onKeyDown={e=>{
			if (e.key==="Enter") run(index);
			if (e.key!=="ArrowUp" && e.key!=="ArrowDown" || !hits.length) return;
			e.preventDefault();
			const next=(index+(e.key==="ArrowUp"?-1:1)+hits.length)%hits.length;
			setIndex(next);ref.current?.children[next]?.scrollIntoView({block:"nearest"});
		}}/></div>
		<div className="commands scroll" ref={ref}>
			{hits.map(([title,tip],i)=><button key={i} className="stretch" aria-pressed={i===index} onClick={()=>run(i)}><span className="truncate">{title}</span><i/><small>{tip}</small></button>)}
			{!hits.length && <p className="empty">没有匹配结果</p>}
		</div>
		<p className="note">↑ ↓ 选择　Enter 执行　Esc 关闭　Ctrl + K 命令面板</p>
		{!search && <details><summary>事件导航与筛选快捷键</summary>
			<p className="note">事件树 · ↑ ↓ 选择，← → 折叠和展开，Home / End 首尾定位</p>
			<p className="note">筛选框 · Enter 下一项，Shift + Enter 上一项，Esc 恢复原条件</p>
			<p className="note mono">type:tool　status:failed　duration:&gt;2s　agent:reviewer　file:price.ts</p>
		</details>}
	</Dialog>;
}
