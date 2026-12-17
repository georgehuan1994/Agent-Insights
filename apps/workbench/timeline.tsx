import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Bookmark, ChartGantt, FoldVertical, Focus, Maximize, Minus, Plus, SlidersHorizontal, X } from "lucide-react";
import type { Contributions } from "@agent-insights/sdk";
import type { Row } from "../../packages/engine/protocol.ts";
import { duration, group, groups, IconButton, pref, save } from "./display.tsx";
import { move, select, useApp, useViewport, type Interval, type Loaded } from "./model.ts";

/** 单个时钟域内的坐标及事件索引 */
export interface Axis {
	/** 轴类型 */
	name: string;

	/** 可切换的其它时钟 */
	clocks: string[];

	/** 当前所有可比较的坐标 */
	points: Map<string, Interval>;

	/** 可缩放的完整区间 */
	full: Interval;
}

/**
 * 独立时钟禁止按时间拼接，未计时活动总能在顺序轴中访问
 * @param data 分析快照
 * @param clock 用户选择的时钟域
 */
export function axisFor(data: Loaded, clock?: string): Axis {
	const domains = new Map<string, number>();
	for (const row of data.rows) {
		const key = row.clock ?? "unix";
		if (row.start !== undefined) domains.set(key, (domains.get(key) ?? 0) + 1);
	}
	const clocks = [...domains].sort((a,b) => b[1]-a[1]).map(([key]) => key);
	const primary = clocks[0] ?? "";
	const preferred = (domains.get(primary) ?? 0) >= data.rows.length * 0.5 && primary ? primary : "sequence";
	clocks.push("sequence");
	const name = clock && clocks.includes(clock) ? clock : preferred;
	const points = new Map<string, Interval>();
	let lo = Infinity, hi = -Infinity;
	for (const [i,row] of data.rows.entries()) {
		if (name !== "sequence" && (row.start === undefined || (row.clock ?? "unix") !== name)) continue;
		const start = name === "sequence" ? i + 1 : row.start!;
		const end = name === "sequence" ? start : Math.max(start, row.end ?? start + (row.duration ?? 0));
		lo = Math.min(lo, start);
		hi = Math.max(hi, end);
		points.set(row.id, [start,end]);
	}
	return { name, clocks, points, full: points.size ? [lo,Math.max(hi,lo+1)] : [0,1] };
}

/** 轨道条目，数值非空时绘制读数 */
type Sample = [Row, Interval, number?];

/** 时间有序的小块，缩小到单个像素后保留峰值和异常 */
interface Bucket {
	/** 包含的最早起点 */
	start: number;

	/** 包含的最晚终点 */
	end: number;

	/** 原始样本，精确命中测试和放大绘制共用 */
	items: Sample[];

	/** 峰值所在的样本 */
	peak: Sample;

	/** 是否有失败或权限拒绝 */
	failed: boolean;
}

/** 同一轨道的所有绘制数据 */
interface TrackData {
	/** 本地轨道标识 */
	key: string;

	/** 面板标题 */
	title: string;

	/** 可按时间定位的采样值 */
	items: Sample[];

	/** 按时间分组的可见性索引 */
	buckets: Bucket[];

	/** 数值轨道的参考最大值 */
	max: number;

	/** 是否含失败或拒绝结果 */
	failed: boolean;
}

/**
 * 聚合到标准轨道并保留插件扩展轨道
 * @param data 当前数据
 * @param axis 单一时钟域
 * @param extensions 插件配置
 */
