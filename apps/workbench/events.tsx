import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { getCoreRowModel, useReactTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Checkbox } from "radix-ui";
import { Check, CaretDown, CaretRight, CaretUp, Alert, Columns, FlatList, Hierarchy, Search, X, groups } from "./icons.ts";
import type { Row } from "../../packages/engine/protocol.ts";
import { duration, elapsed, format, group, IconButton, Markdown, Popup, pref, ROW_HEIGHT, save, Status, Tabs, time } from "./display.tsx";
import { useDetail } from "./inspector.tsx";
import { inspect, move, restored, select, useApp, useMatches, views, type Loaded } from "./model.ts";
import { Files, Stats, type IView } from "./views.tsx";
import "./explorer.css";

const standard = [
	["title","名称",126], ["start","开始",112], ["duration","耗时",78], ["outcome","状态",64],
	["actor","执行者",104], ["kind","类型",94], ["sequence","序号",64]
] as const;
const defaults = ["start","duration","outcome"];

/**
 * 监听紧凑表格断点，让窄屏自定义列不影响桌面偏好
 * @param notify 宽度跨过断点时重新选择列配置
 */
function subscribeWidth(notify:()=>void) {
	const media = matchMedia("(max-width:560px)");
	media.addEventListener("change",notify);
	return ()=>media.removeEventListener("change",notify);
}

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
	const ids = new Set(items.map(r=>r.id));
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
 * 由表格管理可见列及排序状态，耗时、时钟域和层级顺序沿用工作台的投影规则
 * @param rows 匹配查询和区间的活动摘要
 * @param extensions 来源注册的列定义
 */
function useEventTable(rows: Row[], extensions: IView["extensions"]) {
	const order = useApp(s=>s.at.sort);
	const compact = useSyncExternalStore(subscribeWidth,()=>matchMedia("(max-width:560px)").matches);
	const [wide,setWide] = useState(()=>pref("columns",defaults));
	const [narrow,setNarrow] = useState(()=>pref("columns.compact",wide.filter(k=>k!=="start")));
	const visible = compact ? narrow : wide;
	const sorting: SortingState = order ? [{id:order.replace(/^-/,""),desc:order.startsWith("-")}] : [];

	// 插件字段使用独立前缀，避免与内置列同名
	const columns = useMemo<ColumnDef<Row>[]>(()=>{
		const fields = [...standard,...(extensions?.columns ?? []).map(c=>["$"+c.field,c.title,104] as const)];
		return fields.map(([id,header,size])=>({
			id,header,size,accessorFn:row=>value(row,id),enableHiding:id!=="title",sortDescFirst:false
		}));
	},[extensions]);
	const columnVisibility = Object.fromEntries(columns.map(c=>[c.id!, c.id==="title" || visible.includes(c.id!)]));

	// 只生成表头和列模型，虚拟行直接引用已有活动，避免重复构造十万个表格行对象
	return useReactTable({
		data:rows,columns,getCoreRowModel:getCoreRowModel(),manualSorting:true,enableMultiSort:false,
		state:{sorting,columnVisibility},
		onSortingChange:change=>{
			const [next] = typeof change==="function" ? change(sorting) : change;
			move({flat:true,sort:next ? (next.desc?"-":"")+next.id : ""});
		},
		onColumnVisibilityChange:change=>{
			const next = typeof change==="function" ? change(columnVisibility) : change;
			const keys = new Set(visible);

			// 保留其他来源的自定义列，即使当前插件没有注册同名字段
			for (const [key,enabled] of Object.entries(next)) {
				if (key==="title") continue;
				if (enabled) keys.add(key);
				else keys.delete(key);
			}
			const updated = [...keys];
			if (compact) setNarrow(updated);
			else setWide(updated);
			save(compact ? "columns.compact" : "columns",updated);
		}
	});
}

/**
 * 按列格式化摘要，状态沿用检查器和统计视图的图标语义
 * @param row 活动摘要
 * @param key 可见列键，如 `$stage`
 */
function cell(row:Row,key:string) {
	if (key==="start") return time(row);
	if (key==="duration") return duration(elapsed(row));
	if (key==="outcome") return <Status value={row.outcome}/>;
	return String(value(row,key) ?? "—");
}

/**
 * 控制事件列的显示，切换到其他视图时随工具栏一起关闭
 * @param props 可供切换的列定义及当前可见性
 */
