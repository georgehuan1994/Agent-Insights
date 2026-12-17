import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChartNoAxesCombined, ChevronDown, ChevronRight, ChevronUp, Columns3, Files as FilesIcon, Filter, List, ListTree, MessagesSquare, Search, X } from "lucide-react";
import type { Row } from "../../packages/engine/protocol.ts";
import { duration, elapsed, format, group, groups, IconButton, Markdown, outcomes, pref, save, time } from "./display.tsx";
import { useDetail } from "./inspector.tsx";
import { move, restored, select, useApp, useMatches, views, type Loaded } from "./model.ts";
import { Files, Stats, type IView } from "./views.tsx";

const icon = {事件:ListTree, 对话:MessagesSquare, 文件:FilesIcon, 统计:ChartNoAxesCombined};
const standard = [["start","开始"],["duration","耗时"],["outcome","状态"],["actor","执行者"],["kind","类型"],["sequence","序号"]] as const;

/**
 * 读取排序及自定义列使用的标量
 * @param item 对象摘要
 * @param column 列键，扩展字段以 $ 开头
 */
function value(item:Row,column:string) {
	if (column.startsWith("$")) return item.attributes?.[column.slice(1)];
	if (column==="duration") return elapsed(item);
	return item[column as keyof Row];
}

/**
 * 为每项保留确定的上级，循环归属不会进入无限递归
 * @param data 父级索引
 * @param items 筛选后的目标
 * @param folded 折叠项
 * @param flat 是否直接使用顺序展示
 * @param order 排序依据
 * @param show 强制展示的对象
 */
export function outline(data:Loaded,items:Row[],folded:Set<string>,flat:boolean,order:string,show?:string) {
	const result: [Row,number,boolean,boolean][] = [];
	const selected = new Set(items.map(r=>r.id));
	const ids = new Set(selected);
	const forced = new Set<string>();
	if (show && data.byId.has(show)) ids.add(show);
	if (flat) {
		const sorted = [...ids].map(id=>data.byId.get(id)!);
		const sign = order.startsWith("-") ? -1 : 1;
		const column = order.replace(/^-/,"");
		if (order) sorted.sort((a,b)=>{
			if (column==="start" && a.clock!==b.clock) return (a.clock ?? "unix").localeCompare(b.clock ?? "unix");
			const x=value(a,column), y=value(b,column);
			if (x===undefined || y===undefined) return +(x===undefined)-+(y===undefined);
			return sign*(typeof x==="number" && typeof y==="number" ? x-y : String(x).localeCompare(String(y)));
		});
		for (const row of sorted) result.push([row,0,false,false]);
		return result;
	}

	// 纳入命中目标的祖先，但不将祖先计入分析结果
	for (const id of ids) {
		const p = data.parent.get(id);
		if (p) ids.add(p);
	}
	for (let id=show; id && !forced.has(id); id=data.parent.get(id)) forced.add(id);
	const children = new Map<string,Row[]>();
	const stack: [Row,number][] = [];
	for (const row of data.rows) {
		if (!ids.has(row.id)) continue;
		const parent = data.parent.get(row.id);
		if (!parent) stack.push([row,0]);
		else {
			if (!children.has(parent)) children.set(parent,[]);
			children.get(parent)!.push(row);
		}
	}
	const seen = new Set<string>();
	stack.reverse();
	while (stack.length) {
		const [row,level] = stack.pop()!;
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const nested = children.get(row.id);
		const closed = folded.has(row.id) && (!forced.has(row.id) || row.id===show);
		result.push([row,level,!!nested,closed]);
		if (nested && !closed) {
			for (let i=nested.length-1;i>=0;i--) stack.push([nested[i]!,level+1]);
		}
	}
	return result;
}

/**
 * 折叠辅助过程，当前选择按需请求完整消息
 * @param props 对话条目和所属快照
 */
function Message({row,current,snapshot}: {
	/** 列表摘要 */
	row: Row;

	/** 当前是否选中 */
	current: boolean;

	/** 当前快照 */
	snapshot: string;
}) {
	const [,full] = useDetail(snapshot,current ? row.id : "");
	const key = group(row);
	const [label,Icon] = groups[key]!;
	const message = key==="message";
	const body = full?.entity.text || row.text || (full?.entity.attributes && format(full.entity.attributes));
	return <article aria-selected={current} onClick={()=>select(row.id)} data-entity={row.id}>
		<div className="row"><Icon style={{color:"var(--"+key+")"}}/><b className="truncate">{String(row.attributes?.role ?? label)} · {row.title}</b><i/><small className={row.outcome}>{time(row)}</small></div>
		{body && (message && !current ? <Markdown text={body}/> : current && <Markdown text={body}/>)}
	</article>;
}

/**
 * 虚拟化展示事件树和对话，键盘定位保留滚动上下文
 * @param props 过滤结果、列与轨道
 */