function tracks(data: Loaded, axis: Axis, extensions?: Contributions) {
	const tracks = new Map<string, TrackData>();
	/**
	 * 追加绘图采样
	 * @param key 轨道键
	 * @param title 轨道标题
	 * @param row 对象
	 * @param value 可选计量值
	 */
	function add(key: string, title: string, row: Row, value?: number) {
		const point = axis.points.get(row.id);
		if (!point) return;
		const track = tracks.get(key) ?? { key, title, items: [] as Sample[], buckets: [], max: 1, failed:false };
		track.items.push([row,point,value]);
		if (row.outcome==="failed" || row.outcome==="denied") track.failed=true;
		track.max = Math.max(track.max, value ?? 0);
		tracks.set(key,track);
	}
	for (const row of data.rows) {
		const key = group(row);
		// 同一语义下的插件轨道覆盖默认轨道，避免重复绘制同一次活动
		const matching=extensions?.tracks?.filter(t=>t.type!=="counter" && t.kind===row.kind) ?? [];
		if (!matching.length) add(key,groups[key]![0],row);
		for (const ext of matching) add("ext." + ext.id,ext.title,row);
	}
	for (const metric of data.info.measurements) {
		const entity = data.byId.get(metric.subject);
		if (!entity) continue;
		const ext = extensions?.tracks?.find(t => t.type === "counter" && t.metric === metric.metric);
		const title = ext?.title ?? extensions?.metrics?.find(m => m.id === metric.metric)?.title ?? metric.metric;
		add("metric." + metric.metric, title, entity, metric.value);
	}
	// 拖动和缩放只遍历相交的块，选中对象时复用同一索引
	for (const track of tracks.values()) {
		track.items.sort((a,b)=>a[1][0]-b[1][0]);
		for (let i=0;i<track.items.length;i+=24) {
			const items = track.items.slice(i,i+24);
			const start = items[0]![1][0];
			let end = start;
			let peak = items[0]!;
			let failed = false;
			for (const sample of items) {
				end = Math.max(end,sample[1][1]);
				if ((sample[2] ?? 0) > (peak[2] ?? 0)) peak=sample;
				if (sample[0].outcome==="failed" || sample[0].outcome==="denied") failed=true;
			}
			track.buckets.push({ start,end,items,peak,failed });
		}
	}
	const rank = Object.keys(groups);
	return [...tracks.values()].sort((a,b) => (rank.indexOf(a.key)+1 || 99) - (rank.indexOf(b.key)+1 || 99));
}

/**
 * 防止视窗移出数据边界
 * @param from 新起点
 * @param width 新长度
 * @param full 时钟完整区间
 */
function clamp(from: number,width: number,full: Interval): Interval {
	const size = Math.min(full[1]-full[0], Math.max(1,width));
	const start = Math.max(full[0], Math.min(full[1]-size,from));
	return [start,start+size];
}

/** 概览绘图数据 */
interface ITimeline {
	/** 本次执行的完整数据 */
	data: Loaded;

	/** 当前时钟 */
	axis: Axis;

	/** 已注册的轨道和字段 */
	extensions?: Contributions;

	/** 是否使用浅色方案 */
	light: boolean;
}

/**
 * 仅对当前时钟进行缩放和刷选，保留分析区间
 * @param props 概览绘图数据
 */