function ColumnPicker({table}: {
	/** 当前事件表的列模型 */
	table: ReturnType<typeof useEventTable>;
}) {
	const [menu,setMenu] = useState(false);
	return <Popup label="自定义列" icon={Columns} open={menu} onOpenChange={setMenu}>
		{table.getAllLeafColumns().filter(c=>c.getCanHide()).map(c=><label key={c.id}>
			<Checkbox.Root className="checkbox" checked={c.getIsVisible()} onCheckedChange={checked=>c.toggleVisibility(checked===true)}>
				<Checkbox.Indicator><Check/></Checkbox.Indicator>
			</Checkbox.Root>
			{String(c.columnDef.header)}
		</label>)}
	</Popup>;
}

/**
 * 默认展示对话文本并收起辅助过程，选中后再读取完整内容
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
	const [,full,error] = useDetail(snapshot,current ? row.id : "");
	const key = group(row);
	const [label,icon] = groups[key]!;
	const message = key==="message";
	const body = full?.entity.text || row.text || (full?.entity.attributes && format(full.entity.attributes));

	return <article className="message" aria-current={current} data-entity={row.id} onClick={e=>{
		// 允许直接在正文中选择文字，避免复制时切换检查对象
		if (!window.getSelection()?.isCollapsed) return;
		e.currentTarget.closest<HTMLElement>("#events")?.focus({preventScroll:true});
		select(row.id);
	}}>
		<div className="row message-title">
			{icon}<b className="truncate">{String(row.attributes?.role ?? label)}</b>
			<span className="truncate" title={row.title}>{row.title}</span><i/>
			{row.outcome && <Status value={row.outcome}/>}<small className="mono">{time(row)}</small>
		</div>
		{body && (message ? <Markdown text={body}/> : current && <pre>{body}</pre>)}
		{current && error && <p className="note">{error}</p>}
	</article>;
}

/**
 * 虚拟化展示事件树和对话，将焦点留在滚动容器，避免选中的行卸载后无法继续按键导航
 * @param props 快照、命中结果、可见列及窄屏策略
 */
