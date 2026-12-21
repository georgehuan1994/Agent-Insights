import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Command } from "cmdk";
import { ArrowRight, CaretDown, CaretRight, Filter, Folder, GitBranch, Refresh, Search, Star, Diagnostics, X } from "./icons.ts";
import { AgentLogo } from "./agent-logos.tsx";
import { ActivityCaption } from "./chat.tsx";
import { activityLabel } from "./conversation.ts";
import type { SessionRow } from "../../packages/engine/protocol.ts";
import { Dialog, duration, IconButton, modifier, Popup, pref, save, Summary } from "./display.tsx";
import { discover, load, move, open, preferred, select, update, useApp, views } from "./model.ts";
import "./explorer.css";

/** 按展示顺序关联内置来源的插件 ID 和快捷筛选名称 */
const quickAgents = [["codex","Codex"],["claude","Claude"],["copilot","Copilot"]] as const;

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

/** 以项目或收藏为单位的目录分组 */
interface Group {
	/** 稳定分组键，区分收藏组与同名项目 */
	key:string;

	/** 项目路径或系统分组名 */
	title:string;

	/** 按最近使用时间排列的会话 */
	items:SessionRow[];
}

/**
 * 按客户端、项目和来源筛选原生会话或宿主诊断入口
 * @param props 会话列表的关闭操作
 */
