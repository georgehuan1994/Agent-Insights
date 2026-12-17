import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft, ArrowRight, ChevronRight, CircleAlert, Command, GitBranch, LockKeyhole, Moon, PanelLeft, PanelRight, Puzzle, RefreshCw, Sun, X } from "lucide-react";
import { boot, load, move, open, update, useApp, useSummary, views, type Loaded } from "./model.ts";
import { duration, IconButton, pref, save } from "./display.tsx";
import { Timeline, axisFor } from "./timeline.tsx";
import { Inspector } from "./inspector.tsx";
import { Browser } from "./events.tsx";
import { Commands, Library, Plugins } from "./library.tsx";
import type { Contributions } from "@agent-insights/sdk";

const standard = {left:246,right:340,height:0,nav:true,inspect:true,light:false};
/** 可独立恢复的布局尺寸与主题 */
type Layout = typeof standard;

/**
 * 拖动分隔线时约束工作区最小可阅读尺寸
 * @param props 分隔线方向及尺寸更新函数
 */
function Divider({side,size,set}: {
	/** 对应面板 */
	side:"left"|"right"|"height";

	/** 原始尺寸 */
	size:number;

	/** 更新面板尺寸 */
	set:(n:number)=>void;
}) {
	const horizontal=side==="height";
	const bound=(n:number)=>Math.max(horizontal?78:side==="left"?190:270,Math.min(n,horizontal?innerHeight-260:innerWidth*.44));
	return <div className={"divider "+side} role="separator" aria-orientation={horizontal?"horizontal":"vertical"} tabIndex={0} aria-valuenow={size}
		onKeyDown={e=>{
			if (/^Arrow/.test(e.key)) set(bound(size+(/Right|Down/.test(e.key)?12:-12)*(side==="right"?-1:1)));
		}}
		onDoubleClick={()=>set(standard[side])} onPointerDown={e=>{
			const start=horizontal?e.clientY:e.clientX;
			const drag=(event:PointerEvent)=>set(bound(size+((horizontal?event.clientY:event.clientX)-start)*(side==="right"?-1:1)));
			const stop=()=>{
				window.removeEventListener("pointermove",drag);
				window.removeEventListener("pointerup",stop);
				window.removeEventListener("pointercancel",stop);
				document.body.classList.remove("dragging");
			};
			document.body.classList.add("dragging");
			window.addEventListener("pointermove",drag);
			window.addEventListener("pointerup",stop);
			window.addEventListener("pointercancel",stop);
		}}/>;
}

/**
 * 视窗变动不改变用于计算执行概览的时钟域
 * @param props 布局、快照及来源扩展
 */
function Analysis({data,layout,resize,extensions}: {
	/** 已发布数据 */
	data:Loaded;

	/** 当前布局 */
	layout:Layout;

	/** 更新面板高度 */
	resize:(height:number)=>void;

	/** 插件配置 */
	extensions?:Contributions;
}) {
	const clock=useApp(s=>s.at.clock);
	useSummary(data.snap.id,data.info.pending);
	const axis=useMemo(()=>axisFor(data,clock),[data,clock]);
	const height=layout.height ? "min("+layout.height+"px, 52vh)" : "clamp(202px, 33vh, 282px)";
	return <main style={{gridTemplateRows:height+" 1px minmax(0,1fr)"}}>
		<Timeline data={data} axis={axis} extensions={extensions} light={layout.light}/>
		<Divider side="height" size={layout.height || Math.min(282,Math.max(202,innerHeight*.33))} set={resize}/>
		<Browser data={data} axis={axis} extensions={extensions}/>
	</main>;
}