function Grid({data,rows,hits,table}: {
	/** 快照及其索引 */
	data: Loaded;

	/** 当前范围的活动 */
	rows: Row[];

	/** 区分搜索命中与为保持层级临时展示的活动 */
	hits: ReadonlySet<string>;

	/** 管理可见列和排序状态的表格 */
	table: ReturnType<typeof useEventTable>;
}) {
	const at = useApp(s=>s.at);
	const chat = at.view==="对话";
	const id = useId();
	const scroller = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);

	// 常规选择只移动焦点，不重建十万行的树形投影
	const show = at.reveal && ((!chat && !at.flat && at.folded.size) || !hits.has(at.selected)) ? at.selected : undefined;
	const items = useMemo(()=>outline(data,rows,at.folded,chat || at.flat,chat ? "" : at.sort,show),[data,rows,at.folded,chat,at.flat,at.sort,show]);
	const getKey = useMemo(()=> (index:number)=>items[index]![0].id,[items]);
	const list = useVirtualizer({
		count:items.length,getScrollElement:()=>scroller.current,estimateSize:()=>chat ? 68 : ROW_HEIGHT,
		overscan:12,getItemKey:getKey
	});
	const current = useMemo(()=>items.findIndex(([r])=>r.id===at.selected),[items,at.selected]);
	const virtual = list.getVirtualItems();

	// 前进或后退优先恢复原阅读位置，普通选择则让目标出现在可见区域
	useLayoutEffect(()=>{
		const pos = restored("scroll");
		if (pos!==undefined) list.scrollToOffset(pos);
		else if (current>=0) list.scrollToIndex(current,{align:"auto"});
		else list.scrollToOffset(0);
	},[current,at.selected,at.view,list]);

	/**
	 * 切换一个父节点的展开状态
	 * @param key 目标活动标识
	 */
	function fold(key:string) {
		const folded = new Set(at.folded);
		if (folded.has(key)) folded.delete(key);
		else folded.add(key);
		move({folded,reveal:false});
	}

	/**
	 * 在可见树中逐行导航，只有回车才要求展开独立检查器
	 * @param e 事件或对话列表接收的键盘事件
	 */
	function navigate(e:KeyboardEvent<HTMLDivElement>) {
		if (!items.length || e.altKey || e.ctrlKey || e.metaKey) return;
		const item = items[current];
		if (e.key==="ArrowLeft" || e.key==="ArrowRight") {
			if (chat || at.flat || !item) return;
			e.preventDefault();
			if (item[2] && item[3]===(e.key==="ArrowRight")) fold(item[0].id);
			else if (e.key==="ArrowRight" && item[2]) select(items[current+1]![0].id);
			else if (e.key==="ArrowLeft" && data.parent.has(at.selected)) select(data.parent.get(at.selected)!,true);
			return;
		}
		if (!["ArrowUp","ArrowDown","Home","End","Enter"].includes(e.key)) return;
		e.preventDefault();
		if (e.key==="Enter") {
			if (!item) select(items[0]![0].id);
			inspect();
			return;
		}
		const next = e.key==="Home" ? 0 : e.key==="End" ? items.length-1 : current+(e.key==="ArrowDown"?1:-1);
		select(items[Math.max(0,Math.min(items.length-1,next))]![0].id);
	}

	// 标题列占剩余空间，扩展列在列表内横向滚动，表头同步相同的水平偏移
	const columns = table.getVisibleLeafColumns();
	const fields = columns.slice(1);
	const template = {gridTemplateColumns:["minmax(0,1fr)",...fields.map(c=>c.getSize()+"px")].join(" ")};
	const minWidth = chat ? 0 : columns.reduce((sum,c)=>sum+c.getSize(),0);
	return <div className="grid-wrap">
		{!chat && <div className="event-header" ref={header} onScroll={e=>{
			if (scroller.current) scroller.current.scrollLeft=e.currentTarget.scrollLeft;
		}}>
			<div className="grid-head" style={{...template,minWidth}}>
				{columns.map(column=>{
					const sort = column.getIsSorted();
					const label = String(column.columnDef.header);
					return <button key={column.id} data-column={column.id} onClick={column.getToggleSortingHandler()}
						title={"按"+label+"排序，排序后平铺显示"} aria-label={label+(sort ? sort==="asc"?"，升序":"，降序" : "")}>
						<span className="truncate">{label}</span>{sort && (sort==="asc"?<CaretUp/>:<CaretDown/>)}
					</button>;
				})}
			</div>
		</div>}
		<div id="events" ref={scroller} tabIndex={0} role={chat?"list":"tree"} aria-label={chat?"对话内容":"事件列表"}
			aria-activedescendant={!chat && virtual.some(v=>v.index===current) ? id+current : undefined}
			className="scroll event-list" onKeyDown={navigate}
			onScroll={e=>{if (header.current) header.current.scrollLeft=e.currentTarget.scrollLeft;}}>
			{!items.length && <p className="empty">{data.rows.length?"没有匹配的活动":"该会话没有活动记录"}</p>}
			<div style={{height:list.getTotalSize(),position:"relative",minWidth}}>
				{virtual.map(v=>{
					const [row,level,children,closed] = items[v.index]!;
					const [title,icon] = groups[group(row)]!;
					const selected = row.id===at.selected;
					const style = {transform:"translateY("+v.start+"px)"};
					return chat ? <div key={v.key} ref={list.measureElement} data-index={v.index} style={style} className="virtual" role="listitem">
						<Message row={row} current={selected} snapshot={data.snap.id}/>
					</div> : <div key={v.key} id={id+v.index} className={"virtual event"+(hits.has(row.id)?"":" context")} style={{...style,...template}}
						role="treeitem" aria-selected={selected} aria-level={level+1} aria-expanded={children ? !closed : undefined} data-entity={row.id}
						onClick={()=>{scroller.current?.focus({preventScroll:true}); select(row.id);}}
						onDoubleClick={()=>children ? fold(row.id) : inspect()}>
						<div className="event-name" title={title+" · "+row.title} style={{paddingLeft:Math.min(level,6)*12+3}}>
							{children ? <button className="fold" tabIndex={-1} aria-label={closed?"展开":"折叠"} onClick={e=>{
								e.stopPropagation();
								scroller.current?.focus({preventScroll:true});
								fold(row.id);
							}}>{closed?<CaretRight/>:<CaretDown/>}</button> : <span className="fold"/>}
							{icon}<span className="truncate">{row.title}</span>
						</div>
						{fields.map(c=><span key={c.id} data-column={c.id} className={"truncate"+(c.id==="outcome"?"":" mono")}>
							{cell(row,c.id)}
						</span>)}
					</div>;
				})}
			</div>
		</div>
	</div>;
}

/**
 * 在活动查询和区间的交集上独立切换异常筛选，四个视图共用同一组命中
 * @param props 工作台索引、当前时钟及来源扩展
 */