export function Library({onClose}: {
	/** 关闭会话浏览器 */
	onClose:()=>void;
}) {
	const catalog = useApp(s=>s.catalog);
	const entry = useApp(s=>s.at.entry);

	// 从关联或链接打开 UED 记录后仍展示普通会话，只恢复有独立入口的诊断分类
	const diagnostic = catalog.plugins.filter(p=>p.diagnostic && p.id!=="ued");
	const [initial] = useState(()=>catalog.sessions.find(s=>s.diagnostic && diagnostic.some(p=>p.id===s.plugin) && s.entries.some(e=>e.id===entry)));

	// 快捷按钮与更多筛选共用插件 ID，其他插件仍可通过下拉菜单选择
	const agents = catalog.plugins.filter(p=>!p.diagnostic);
	const [text,setText] = useState("");
	const [plugin,setPlugin] = useState("");
	const [client,setClient] = useState("");
	const [workspace,setWorkspace] = useState("");
	const [extra,setExtra] = useState(false);
	const [kind,setKind] = useState<string>(initial?.diagnostic ?? "");
	const [period,setPeriod] = useState(0);
	const [host,setHost] = useState(initial?.plugin ?? "");
	const [favorites,setFavorites] = useState(()=>pref<string[]>("stars",[]));
	const [collapsed,setCollapsed] = useState(new Set<string>());
	const scroller = useRef<HTMLDivElement>(null);
	const filterCount = [kind,client,workspace,period,plugin].filter(Boolean).length;
	const quickSelected = quickAgents.some(([id])=>id===plugin);

	/**
	 * 重置来源相关的条件，切换诊断模式时同时清空搜索文本
	 * @param mode 诊断分类，常规会话省略
	 */
	function resetFilters(mode?:string) {
		setKind(mode ?? "");
		setWorkspace("");
		setClient("");
		setPeriod(0);
		setPlugin("");
		if (mode!==undefined) setText("");
	}

	// 先筛选和排序，再折叠分组，目录总数不受折叠状态影响
	const {groups,count} = useMemo(()=>{
		const groups = new Map<string,Group>();
		const stars = new Set(favorites);
		const search = text.trim().toLowerCase();
		const cutoff = Date.now()-period*86400000;
		const active = catalog.sessions.filter(s=>{
			if (host ? s.plugin!==host || s.diagnostic!==kind : s.diagnostic || plugin && plugin!==s.plugin) return false;
			if (client && client!==s.client || workspace && workspace!==s.workspace || period && (s.updatedAt ?? 0)<cutoff) return false;
			if (!host && !search && !kind && (s.parent || s.archived)) return false;
			if (kind==="children" && !s.parent || kind==="archived" && !s.archived || kind==="unavailable" && s.entries.length || kind==="star" && !stars.has(preferred(s)?.id ?? "")) return false;
			return !search || [s.title,s.workspace,s.agent,s.client,s.id].join(" ").toLowerCase().includes(search);
		}).sort((a,b)=>(b.updatedAt ?? 0)-(a.updatedAt ?? 0));

		// 收藏组始终在前，普通项目即便取名为「收藏」也保留独立分组
		for (const row of active) {
			const star = stars.has(preferred(row)?.id ?? "");
			const key = star ? "stars" : "workspace:"+(row.workspace ?? "");
			const title = star ? "收藏" : row.workspace || (host?"诊断记录":"未指定项目");
			if (!groups.has(key)) groups.set(key,{key,title,items:[]});
			groups.get(key)!.items.push(row);
		}
		return {groups:[...groups.values()].sort((a,b)=>+(b.key==="stars")-+(a.key==="stars")),count:active.length};
	},[catalog,host,kind,text,plugin,client,workspace,period,favorites]);

	const items = useMemo(()=>{
		const visible:(Group|SessionRow)[] = [];
		for (const group of groups) {
			visible.push(group);
			if (!collapsed.has(group.key)) for (const row of group.items) visible.push(row);
		}
		return visible;
	},[groups,collapsed]);
	const getKey = useMemo(()=> (index:number)=>{
		const row = items[index]!;
		return "items" in row ? "group:"+row.key : JSON.stringify([row.plugin,row.id]);
	},[items]);
	const virtual = useVirtualizer({
		count:items.length,getScrollElement:()=>scroller.current,getItemKey:getKey,
		estimateSize:index=>"items" in items[index]! ? 30 : 50,overscan:8
	});

	// 修改筛选后从第一项开始，避免沿用上一次搜索留下的滚动位置
	useLayoutEffect(()=>{virtual.scrollToOffset(0);},[text,kind,client,workspace,period,plugin,host,virtual]);

	// 刷新时链接中的入口可能早于目录到达，等目录包含该会话后再定位，后续加载其他来源时不打断手动滚动
	const revealed = useRef("");
	useLayoutEffect(()=>{
		if (!entry || entry===revealed.current) return;
		const index = items.findIndex(row=>!("items" in row) && row.entries.some(e=>e.id===entry));
		if (index<0) return;
		revealed.current=entry;
		virtual.scrollToIndex(index,{align:"auto"});
	},[entry,catalog,virtual]);

	/**
	 * 提取常规会话中存在的候选值
	 * @param field 需要列举的目录字段
	 */
	function distinct(field:"workspace"|"client") {
		return [...new Set(catalog.sessions.filter(s=>!s.diagnostic).map(s=>s[field]).filter(Boolean))].sort();
	}

	/**
	 * 切换目录分组的展开状态
	 * @param key 当前目录内的分组键
	 */
	function toggleGroup(key:string) {
		const next = new Set(collapsed);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		setCollapsed(next);
	}

	/**
	 * 在虚拟目录完成滚动后聚焦相应行，方向键仅移动焦点，回车再打开会话
	 * @param index 展开列表中从 0 开始的行号
	 */
	function focusRow(index:number) {
		if (index<0 || index>=items.length) return;
		virtual.scrollToIndex(index,{align:"auto"});
		requestAnimationFrame(()=>scroller.current?.querySelector<HTMLElement>('[data-index="'+index+'"] .session-action')?.focus({preventScroll:true}));
	}

	/**
	 * 用上下键移动目录焦点，用左右键控制项目分组
	 * @param e 目录列表接收的键盘事件
	 */
	function navigate(e:KeyboardEvent<HTMLDivElement>) {
		const node = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
		if (!node || e.altKey || e.ctrlKey || e.metaKey) return;
		const index = Number(node.dataset.index);
		const row = items[index]!;
		if (e.key==="ArrowRight" || e.key==="ArrowLeft") {
			if ("items" in row) {
				if (collapsed.has(row.key)===(e.key==="ArrowRight")) toggleGroup(row.key);
				else if (e.key==="ArrowRight") focusRow(index+1);
			} else if (e.key==="ArrowLeft") focusRow(items.findLastIndex((item,i)=>i<index && "items" in item));
		} else if (e.key==="ArrowUp" || e.key==="ArrowDown") focusRow(index+(e.key==="ArrowDown"?1:-1));
		else if (e.key==="Home" || e.key==="End") focusRow(e.key==="Home" ? 0 : items.length-1);
		else return;
		e.preventDefault();
	}

	return <nav className="library" aria-label={host?"宿主诊断":"会话"}>
		<div className="bar library-head">
			<b>{host?"宿主诊断":"会话"}</b><small>{count.toLocaleString()}</small><i/>
			<IconButton label="重新扫描目录" icon={Refresh} onClick={()=>void discover(true)}/>
			<IconButton label="关闭会话浏览器" icon={X} onClick={onClose}/>
		</div>
		<div className="filter-box">
			<div className="row">
				<div className="input"><Search/>
					<input type="search" id="findSession" placeholder="搜索会话、项目" aria-label="搜索会话" value={text}
						onChange={e=>{setText(e.target.value);setCollapsed(new Set());}}
						onKeyDown={e=>{
							if (e.nativeEvent.isComposing) return;
							if (e.key==="Escape" && text) {
								e.preventDefault();
								e.stopPropagation();
								setText("");
							}
							if (e.key==="ArrowDown" || e.key==="Enter") {
								e.preventDefault();
								const first = items.findIndex(row=>!("items" in row));
								if (e.key==="Enter" && first>=0) {
									const target = preferred(items[first] as SessionRow);
									if (target) open(target.id);
									else focusRow(first);
								} else focusRow(Math.max(0,first));
							}
						}}/>
					{text && <IconButton label="清除会话搜索" icon={X} onClick={()=>{
						setText("");
						document.getElementById("findSession")?.focus();
					}}/>}
				</div>
				{!host && <Popup label="更多筛选" icon={Filter} open={extra} onOpenChange={setExtra}>
					<div className="session-filters">
						<label>Agent<select aria-label="Agent" value={plugin} onChange={e=>setPlugin(e.target.value)}>
							<option value="">全部 Agent</option>
							{agents.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
						</select></label>
						<label>客户端<select aria-label="客户端" value={client} onChange={e=>setClient(e.target.value)}>
							<option value="">全部客户端</option>{distinct("client").map(c=><option key={c}>{c}</option>)}
						</select></label>
						<label>项目<select aria-label="项目" value={workspace} onChange={e=>setWorkspace(e.target.value)}>
							<option value="">全部项目</option>{distinct("workspace").map(c=><option key={c}>{c}</option>)}
						</select></label>
						<label>时间<select aria-label="时间" value={period} onChange={e=>setPeriod(+e.target.value)}>
							<option value={0}>全部日期</option>{[1,7,30].map(n=><option key={n} value={n}>最近 {n} 天</option>)}
						</select></label>
						<label>状态<select aria-label="状态" value={kind} onChange={e=>setKind(e.target.value)}>
							<option value="">常规会话</option><option value="all">全部会话</option><option value="star">已收藏</option>
							<option value="archived">已归档</option><option value="children">子代理</option><option value="unavailable">无法打开</option>
						</select></label>
						<button disabled={!filterCount} onClick={()=>resetFilters()}>重置筛选</button>
					</div>
				</Popup>}
			</div>
			{host ? <select aria-label="诊断类别" value={kind} onChange={e=>setKind(e.target.value)}>
				<option value="window">窗口日志</option><option value="session">宿主会话</option><option value="files">文件追踪</option>
			</select> : <div className="agent-filters" role="group" aria-label="按 Agent 筛选">
				{quickAgents.map(([id,label])=><button key={id} data-plugin={id} aria-pressed={plugin===id}
					disabled={!agents.some(p=>p.id===id)} onClick={()=>setPlugin(plugin===id?"":id)}>
					<AgentLogo plugin={id}/>{label}
				</button>)}
			</div>}
			{/* 只有快捷按钮已标明的条件时，省去重复摘要，避免会话列表上下跳动 */}
			{!host && filterCount>(quickSelected?1:0) && <button className="filter-summary" onClick={()=>resetFilters()} title="清除会话筛选">
				已应用 {filterCount} 项筛选 <X/>
			</button>}
		</div>
		<div className="scroll sessions" ref={scroller} onKeyDown={navigate}>
			{!items.length && <p className="empty">{catalog.plugins.some(p=>p.status==="loading") ? "正在发现会话…" : "没有匹配的会话"}</p>}
			<div style={{height:virtual.getTotalSize(),position:"relative"}}>
				{virtual.getVirtualItems().map(v=>{
					const row = items[v.index]!;
					const style = {transform:"translateY("+v.start+"px)"};
					if ("items" in row) {
						const closed = collapsed.has(row.key);
						const name = row.title.split(/[\\/]/).filter(Boolean).at(-1) ?? row.title;
						return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual">
							<button className="session-action folder" title={row.title} aria-expanded={!closed} onClick={()=>toggleGroup(row.key)}>
								{closed?<CaretRight/>:<CaretDown/>}
								{row.key==="stars"?<Star weight="fill"/>:<Folder weight="duotone"/>}
								<span className="truncate">{name}</span><i/><small>{row.items.length}</small>
							</button>
						</div>;
					}
					const target = preferred(row)?.id;
					const star = !!target && favorites.includes(target);
					return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual session">
						<button className="session-action" data-entry={target} aria-current={row.entries.some(e=>e.id===entry)}
							title={row.notice || row.title} onClick={()=>target ? open(target) : update({notice:row.notice ?? "此记录没有可用的入口"})}>
							<span className="row"><span className="truncate">{row.title}</span><i/><small>{stamp(row.updatedAt)}</small></span>
							<span className="row session-meta">
								<span className="badge agent-badge" data-plugin={row.plugin} title={row.agent}>
									<AgentLogo plugin={row.plugin}/><span className="truncate">{row.agent}</span>
								</span>
								{row.client && <span className="badge client-badge truncate" title={row.client}>{row.client}</span>}
								{row.entries.length>1 && <GitBranch/>}{!target && <small className="warn">不可用</small>}
							</span>
						</button>
						{target && <IconButton className="star" label={star?"取消收藏":"收藏"} active={star} icon={Star} onClick={()=>{
							const next = star?favorites.filter(k=>k!==target):[...favorites,target];
							setFavorites(next);
							save("stars",next);
						}}/>}
					</div>;
				})}
			</div>
		</div>
		{diagnostic.map(p=><button key={p.id} className="stretch diag" aria-pressed={host===p.id} onClick={()=>{
			const next = host===p.id?"":p.id;
			setHost(next);
			resetFilters(next?"window":"");
			setCollapsed(new Set());

			// 只在进入宿主诊断时自动定位首个可用窗口
			const target = catalog.sessions.find(s=>s.plugin===next && s.diagnostic==="window" && preferred(s));
			if (target) open(preferred(target)!.id);
		}}><Diagnostics/>{host===p.id?"返回会话":p.name+" 诊断"}<i/><ArrowRight/></button>)}
	</nav>;
}

/** 关闭当前模态面板 */
function close() {
	update({modal:undefined});
}

/** 展示各来源的扫描状态、耗时和已注册的界面扩展 */
export function Plugins() {
	const catalog = useApp(s=>s.catalog);
	const labels = new Map([["fields","字段"],["metrics","指标"],["tracks","轨道"],["columns","事件列"],["inspectors","检查器"]]);
	return <Dialog title="插件管理" onClose={close}>
		<div className="plugins scroll">
			{catalog.plugins.map(p=><details key={p.id} open={p.status==="error"}>
				<Summary>
					<span className="truncate">{p.name}</span><small>{p.version}</small><i/>
					<small>{p.count ?? "—"} 项 · {duration(p.elapsed)}</small>
					<span className={p.status==="error"?"failed":p.status==="loading"?"warn":""}>
						{{ready:"就绪",loading:"扫描中",error:"异常",missing:"未安装"}[p.status]}
					</span>
				</Summary>
				<p className="note">{p.id}{p.message && " · "+p.message}</p>
				{Object.entries(p.contributes ?? {}).map(([key,values])=><p className="note" key={key}>
					{labels.get(key) ?? key} · {values.map((v:{
						/** 插件声明的扩展项名称 */
						title:string;
					})=>v.title).join("、")}
				</p>)}
			</details>)}
			{!catalog.plugins.length && <p className="empty">尚未发现插件</p>}
		</div>
		<div className="bar"><small>通过命令行安装和启用插件</small><i/><button onClick={()=>void discover(true)}><Refresh/>重新扫描</button></div>
	</Dialog>;
}

/** 在同一搜索面板中可运行的命令或可定位的对象 */
type Choice = [title:string, hint:string, run:()=>void, caption?:ReactElement];

/**
 * 统一呈现匹配的操作、会话、活动和文件，按组保留原始顺序
 * @param props 搜索结果及分组名称
 */
function Results({name,items}: {
	/** 命令分组的可见名称 */
	name:string;

	/** 当前查询命中的候选项 */
	items:Choice[];
}) {
	if (!items.length) return null;
	return <Command.Group heading={name}>
		{items.map(([title,hint,run,caption],index)=><Command.Item key={index} value={name+"-"+index} title={caption ? title : undefined} onSelect={()=>{
			// 等模态焦点约束解除后再聚焦工作台，避免命令执行后焦点退回弹窗
			close();
			requestAnimationFrame(()=>run());
		}}>
			{caption ?? <><span className="truncate">{title}</span><i/></>}{hint && <small>{hint}</small>}
		</Command.Item>)}
	</Command.Group>;
}

/**
 * 用命令面板跨视图搜索，正文只检索已载入的摘要
 * @param props 工作台布局与主题操作
 */
export function Commands({theme,reset,focusLibrary,focusQuery}: {
	/** 切换主题 */
	theme:()=>void;

	/** 恢复布局 */
	reset:()=>void;

	/** 展开会话面板并聚焦搜索框 */
	focusLibrary:()=>void;

	/** 显示分析视图并聚焦活动筛选框 */
	focusQuery:()=>void;
}) {
	const {catalog,data,at} = useApp();
	const [q,setQ] = useState("");
	const search = q.toLowerCase().trim();
	const actions:Choice[] = [
		["定位会话",modifier+"P",focusLibrary],
		["切换主题","",theme],["重置布局","",reset],["插件管理","",()=>update({modal:"plugin"})]
	];
	if (data) actions.splice(1,0,["筛选活动",modifier+"F",focusQuery]);
	if (at.entry) actions.push(["重新读取快照","",()=>void load(at.entry)]);
	const tabs = data ? views.map((view,i):Choice=>["切换至"+view,"Alt + "+(i+1),()=>move({view,reveal:true},true)]) : [];

	// 各类结果独立限量，长会话只遍历到命中上限，不为未显示的候选创建节点
	const sessions:Choice[] = [], events:Choice[] = [], files:Choice[] = [];
	if (search) {
		for (const row of catalog.sessions) {
			const target = preferred(row);
			if (target && row.title.toLowerCase().includes(search)) sessions.push([row.title,row.agent,()=>open(target.id)]);
			if (sessions.length===12) break;
		}
		if (data) for (const row of data.rows) {
			if (row.title.toLowerCase().includes(search) || row.text?.toLowerCase().includes(search) ||
				typeof row.attributes?.sourceType==="string" && row.attributes.sourceType.toLowerCase().includes(search) ||
				typeof row.attributes?.preview==="string" && row.attributes.preview.toLowerCase().includes(search)) {
				// 上下文命中项沿用执行记录的分栏和保护标签，悬停仍可查看完整的单行说明
				const caption = row.kind==="context" ? <ActivityCaption row={row} chat={data.chat}/> : undefined;
				events.push([activityLabel(row,data.chat),"#"+row.sequence,()=>select(row.id,true,{view:at.view==="对话"?"对话":"事件"}),caption]);
			}
			if (events.length===36) break;
		}
		for (const file of data?.info.artifacts ?? []) {
			if (!file.path.toLowerCase().includes(search)) continue;
			const rev = data?.info.revisions.find(v=>v.artifact===file.id);
			if (rev) files.push([file.path,"",()=>select(rev.entity,true,{view:"文件",version:rev.id})]);
			if (files.length===12) break;
		}
	}

	return <Dialog title="命令与搜索" onClose={close}>
		<Command label="命令与搜索" shouldFilter={false} loop className="commands">
			<div className="input"><Search/><Command.Input placeholder="搜索命令、会话、活动和文件" value={q} onValueChange={setQ}/></div>
			<Command.List label="命令与搜索结果" className="scroll">
				<Command.Empty className="empty">没有匹配结果</Command.Empty>
				<Results name="命令" items={actions.filter(([title])=>title.includes(search))}/>
				<Results name="视图" items={tabs.filter(([title])=>title.includes(search))}/>
				<Results name="会话" items={sessions}/>
				<Results name="活动" items={events}/>
				<Results name="文件" items={files}/>
			</Command.List>
		</Command>
		<div className="command-help">
			<p className="note">↑ ↓ 选择　Enter 执行　Esc 关闭</p>
			{!search && <details><Summary>事件导航与筛选快捷键</Summary>
				<p className="note">事件树 · ↑ ↓ 选择，← → 折叠和展开，Home / End 首尾定位，Enter 打开检查器</p>
				<p className="note">筛选框 · Enter 下一项，Shift + Enter 上一项，Esc 恢复原条件</p>
				<p className="note mono">type:tool　status:failed　duration:&gt;2s　agent:reviewer　file:price.ts</p>
			</details>}
		</div>
	</Dialog>;
}