/** 组装本机调试工作台，管理键盘、面板显隐与快照状态 */
function App() {
	const {at,catalog,busy,stale,error,data,drawer,modal,notice}=useApp();
	const [layout,setLayout]=useState(()=>({...standard,...pref("layout",standard)}));
	const [large,setLarge]=useState(false);
	const patch=(changes:Partial<Layout>)=>setLayout(old=>({...old,...changes}));
	const theme=()=>patch({light:!layout.light});
	const reset=()=>{setLayout({...standard,light:layout.light});setLarge(false);};
	const current=catalog.sessions.find(s=>s.entries.some(e=>e.id===at.entry));
	const extensions=catalog.plugins.find(p=>p.id===current?.plugin)?.contributes;
	const toggle=(pane:"nav"|"inspect",force=false)=>{
		setLarge(false);
		if (matchMedia("(max-width:900px)").matches) update({drawer:drawer===pane && !force?undefined:pane});
		else patch({[pane]:force || !layout[pane]});
	};
	const focusLibrary=()=>{
		toggle("nav",true);
		requestAnimationFrame(()=>document.getElementById("findSession")?.focus());
	};
	useEffect(()=>{save("layout",layout);},[layout]);
	useEffect(()=>{
		const key=(e:KeyboardEvent)=>{
			if (modal) return;
			if (e.key==="Escape") { update({drawer:undefined,notice:undefined}); setLarge(false); }
			if (e.altKey && /^[1-4]$/.test(e.key)) {
				e.preventDefault();move({view:views[+e.key-1]!,reveal:true},true);
			}
			if (!e.ctrlKey && !e.metaKey) return;
			switch (e.key.toLowerCase()) {
				case "k": update({modal:"command"}); break;
				case "p": focusLibrary(); break;
				case "f": document.getElementById("query")?.focus(); break;
				default:return;
			}
			e.preventDefault();
		};
		window.addEventListener("keydown",key);
		return ()=>window.removeEventListener("keydown",key);
	});
	const nav=layout.nav && !large;
	const right=layout.inspect && !!data;
	const width = (nav?"min("+layout.left+"px, 24vw) 1px ":"0 0 ")+"minmax(0,1fr) "+
		(right ? large ? "1px min(74vw, 1260px)" : "1px min("+layout.right+"px, 32vw)" : "0 0");
	const message=error || notice || (stale?"来源已更新，当前仍显示原快照":"");
	return <div className={"shell"+(layout.light?" light":"")}>
		<header className="bar">
			<div className="brand"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden><path d="M3 14V9m6 11V4m6 13V7m6 6v-2"/></svg><span>Agent Insights</span></div>
			<IconButton icon={PanelLeft} label="会话浏览器" active={nav} onClick={()=>toggle("nav")}/>
			<div className="row history-controls"><IconButton icon={ArrowLeft} label="后退" onClick={()=>history.back()}/><IconButton icon={ArrowRight} label="前进" onClick={()=>history.forward()}/></div>
			{current && <div className="crumb row"><small>{current.agent}</small><ChevronRight/><span className="truncate">{current.title}</span>
				{current.entries.length>1 && <><GitBranch/><select aria-label="执行入口" value={at.entry} onChange={e=>open(e.target.value)}>
					{current.entries.map((entry,i)=><option key={entry.id} value={entry.id}>{entry.title ?? "入口 "+(i+1)}</option>)}
				</select></>}
			</div>}
			<i/>
			<button className="command" title="命令面板" onClick={()=>update({modal:"command"})}><Command/><span>搜索或运行命令</span><kbd>Ctrl K</kbd></button>
			<IconButton icon={Puzzle} label="插件管理" onClick={()=>update({modal:"plugin"})}/>
			<IconButton icon={layout.light?Moon:Sun} label="切换主题" onClick={theme}/>
			<IconButton icon={PanelRight} label="检查器" disabled={!data} active={right} onClick={()=>toggle("inspect")}/>
		</header>
		{busy && <div className="progress"/>}
		{message && <div className="bar notice" role="status"><CircleAlert/>{message}
			{(stale || error) && at.entry && <button disabled={busy} onClick={()=>void load(at.entry)}><RefreshCw/>重新读取</button>}
			<IconButton label="关闭提示" icon={X} onClick={()=>update({notice:undefined,error:undefined,stale:false})}/>
		</div>}
		<div className={"workspace "+(nav?"nav-open ":"")+(right?"right-open ":"")+(drawer?"drawer-"+drawer:"")} style={{gridTemplateColumns:width}}>
			{drawer && <div className="mobile shade" onClick={()=>update({drawer:undefined})}/>}
			<Library/>
			<Divider side="left" size={layout.left} set={left=>patch({left})}/>
			{data ? <Analysis key={data.snap.id} data={data} layout={layout} resize={height=>patch({height})} extensions={extensions}/> :
				<div className="empty landing"><b>{busy?"正在加载本机会话…":"选择会话开始分析"}</b>
					<button onClick={()=>toggle("nav",true)}><PanelLeft/>会话浏览器</button>
					<button onClick={()=>update({modal:"plugin"})}><Puzzle/>查看插件状态</button></div>}
			<Divider side="right" size={layout.right} set={right=>patch({right})}/>
			{data && <Inspector data={data} extensions={extensions} large={large} toggle={()=>setLarge(!large)}/>}
		</div>
		<footer className="row"><LockKeyhole/>本机只读
			{data && <><span>{data.rows.length.toLocaleString()} 项活动</span><span>{data.info.actors.length} 位执行者</span>
				<button onClick={()=>move({view:"统计"},true)}><CircleAlert/>{data.info.diagnostics.length} 条诊断</button><i/>
				<span className="mono truncate" title={data.snap.id}>快照 {data.snap.id.slice(0,8)} · {duration(data.snap.elapsed)}</span></>}
			{busy && <span>加载中…</span>}
			{data?.info.pending && <span>分析中…</span>}
		</footer>
		{modal==="command" && <Commands theme={theme} reset={reset} focusLibrary={focusLibrary}/>}
		{modal==="plugin" && <Plugins/>}
	</div>;
}

createRoot(document.getElementById("root")!).render(<App/>);
boot();