function Grid({data,rows,extensions}:IView) {
	const at=useApp(s=>s.at);
	const chat = at.view==="对话";
	const scroller = useRef<HTMLDivElement>(null);
	const [columns,setColumns] = useState(()=>pref<string[]>("columns",["start","duration","outcome"]));
	const [menu,setMenu] = useState(false);
	const fields = [...standard,...(extensions?.columns ?? []).map(c=>["$"+c.field,c.title] as const)];
	const visible = fields.filter(([k])=>columns.includes(k));
	const hits = useMemo(()=>new Set(rows.map(r=>r.id)),[rows]);
	// 常规选择只移动焦点，不重建十万行的树形投影
	const show = at.reveal && (at.folded.size || !hits.has(at.selected)) ? at.selected : undefined;
	const items = useMemo(()=>outline(data,rows,at.folded,chat || at.flat,chat ? "" : at.sort,show),[data,rows,at.folded,chat,at.flat,at.sort,show]);
	const getKey = useMemo(()=> (index:number)=>items[index]![0].id,[items]);
	const list = useVirtualizer({count:items.length,getScrollElement:()=>scroller.current,estimateSize:()=>chat ? 78 : 28,overscan:12,getItemKey:getKey});
	const current = useMemo(()=>items.findIndex(([r])=>r.id===at.selected),[items,at.selected]);
	useLayoutEffect(()=>{
		const pos=restored("scroll");
		if (pos!==undefined) list.scrollToOffset(pos);
		else if (current>=0) list.scrollToIndex(current,{align:"auto"});
		else list.scrollToOffset(0);
	},[current,at.selected,at.view,list]);
	const fold = (id:string) => {
		const folded=new Set(at.folded);
		if (folded.has(id)) folded.delete(id); else folded.add(id);
		move({folded,reveal:false});
	};
	const sort = (key:string) => {
		const order = key===at.sort ? "-"+key : "-"+key===at.sort ? "" : key;
		move({sort:order,flat:true});
	};
	const columnsPx=visible.map(([k])=>k==="start"?108:k==="duration"?82:k==="outcome"?56:94);
	const template = {gridTemplateColumns:"minmax(110px,1fr) "+columnsPx.map(n=>n+"px").join(" ")};
	const ordering = (k:string,title:string) => <button onClick={()=>sort(k)} title={"按"+title+"排序"}>{title}{at.sort===k ? <ChevronUp/> : at.sort==="-"+k ? <ChevronDown/> : null}</button>;
	return <div className="grid-wrap"><div className="grid-table" style={{minWidth:chat?0:columnsPx.reduce((a,b)=>a+b,128)}}>
		{!chat && <div className="grid-head" style={template}>
			<div className="row">{ordering("title","名称")}<i/>
				<IconButton label="自定义列" icon={Columns3} active={menu} onClick={()=>setMenu(!menu)}/>
			</div>{visible.map(([k,v])=><div key={k}>{ordering(k,v)}</div>)}
		</div>}
		{menu && <div className="popup">{fields.map(([k,v])=><label key={k}>
			<input type="checkbox" checked={columns.includes(k)} onChange={()=>{
				const next = columns.includes(k) ? columns.filter(c=>c!==k) : [...columns,k];
				setColumns(next); save("columns",next);
			}}/>{v}
		</label>)}<button onClick={()=>setMenu(false)}>完成</button></div>}
		<div id="events" ref={scroller} tabIndex={0} role={chat?"list":"tree"} aria-label={chat?"对话内容":"事件列表"} className="scroll" onKeyDown={e=>{
			if (!items.length || !["ArrowUp","ArrowDown","Home","End","ArrowLeft","ArrowRight","Enter"].includes(e.key)) return;
			e.preventDefault();
			const item=items[current];
			if (e.key==="ArrowLeft" || e.key==="ArrowRight") {
				if (item?.[2] && item[3]===(e.key==="ArrowRight")) fold(item[0].id);
				else if (e.key==="ArrowLeft" && data.parent.has(at.selected)) select(data.parent.get(at.selected)!,true);
				return;
			}
			const index = e.key==="Home"?0:e.key==="End"?items.length-1:Math.max(0,Math.min(items.length-1,current+(e.key==="Enter"?0:e.key==="ArrowDown"?1:-1)));
			select(items[index]![0].id);
		}}>
			{!items.length && <p className="empty">没有匹配的活动</p>}
			<div style={{height:list.getTotalSize(),position:"relative"}}>
				{list.getVirtualItems().map(v=>{
					const [row,level,children,closed] = items[v.index]!;
					const key = group(row);
					const [title,Icon] = groups[key]!;
					const selected = row.id===at.selected;
					const style = {transform:"translateY("+v.start+"px)"};
					return chat ? <div key={v.key} ref={list.measureElement} data-index={v.index} style={style} className="virtual">
						<Message row={row} current={selected} snapshot={data.snap.id}/>
					</div> : <div key={v.key} className={"virtual event"+(hits.has(row.id)?"":" context")} style={{...style,...template}}
						role="treeitem" aria-selected={selected} aria-level={level+1} aria-expanded={children ? !closed : undefined} data-entity={row.id}
						onClick={()=>{ scroller.current?.focus({preventScroll:true}); select(row.id); }} onDoubleClick={()=>children && fold(row.id)}>
						<div className="event-name" title={title+" · "+row.title} style={{paddingLeft:Math.min(level,8)*14+3}}>
							{children ? <button className="fold" tabIndex={-1} aria-label={closed?"展开":"折叠"} onClick={e=>{e.stopPropagation();fold(row.id);}}>{closed?<ChevronRight/>:<ChevronDown/>}</button> : <span className="fold"/>}
							<Icon style={{color:"var(--"+key+")"}}/><span className="truncate">{row.title}</span>
						</div>
						{visible.map(([k])=><span key={k} className={"truncate "+(k==="outcome"?row.outcome ?? "unknown":"mono")}>
							{k==="start"?time(row):k==="duration"?duration(elapsed(row)):k==="outcome"?row.outcome?outcomes[row.outcome]:"—":String(value(row,k) ?? "—")}
						</span>)}
					</div>;
				})}
			</div>
		</div>
	</div></div>;
}