export function Browser(props: Omit<IView,"rows">) {
	const {data,axis,extensions} = props;
	const at = useApp(s=>s.at);
	const {matches,searching} = useMatches(data.snap.id,at.query);
	const [previous,setPrevious] = useState("");
	const [jump,setJump] = useState<1|-1>();

	// 先按时钟域和查询取交集，再由同一份异常列表提供计数、过滤和跳转
	const matching = useMemo(()=>{
		if (!matches && !at.range) return data.rows;
		return data.rows.filter(row=>{
			if (matches && !matches.has(row.id)) return false;
			if (!at.range) return true;
			const point = axis.points.get(row.id);
			return point && point[0]<=at.range[1] && point[1]>=at.range[0];
		});
	},[data.rows,matches,axis,at.range]);
	const bad = useMemo(()=>matching.filter(r=>r.outcome==="failed" || r.outcome==="denied"),[matching]);
	const rows = at.exceptions ? bad : matching;
	const hits = useMemo(()=>new Set(rows.map(row=>row.id)),[rows]);
	const outside = !searching && !!at.selected && !hits.has(at.selected);
	const table = useEventTable(rows,extensions);

	/**
	 * 按执行顺序循环定位异常，同一序号的多个异常也能逐项访问
	 * @param back 是否向前查找
	 */
	function exception(back:boolean) {
		const index = bad.findIndex(r=>r.id===at.selected);
		const sequence = data.byId.get(at.selected)?.sequence ?? -Infinity;
		const next = index>=0 ? bad[(index+(back?-1:1)+bad.length)%bad.length] :
			back ? bad.findLast(r=>r.sequence<sequence) ?? bad.at(-1) : bad.find(r=>r.sequence>sequence) ?? bad[0];
		if (next) select(next.id,true,{view:"事件"});
	}

	/**
	 * 更新查询文本，保留独立设置的时间区间与异常条件
	 * @param q 结构化查询或自由文本，如 `type:command status:success`
	 */
	function query(q:string) {
		setJump(undefined);
		move({query:q,reveal:false});
	}

	// 输入后立即按回车时等本次查询返回，再在命中集合中定位
	useEffect(()=>{
		if (!jump || searching) return;
		setJump(undefined);
		if (!rows.length) return;
		const index = rows.findIndex(x=>x.id===at.selected);
		const next = index<0 ? jump===1?0:rows.length-1 : (index+jump+rows.length)%rows.length;
		select(rows[next]!.id,true);
	},[jump,searching,rows,at.selected]);

	const targets = ["type:tool","status:failed","duration:>2s","agent:","model:","file:",...(extensions?.fields ?? []).filter(f=>f.searchable).map(f=>f.id+":")];
	return <section className="browser">
		<Tabs items={views} label="分析视图" value={at.view} onChange={view=>move({view,reveal:true},true)} content={<>
			<div className="bar search">
				<div className="input">
					<Search/>
					<input id="query" type="search" list="syntax" aria-label="筛选活动" placeholder="筛选活动" value={at.query}
						onFocus={()=>setPrevious(at.query)} onChange={e=>query(e.target.value)}
						onKeyDown={e=>{
							if (e.nativeEvent.isComposing) return;
							if (e.key==="Escape") {
								e.preventDefault();
								e.stopPropagation();
								query(previous);
								e.currentTarget.blur();
							}
							if (e.key==="Enter") setJump(e.shiftKey?-1:1);
						}}/>
					{at.query && <IconButton label="清除筛选" icon={X} onClick={()=>{query("");document.getElementById("query")?.focus();}}/>}
				</div>
				<datalist id="syntax">{targets.map(v=><option key={v} value={v}/>)}</datalist>
				<small className="mono match-count" title="当前范围匹配数" role="status">{searching?"…":rows.length.toLocaleString()}</small>
				<button className="exceptions" aria-label="仅看异常" aria-pressed={at.exceptions} title="仅看异常（失败或拒绝）"
					onClick={()=>move({exceptions:!at.exceptions,reveal:false})}>
					<Alert className={bad.length && !searching ? "failed" : ""}/>异常 {searching?"…":bad.length.toLocaleString()}
				</button>
				<IconButton label="上一项异常" icon={CaretUp} disabled={!bad.length || searching} onClick={()=>exception(true)}/>
				<IconButton label="下一项异常" icon={CaretDown} disabled={!bad.length || searching} onClick={()=>exception(false)}/>
			</div>
			{at.view==="文件" ? <Files rows={rows} {...props}/> : at.view==="统计" ? <Stats rows={rows} {...props}/> :
				<Grid key={at.view} data={data} rows={rows} hits={hits} table={table}/>}
		</>}>
			{outside && <small className="outside" title="所选活动不在当前筛选范围内，不计入匹配数">筛选外</small>}
			{at.view==="事件" && <>
				<IconButton label={at.flat?"切换到层级视图":"切换到平铺视图"} icon={at.flat?Hierarchy:FlatList} onClick={()=>move({flat:!at.flat,sort:""})}/>
				<ColumnPicker table={table}/>
			</>}
		</Tabs>
	</section>;
}