export function Timeline({ data, axis, extensions, light }: ITimeline) {
	const at = useApp(s => s.at);
	const canvas = useRef<HTMLCanvasElement>(null);
	const [width,setWidth] = useState(400);
	const [room,setRoom] = useState(146);
	const [marks,setMarks] = useState<string[]>([]);
	const [hover,setHover] = useState("");
	const [brush,setBrush] = useState<Interval>();
	const [hide,setHide] = useState(() => pref<string[]>("hide",[]));
	const [menu,setMenu] = useState(false);
	const [expanded,setExpanded] = useState(false);
	const [order,setOrder] = useState(()=>pref<string[]>("order",[]));
	const [drag,setDrag] = useState<[number,Interval,boolean]>();
	const all = useMemo(() => {
		const list=tracks(data,axis,extensions);
		const rank=(key:string)=>order.includes(key)?order.indexOf(key):order.length;
		return list.sort((a,b)=>rank(a.key)-rank(b.key));
	},[data,axis,extensions,order]);
	const reorder = (i:number, to:number) => {
		const keys=all.map(t=>t.key);
		[keys[i],keys[to]]=[keys[to]!,keys[i]!];
		setOrder(keys); save("order",keys);
	};
	const visible = useMemo(() => all.filter(t => !hide.includes(t.key)),[all,hide]);
	const rowHeight=20;
	const capacity=Math.max(1,Math.floor((room-23)/rowHeight));
	const chart = useMemo(() => {
		if (expanded || capacity>=visible.length) return visible;
		const show = new Set([...visible.filter(t=>t.failed), ...visible.slice(0,capacity)].slice(0,capacity));
		return visible.filter(t=>show.has(t));
	},[visible,expanded,capacity]);
	const sequence = axis.name === "sequence";
	const viewport = useViewport();
	const [a,b] = viewport ? clamp(viewport[0],viewport[1]-viewport[0],axis.full) : axis.full;
	const pan = (start:number,span:number) => useViewport.setState(clamp(start,span,axis.full),true);
	const labelWidth = width > 540 ? 110 : 80;
	const unit = Math.max(width-labelWidth-15,1)/(b-a);
	const height = 23 + chart.length*rowHeight;
	const coord = (x: number) => a + Math.max(0,Math.min(b-a,(x-labelWidth)/unit));
	const fmt = (n: number) => sequence ? "#" + Math.round(n) : duration(n-axis.full[0]);
	const zoom = (factor: number,center = (a+b)/2) => pan(center-(center-a)*factor,(b-a)*factor);
	const focus = () => {
		const point = axis.points.get(at.selected);
		if (!point) return;
		const size = Math.max((point[1]-point[0])*2,sequence ? 12 : 1000);
		pan((point[0]+point[1]-size)/2,size);
	};
	useLayoutEffect(() => {
		const observer = new ResizeObserver(entries => {
			setWidth(Math.round(entries[0]!.contentRect.width));
			setRoom(Math.round(entries[0]!.contentRect.height));
		});
		observer.observe(canvas.current!.parentElement!);
		return () => observer.disconnect();
	},[]);
	useEffect(() => {
		const el = canvas.current!;
		const wheel = (e: WheelEvent) => {
			if (!e.ctrlKey && !e.shiftKey && expanded && height > el.parentElement!.clientHeight) return;
			e.preventDefault();
			if (e.shiftKey || e.deltaX) pan(a+(e.deltaX || e.deltaY)/unit,b-a);
			else zoom(e.deltaY < 0 ? .8 : 1.25,coord(e.offsetX));
		};
		el.addEventListener("wheel",wheel,{passive:false});
		return () => el.removeEventListener("wheel",wheel);
	});
	const extent = brush ?? at.range;
	useLayoutEffect(() => {
		const node = canvas.current!;
		const dpr = devicePixelRatio || 1;
		// 仅尺寸变化时重建画布缓冲，平移与缩放复用现有像素空间
		if (node.width !== Math.round(width*dpr)) node.width = Math.round(width*dpr);
		if (node.height !== Math.round(height*dpr)) node.height = Math.round(height*dpr);
		const ctx = node.getContext("2d")!;
		ctx.setTransform(dpr,0,0,dpr,0,0);
		ctx.clearRect(0,0,width,height);
		const pos = (n: number) => labelWidth + (n-a)*unit;
		const style = getComputedStyle(node);
		const color = (name: string) => style.getPropertyValue("--"+name).trim() || style.getPropertyValue("--accent");
		const grid = color("line");
		const steps = Math.max(2,Math.floor((width-labelWidth)/93));
		ctx.font = "11px Consolas, monospace";
		for (let i = 0;i<=steps;i++) {
			const n = a+i*(b-a)/steps;
			const left = Math.floor(pos(n));
			ctx.fillStyle = grid;
			ctx.fillRect(left,20,1,height-20);
			ctx.fillStyle = color("muted");
			ctx.textAlign = !i ? "left" : i === steps ? "right" : "center";
			ctx.fillText(fmt(n),left,14);
		}
		ctx.textAlign = "left";
		chart.forEach((track,i) => {
			const y = 23+i*rowHeight;
			const tint = color(track.key);
			ctx.fillStyle = grid;
			ctx.fillRect(0,y-3,width,1);
			ctx.fillStyle = tint;
			ctx.fillRect(11,y+3,3,10);
			ctx.fillStyle = color("muted");
			ctx.font = "12px 'Segoe UI','Microsoft YaHei',sans-serif";
			ctx.fillText(track.title,21,y+12,labelWidth-31);
			ctx.fillStyle = tint;
			ctx.globalAlpha = .76;
			const pixels = new Set<number>();
			const failed: number[] = [];
			for (const bucket of track.buckets) {
				if (bucket.start>b) break;
				if (bucket.end<a) continue;
				if (bucket.start>=a && bucket.end<=b && (bucket.end-bucket.start)*unit<1) {
					const left=Math.floor(pos(bucket.start));
					if (bucket.failed) failed.push(left);
					const v=bucket.peak[2];
					if (v===undefined && pixels.has(left)) continue;
					pixels.add(left);
					const h=v===undefined ? 11 : Math.max(1,v/track.max*15);
					ctx.fillRect(left,y+14-h,3,h);
					continue;
				}
				for (const [item,[x1,x2],v] of bucket.items) {
					if (x1>b || x2<a) continue;
					const left = Math.floor(pos(Math.max(a,x1)));
					if (item.outcome === "failed" || item.outcome === "denied") failed.push(left);
					const size = Math.max(3,pos(Math.min(b,x2))-left);
					if (size < 4 && pixels.has(left) && v === undefined) continue;
					pixels.add(left);
					const h = v === undefined ? 11 : Math.max(1,v/track.max*15);
					ctx.fillRect(left,y+14-h,size,h);
				}
			}
			ctx.globalAlpha = 1;
			ctx.fillStyle = color("danger");
			failed.forEach(x => ctx.fillRect(x,y,4,16));
		});
		if (extent && extent[1]>=a && extent[0]<=b) {
			const left = pos(Math.max(a,extent[0]));
			ctx.globalAlpha = .17;
			ctx.fillStyle = color("accent");
			ctx.fillRect(left,21,pos(Math.min(b,extent[1]))-left,height-21);
			ctx.globalAlpha = 1;
		}
		for (const id of marks) {
			const t=axis.points.get(id)?.[0];
			if (t===undefined || t<a || t>b) continue;
			const x=Math.floor(pos(t));
			ctx.fillStyle=color("warm");
			ctx.fillRect(x,20,1,height-20);
			ctx.fillRect(x,20,6,5);
		}
		const point = axis.points.get(at.selected);
		if (point && point[0]>=a && point[0]<=b) {
			const x = Math.round(pos(point[0]));
			ctx.fillStyle = color("accent");
			ctx.fillRect(x,19,1.5,height-19);
			ctx.beginPath();
			ctx.moveTo(x-5,19); ctx.lineTo(x+5,19); ctx.lineTo(x,25);
			ctx.fill();
		}
	},[chart,a,b,width,height,light,extent,at.selected,axis,unit,labelWidth,marks]);
	const hit = (x:number,y:number) => {
		const track = chart[Math.floor((y-20)/rowHeight)];
		if (!track || x < labelWidth) return [];
		const point = coord(x);
		const hits: Sample[] = [];
		for (const bucket of track.buckets) {
			if (bucket.start > point+3/unit) break;
			if (bucket.end < point-4/unit) continue;
			for (const item of bucket.items) if (item[1][0]<=point+3/unit && item[1][1]>=point-4/unit) hits.push(item);
		}
		return hits;
	};
	const [cluster,setCluster] = useState<Sample[]>([]);
	const [limit,setLimit] = useState(80);
	return <section className="timeline">
		<div className="bar">
			<ChartGantt /><b>执行概览</b>
			<select value={axis.name} aria-label="时钟域" onChange={e => move({clock:e.target.value,range:undefined,window:undefined})}>
				{axis.clocks.map(name => <option key={name} value={name}>{name === "sequence" ? "顺序轴" : name === "unix" ? "时间轴" : name}</option>)}
			</select>
			{at.range && <button className="tag" title="清除分析区间" onClick={() => move({range:undefined})}>{fmt(at.range[0])} – {fmt(at.range[1])}<X /></button>}
			<i />
			{visible.length > capacity && <button title="展开所有轨道" onClick={() => setExpanded(!expanded)}><FoldVertical />{expanded ? "折叠" : "+"+(visible.length-capacity)}</button>}
			<IconButton label="标记当前活动" icon={Bookmark} active={marks.includes(at.selected)} disabled={!axis.points.has(at.selected)}
				onClick={()=>setMarks(marks.includes(at.selected)?marks.filter(x=>x!==at.selected):[...marks,at.selected])}/>
			<IconButton label="管理轨道" icon={SlidersHorizontal} onClick={() => setMenu(!menu)} active={menu} />
			<IconButton label="缩小" icon={Minus} onClick={() => zoom(1.5)} />
			<IconButton label="放大" icon={Plus} onClick={() => zoom(.65)} />
			<IconButton label="聚焦当前对象" icon={Focus} disabled={!axis.points.has(at.selected)} onClick={focus} />
			<IconButton label="返回全局" icon={Maximize} onClick={() => useViewport.setState(undefined,true)} />
		</div>
		{menu && <div className="popup">{all.map((t,i) => <div className="row" key={t.key}><label><input type="checkbox" checked={!hide.includes(t.key)} onChange={() => {
			const keys = hide.includes(t.key) ? hide.filter(x=>x!==t.key) : [...hide,t.key];
			setHide(keys); save("hide",keys); setExpanded(true);
		}} />{t.title} <i />{t.items.length}</label>
			<IconButton label="上移" icon={ArrowUp} disabled={!i} onClick={()=>reorder(i,i-1)}/>
			<IconButton label="下移" icon={ArrowDown} disabled={i===all.length-1} onClick={()=>reorder(i,i+1)}/>
		</div>)}{marks.map(id=><button key={id} onClick={()=>{select(id,true);setMenu(false);}}><Bookmark/><span className="truncate">{data.byId.get(id)?.title}</span></button>)}<button onClick={() => setMenu(false)}>完成</button></div>}
		{cluster.length > 0 && <div className="popup"><button onClick={() => setCluster([])}>命中 {cluster.length} 项 <X /></button>{cluster.slice(0,limit).map(([row],i) => <button key={i} onClick={() => { select(row.id,true); setCluster([]); }}><span className="truncate">{row.sequence} · {row.title}</span></button>)}
			{cluster.length>limit && <button onClick={()=>setLimit(limit+80)}>显示更多</button>}
		</div>}
		<div className="canvas-wrap">
			<canvas ref={canvas} role="img" aria-label="执行轨道，事件可在下方表格逐项定位" style={{height}}
				onPointerDown={e => { canvas.current!.setPointerCapture(e.pointerId); setDrag([e.nativeEvent.offsetX,[a,b],e.shiftKey]); }}
				onPointerMove={e => {
					const x = e.nativeEvent.offsetX;
					if (drag) {
						if (drag[2]) pan(drag[1][0]+(drag[0]-x)/unit,b-a);
						else setBrush([coord(Math.min(x,drag[0])),coord(Math.max(x,drag[0]))]);
					}
					const matches = hit(x,e.nativeEvent.offsetY);
					setHover(matches.length > 1 ? fmt(coord(x))+" · "+matches.length+" 项" : matches[0]?.[0].title ?? "");
				}}
				onPointerLeave={() => setHover("")}
				onPointerCancel={() => { setDrag(undefined); setBrush(undefined); }}
				onPointerUp={e => {
					const x = e.nativeEvent.offsetX;
					if (drag && Math.abs(drag[0]-x) < 4) {
						const matches = hit(x,e.nativeEvent.offsetY);
						if (matches.length===1) select(matches[0]![0].id,true);
						else { setLimit(80); setCluster(matches); }
					} else if (brush) move({ range: sequence ? [Math.round(brush[0]),Math.round(brush[1])] : brush,reveal:false });
					setDrag(undefined); setBrush(undefined);
				}}
				onDoubleClick={focus} />
		</div>
		<div className="timeline-hint truncate">{hover || `${axis.points.size.toLocaleString()} / ${data.rows.length.toLocaleString()} 项 · 拖选分析区间　滚轮缩放　Shift + 拖动平移`}</div>
	</section>;
}