/**
 * 将查询命中和用户框选统一应用于各个分析视图
 * @param props 工作台索引和可见时钟域
 */
export function Browser(props: Omit<IView,"rows">) {
	const {data,axis,extensions} = props;
	const at = useApp(s=>s.at);
	const {matches,searching} = useMatches(data.snap.id,at.query);
	const rows = useMemo(()=>data.rows.filter(row=>{
		if (matches && !matches.has(row.id)) return false;
		if (!at.range) return true;
		const point = axis.points.get(row.id);
		return point && point[0]<=at.range[1] && point[1]>=at.range[0];
	}),[data,matches,axis,at.range]);
	const bad = useMemo(()=>rows.filter(r=>r.outcome==="failed" || r.outcome==="denied"),[rows]);
	const exception = (back:boolean) => {
		const index = data.byId.get(at.selected)?.sequence ?? -Infinity;
		const next = back ? bad.findLast(r=>r.sequence<index) ?? bad.at(-1) : bad.find(r=>r.sequence>index) ?? bad[0];
		if (next) select(next.id,true,{view:"事件"});
	};
	const [previous,setPrevious] = useState("");
	const [jump,setJump] = useState<1|-1>();
	const query = (q:string)=>{
		setJump(undefined);
		move({query:q,reveal:false});
	};

	// 输入后立即按回车时等本次查询返回，再在命中集合中定位
	useEffect(()=>{
		if (!jump || searching) return;
		setJump(undefined);
		if (!rows.length) return;
		const index=rows.findIndex(x=>x.id===at.selected);
		const next=index<0 ? jump===1?0:rows.length-1 : (index+jump+rows.length)%rows.length;
		select(rows[next]!.id,true);
	},[jump,searching,rows,at.selected]);
	const targets = ["type:tool","status:failed","duration:>2s","agent:","model:","file:",...(extensions?.fields ?? []).filter(f=>f.searchable).map(f=>f.id+":")];
	return <section className="browser">
		<div className="bar tabs">
			{views.map(view=>{
				const Icon=icon[view];
				return <button key={view} aria-pressed={at.view===view} onClick={()=>move({view,reveal:true},true)}><Icon/>{view}</button>;
			})}
			<i/>{at.view==="事件" && <button aria-pressed={at.flat} title="切换树形和平铺列表" onClick={()=>move({flat:!at.flat,sort:""})}>{at.flat?<List/>:<ListTree/>}{at.flat?"平铺":"层级"}</button>}
		</div>
		<div className="bar search">
			<label className="input"><Search/><input id="query" type="search" list="syntax" aria-label="筛选活动" placeholder="筛选活动或输入 type:tool" value={at.query}
				onFocus={()=>setPrevious(at.query)} onChange={e=>query(e.target.value)}
				onKeyDown={e=>{
					if (e.key==="Escape") { e.preventDefault(); query(previous); e.currentTarget.blur(); }
					if (e.key==="Enter" && !e.nativeEvent.isComposing) setJump(e.shiftKey?-1:1);
				}}/></label>
			<datalist id="syntax">{targets.map(v=><option key={v} value={v}/>)}</datalist>
			<small className="mono" title="当前范围匹配数">{searching?"…":rows.length.toLocaleString()}</small>
			{(at.query || at.range) && <IconButton label="清除筛选" icon={X} onClick={()=>move({query:"",range:undefined,reveal:true})}/>}
			<button className={bad.length?"failed":""} title="仅显示失败的活动" aria-pressed={at.query==="status:failed"} onClick={()=>query(at.query==="status:failed"?"":"status:failed")}><Filter/>{bad.length} 异常</button>
			<IconButton label="上一项异常" icon={ChevronUp} disabled={!bad.length} onClick={()=>exception(true)}/>
			<IconButton label="下一项异常" icon={ChevronDown} disabled={!bad.length} onClick={()=>exception(false)}/>
		</div>
		{at.view==="文件" ? <Files rows={rows} {...props}/> : at.view==="统计" ? <Stats rows={rows} {...props}/> : <Grid key={at.view} rows={rows} {...props}/>}
	</section>;
}
