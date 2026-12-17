import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, Braces, ChevronLeft, ChevronRight, Files, GitCompare, Maximize2, Minimize2, Pin, X } from "lucide-react";
import type { Contributions, Entity, EvidenceRef, Inspector as Component, Measurement } from "@agent-insights/sdk";
import type { Detail, Related, Snapshot } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, format, group, groups, IconButton, Markdown, outcomes, time } from "./display.tsx";
import { api, inspectors, link, move, restored, select, update, useApp, open, type Baseline, type Loaded } from "./model.ts";

/**
 * 获取选中对象信息，异步核对其他来源时保持原阅读位置
 * @param snapshot 来源快照
 * @param entity 当前对象
 * @param side 状态边界
 * @param watching 是否正在阅读关联关系
 * @param generation 主动重新核对的代次
 */
export function useDetail(snapshot: string, entity: string, side = "after", watching=false, generation=0) {
	const [result,set] = useState<[string,Detail?,string?]>();
	const key = JSON.stringify([snapshot,entity,side,generation]);
	useEffect(() => {
		if (!entity) return;
		const controller = new AbortController();
		let timer: number;
		const read = async () => {
			try {
				const next = await api<Detail>("inspect", {snapshot,entity,side},controller.signal);
				if (controller.signal.aborted) return;
				set([key,next]);
				if (next.pending || watching && next.related.length) timer = window.setTimeout(read,next.pending ? 1200 : 4000);
			} catch (error) {
				if (!controller.signal.aborted) set([key,undefined,(error as Error).message]);
			}
		};
		void read();
		return () => { controller.abort(); clearTimeout(timer); };
	},[snapshot,entity,side,key,watching]);
	return result?.[0] === key ? result : [];
}

/**
 * 为长文本和嵌套值提供可复制的独立块
 * @param props 标签、内容及展示模式
 */
function Block({name,value,type}: {
	/** 字段名称 */
	name: string;

	/** 原值 */
	value: unknown;

	/** 渲染组件 */
	type?: Component["type"];
}) {
	const content = format(value);
	return <details open className="block"><summary>{name}<i /><CopyButton text={content} /></summary>
		{type === "markdown" ? <Markdown text={content}/> :
			type === "diff" ? <Patch text={content}/> :
			type === "table" && Array.isArray(value) ? <div className="table-wrap"><table><tbody>{value.map((row,i) =>
				<tr key={i}>{Object.entries(typeof row === "object" && row !== null ? row : {value:row}).map(([k,v]) =>
					<td key={k}><small>{k}</small> {format(v)}</td>)}</tr>)}</tbody></table></div> :
			<pre className={type}>{content}</pre>}</details>;
}

/**
 * 安全渲染纯文本差异，不解释插件中的终端指令
 * @param props 按行组织的补丁
 */
export function Patch({text}: {
	/** 补丁文本 */
	text: string;
}) {
	if (text.length > 300_000) return <pre>{text}</pre>;
	return <pre className="diff">{text.split("\n").map((s,i) => <div key={i} className={s.startsWith("-") ? "del" : s.startsWith("+") ? "add" : ""}>{s || " "}</div>)}</pre>;
}

/**
 * 在固定行数内寻找最近同步点，避免长输出比较时产生平方级内存占用
 * @param a 变更前文本
 * @param b 变更后文本
 */
export function diff(a: string,b: string) {
	if (a === b) return "内容一致";
	const left = a.split("\n"), right = b.split("\n");
	const out: string[] = [];
	let i=0,j=0;
	while (i < left.length || j < right.length) {
		if (left[i] === right[j]) {
			out.push("  "+left[i++]); j++;
			continue;
		}
		let n = 1;
		while (n<24 && i+n<left.length && j+n<right.length && left[i+n]!==right[j] && left[i]!==right[j+n]) n++;
		if (j===right.length || i<left.length && left[i+n]===right[j]) out.push("- "+left[i++]);
		else if (i===left.length || right[j+n]===left[i]) out.push("+ "+right[j++]);
		else {
			out.push("- "+left[i++]); out.push("+ "+right[j++]);
		}
	}
	return out.join("\n");
}

/**
 * 把离散证据组合为可检索的精确位置
 * @param ref 证据中的资源与块定位
 */
function address(ref: EvidenceRef) {
	return ref.path+(ref.line === undefined ? "" : ":"+ref.line)+(ref.block === undefined ? "" : "["+ref.block+"]")+
		(ref.offset === undefined ? "" : " @"+ref.offset)+(ref.pointer ? " "+ref.pointer : "");
}

/**
 * 在采集原文和结构化展示之间切换
 * @param props 对应证据
 */
export function Evidence({refData}: {
	/** 采集记录 */
	refData: EvidenceRef;
}) {
	const [pretty,setPretty] = useState(true);
	let formatted: string | undefined;
	try {
		if (refData.raw) formatted = JSON.stringify(JSON.parse(refData.raw),null,2);
	} catch {
		// 纯文本证据只提供原文
	}
	const pos = address(refData);
	const content = (pretty && formatted || refData.raw) ?? "此处只保留了定位信息";
	return <section className="proof">
		<div className="bar"><span className="mono">{pos}</span><i/><CopyButton text={pos}/></div>
		<div className="bar">
			{refData.projected && <span className="tag">投影</span>}
			{refData.masked && <span className="tag warn">已遮盖</span>}
			<i/>{formatted && <button aria-pressed={pretty} onClick={() => setPretty(!pretty)}><Braces/>{pretty ? "格式化" : "原文"}</button>}
			{refData.raw && <CopyButton text={content}/>}
		</div>
		<pre>{content}</pre></section>;
}

/**
 * 将已注册的计量、活动属性转换为独立的比较字段，避免与系统字段重名
 * @param entity 参与比较的对象
 * @param metrics 此对象的全部指标
 */
function comparable(entity:Entity,metrics:Measurement[]) {
	const values=new Map<string,unknown>(Object.entries({
		名称:entity.title, 类型:entity.kind, 执行者:entity.actor, 耗时:duration(elapsed(entity)),
		结果:entity.outcome ? outcomes[entity.outcome] : "—"
	}));
	for (const [k,v] of Object.entries(entity.attributes ?? {})) values.set("属性 · "+k,v);
	const readings=new Map<string,number[]>();
	for (const m of metrics) {
		const key=[m.metric,m.unit,m.mode,m.scope].join(" · ");
		if (!readings.has(key)) readings.set(key,[]);
		readings.get(key)!.push(m.value);
	}
	for (const [k,items] of readings) values.set(k,items.length===1?items[0]:items);
	return values;
}

/**
 * 并排展示类型与值，保留缺失、空字符串及空数组之间的区别
 * @param props 选中对象和比较基准各自的字段
 */
function ComparisonTable({left,right}: {
	/** 固定快照 */
	left: Map<string,unknown>;

	/** 当前快照 */
	right: Map<string,unknown>;
}) {
	const [changedOnly,setChanged] = useState(false);
	const pairs=[...new Set([...left.keys(),...right.keys()])].map(k=>{
		const a=left.get(k), b=right.get(k);
		const changed=JSON.stringify(a)!==JSON.stringify(b);
		return {k,a,b,changed};
	});
	const content=(value:unknown)=>{
		const raw=format(value);
		if (raw.length>350) return <details><summary>{raw.slice(0,60)}…</summary><pre>{raw}</pre><CopyButton text={raw}/></details>;
		return value==="" ? '""' : raw;
	};
	const count=pairs.filter(p=>p.changed).length;
	return <div className="compare">
		<div className="bar"><small>{count} 个字段有变化</small><i/><button aria-pressed={changedOnly} onClick={()=>setChanged(!changedOnly)}>仅看变化</button></div>
		<table><thead><tr><th>字段</th><th>基准</th><th>当前</th></tr></thead><tbody>
			{pairs.filter(p=>!changedOnly || p.changed).map(({k,a,b,changed}) => <tr key={k} className={changed ? "changed" : ""}>
				<th>{k}</th><td>{content(a)}</td><td>{content(b)}</td>
			</tr>)}
		</tbody></table>
	</div>;
}

/**
 * 并排比较选中对象的执行结果、属性和输出
 * @param props 固定基准和目前选中的执行对象
 */
function Compare({base,entity,metrics}: {
	/** 基准快照 */
	base: Baseline;

	/** 当前对象 */
	entity: Entity;

	/** 当前对象的计量 */
	metrics: Measurement[];
}) {
	const a = base.detail.entity, b = entity;
	const start=elapsed(a), end=elapsed(b);
	const delta=start!==undefined && end!==undefined ? end-start : undefined;
	return <details open className="comparison"><summary><GitCompare/>比较结果<i/>
		{delta!==undefined && <small>耗时 {delta>0?"+":""}{duration(delta)}</small>}</summary>
		<ComparisonTable left={comparable(a,base.measurements)} right={comparable(b,metrics)}/>
		{(a.text!==undefined || b.text!==undefined) && <Block name="正文差异" value={diff(a.text ?? "未记录",b.text ?? "未记录")} type="diff"/>}
	</details>;
}

/** 检查器的快照和插件声明 */
interface IInspector {
	/** 当前使用的快照 */
	data: Loaded;

	/** 插件声明 */
	extensions?: Contributions;
}

/**
 * 呈现执行详情、可检索的属性和来源提供的扩展
 * @param props 已解析的对象与快照
 */
function Properties({entity,data,extensions}: IInspector & {
	/** 选中的完整对象 */
	entity: Entity;
}) {
	const extra = entity.attributes ?? {};
	const blocks = extensions?.inspectors ?? [];
	const handled = new Set(blocks.flatMap(b => b.fields));
	const metrics = data.info.measurements.filter(m => m.subject===entity.id);
	const versions = data.info.revisions.filter(v => v.entity===entity.id);
	const actor = data.info.actors.find(a => a.id===entity.actor);
	const key = group(entity);
	const [label,Icon] = groups[key]!;
	return <>
		<div className="identity">
			<div className="row"><Icon style={{color:"var(--"+key+")"}}/><span>{label} · #{entity.sequence}</span><i/><span className={entity.outcome}>{entity.outcome ? outcomes[entity.outcome] : ""}</span></div>
			<h2>{entity.title}</h2>
		</div>
		<dl>
			<dt>类型</dt><dd>{entity.kind} · {entity.type}</dd>
			{entity.phase && <><dt>阶段</dt><dd>{entity.phase}</dd></>}
			{entity.actor && <><dt>执行者</dt><dd>{actor?.name ?? entity.actor}</dd></>}
			<dt>开始</dt><dd title={String(entity.start ?? "")}>{time(entity)} {entity.clock}</dd>
			<dt>耗时</dt><dd>{duration(elapsed(entity))}</dd>
			{metrics.map((m,i) => <div className="pair" key={i}><dt>{m.metric}</dt><dd>{m.value.toLocaleString()} {m.unit} · {m.mode}</dd></div>)}
		</dl>
		{versions.length>0 && <button className="stretch" onClick={() => {move({view:"文件",reveal:true},true);update({drawer:undefined});}}><Files/>{versions.length} 个文件版本<i/><ArrowRight/></button>}
		{entity.text && <Block name="正文" value={entity.text} type={key==="message" ? "markdown" : "code"}/>}
		{blocks.map(b => {
			const fields = b.fields.filter(k => Object.hasOwn(extra,k));
			if (!fields.length) return null;
			return <section key={b.id}><h3>{b.title}</h3>{fields.map(k => <Block key={k} name={k} type={b.type} value={extra[k]}/>)}</section>;
		})}
		{Object.entries(extra).filter(([k]) => !handled.has(k)).map(([k,v]) => <Block key={k} name={k} value={v}/>)}
		<Block name="对象标识" value={entity.id}/>
	</>;
}

/**
 * 按事件边界展示状态，文件只通过快照中的唯一版本键关联
 * @param props 此次检查的状态、原始归属和比较基准
 */
function StateView({detail,data,base}: IInspector & {
	/** 当前对象详情 */
	detail: Detail;

	/** 已固定的比较对象 */
	base?: Baseline;
}) {
	const side=useApp(s=>s.at.side);
	const entries=Object.entries(detail.state);
	const sideTitle=(value:string)=>value==="before"?"事件前":"事件后";
	return <>
		<div className="bar">
			{(["before","after"] as const).map(v=><button key={v} aria-pressed={side===v} onClick={()=>move({side:v},true)}>{sideTitle(v)}</button>)}
			<i/><small>#{detail.entity.sequence}</small>
		</div>
		<p className="note">仅展示可从已采集记录还原的状态，缺失项未知</p>
		{base && <details open><summary><GitCompare/>基准{sideTitle(base.side)}与当前{sideTitle(side)}</summary>
			<ComparisonTable left={new Map(Object.entries(base.detail.state))} right={new Map(entries)}/>
		</details>}
		<dl className="state-text">{entries.filter(([,value])=>!Array.isArray(value) && typeof value!=="object").map(([k,v])=>
			<div className="pair" key={k}><dt>{k}</dt><dd>{format(v)}</dd></div>
		)}</dl>
		{entries.map(([k,v])=>{
			if (!Array.isArray(v)) return typeof v==="object" ? <Block key={k} value={v} name={k}/> : null;
			return <details open key={k}><summary>{k}<small>{v.length}</small><i/><CopyButton text={format(v)}/></summary>
				{!v.length && <p className="note">暂无可显示的记录</p>}
				{v.map((item,i)=>{
					const version=typeof item?.版本==="string" ? data.info.revisions.find(r=>r.id===item.版本) : undefined;
					if (version) return <button className="relation" key={i} onClick={()=>{
						select(version.entity,true,{view:"文件",version:version.id});
						update({drawer:undefined});
					}}>
						<div className="row"><Files/>{item.路径}<i/><ArrowRight/></div>
						<small>{item.材料}{item.检查点 && " · "+item.检查点}{item.生效===false && " · 未生效"}</small>
					</button>;
					return <div key={i} className="state-item">{format(item)}</div>;
				})}
			</details>;
		})}
	</>;
}

/**
 * 本地关系与跨会话候选按各自确认程度展示
 * @param props 关系图和异步核对结果
 */
function Relationships({data,detail,recheck}: IInspector & {
	/** 当前对象的关联结果 */
	detail: Detail;

	/** 关系变化时清除失效标识并重新获取 */
	recheck:()=>void;
}) {
	const id = detail.entity.id;
	const relatives = data.info.relations.filter(r => r.from===id || r.to===id);
	const [checking,setChecking]=useState(false);
	const controller=useRef<AbortController|null>(null);
	useEffect(()=>()=>controller.current?.abort(),[data.snap.id,id]);

	// 点击前再核对两端版本，即使入口在请求期间变化也不自动打开新版本
	const follow=async (peer:Related)=>{
		const c=controller.current=new AbortController();
		const origin=useApp.getState().at;
		setChecking(true);
		try {
			const [changes,current]=await Promise.all([
				api<{
					/** 文件是否变化 */
					changed:boolean;
				}>("changes",{snapshot:peer.snapshot},c.signal),
				api<Detail>("inspect",{snapshot:data.snap.id,entity:id,side:origin.side},c.signal)
			]);
			if (changes.changed || !current.related.some(r=>r.entry===peer.entry && r.entity.id===peer.entity.id && r.snapshot===peer.snapshot && r.confidence===peer.confidence)) throw new Error();
			const checked=await api<Snapshot>("open",{entry:peer.entry},c.signal);
			if (checked.id!==peer.snapshot || checked.entry!==peer.entry) throw new Error();
			if (!c.signal.aborted && useApp.getState().at===origin) open(peer.entry,peer.entity.id,checked);
		} catch {
			if (!c.signal.aborted) {
				update({notice:"关联快照已变化或暂不可用，正在重新核对"});
				recheck();
			}
		} finally {
			if (!c.signal.aborted) setChecking(false);
		}
	};
	return <>
		<h3>执行关系 · {relatives.length}</h3>
		{relatives.map((r,i) => {
			const target = data.byId.get(r.from===id ? r.to : r.from);
			return <button className="relation" key={i} disabled={!target} onClick={() => target && select(target.id,true,{view:"事件"})}>
				<small>{r.from===id ? "下游" : "上游"} · {r.kind} · {r.confidence==="confirmed" ? "已确认" : "推断"}</small>
				<div className="row"><span className="truncate">{target?.title ?? "目标缺失"}</span><i/><ArrowRight/></div>
			</button>;
		})}
		<h3>跨来源记录 · {detail.related.length}</h3>
		{detail.pending && <p className="note">正在核对其他来源…</p>}
		{detail.notice && <p className="note">{detail.notice}</p>}
		{!detail.related.length && !detail.pending && !detail.notice && <p className="note">未找到可核对的关联记录</p>}
		{checking && <p className="note">正在验证快照…</p>}
		{detail.related.map(({entity,agent,confidence},i) => <section key={i}>
			<button className="relation" disabled={checking} onClick={() => void follow(detail.related[i]!)}>
				<small>{agent} · {confidence==="confirmed" ? "已确认" : "候选"} · {entity.phase ?? entity.type}</small>
				<div className="row">{entity.title}<i/><ArrowUpRight/></div>
			</button>
			{entity.text && <Block name="记录" value={entity.text}/>}
			{entity.evidence.map((ref,j) => <details key={j}><summary>关联证据 {j+1}</summary><Evidence refData={ref}/></details>)}
		</section>)}
	</>;
}

/**
 * 检查器跟随选择，比较基准保留其原有快照身份
 * @param props 数据来源与布局动作
 */
export function Inspector({data,extensions,large,toggle}: IInspector & {
	/** 是否已最大化 */
	large: boolean;

	/** 切换最大化 */
	toggle: () => void;
}) {
	const {at,base} = useApp();
	const {selected,panel,record,side} = at;
	const [generation,setGeneration] = useState(0);
	const [,detail,error] = useDetail(data.snap.id,selected,side,panel==="关联",generation);
	const ref = useRef<HTMLDivElement>(null);
	const evidence = detail?.entity.evidence ?? [];
	const active = evidence[record];
	const showSource = async () => {
		try {
			const result = await api<{
				/** 由快照定位的 VS Code 文件地址 */
				uri: string;
			}>("editor",{snapshot:data.snap.id,entity:selected,index:String(record)});
			const current = useApp.getState();
			if (current.data?.snap.id !== data.snap.id || current.at.selected !== selected || current.at.record !== record) return;
			if (result.uri.startsWith("vscode://file/")) window.location.assign(result.uri);
		} catch {
			update({notice:"源文件已变化或不可用，请刷新后重新定位"});
		}
	};
	const metrics = data.info.measurements.filter(m=>m.subject===selected);
	const pinned = base?.snapshot===data.snap.id && base.detail.entity.id===selected && base.side===side;
	useLayoutEffect(() => {
		if (detail && ref.current) ref.current.scrollTop = restored("inspector") ?? 0;
	},[selected,panel,record,!!detail,base]);
	return <aside className="inspector">
		<div className="bar tabs">
			{inspectors.map(p => <button key={p} aria-pressed={p===panel} onClick={() => move({panel:p},true)}>{p}{p==="关联" && !!detail?.related.length && <span className="dot"/>}</button>)}
			<i/><IconButton label={large?"还原检查器":"最大化检查器"} icon={large?Minimize2:Maximize2} onClick={toggle}/>
			<button className="mobile square" aria-label="关闭检查器" onClick={() => update({drawer:undefined})}><X/></button>
		</div>
		{base && <div className="bar pinned"><Pin/><span className="truncate" title={base.snapshot}>基准 #{base.detail.entity.sequence} · {base.detail.entity.title}</span><i/>
			{base.snapshot!==data.snap.id ? <small title={base.snapshot}>固定快照 {base.snapshot.slice(0,6)}</small> :
				<IconButton label="定位比较基准" icon={ArrowUpRight} onClick={()=>select(base.detail.entity.id,true,{side:base.side,view:"事件",panel:"详情"})}/>}
			<IconButton label="清除基准" icon={X} onClick={() => update({base:undefined})}/></div>}
		<div id="detail" ref={ref} className="scroll">
			{!detail ? <p className="empty">{!selected ? "选择活动以查看详情" : error ?? "正在加载…"}</p> : <>
				{panel==="详情" && <>
					{base && !pinned && <Compare base={base} entity={detail.entity} metrics={metrics}/>}
					{pinned && <p className="note">已固定为基准，选择另一项活动即可比较</p>}
					<Properties entity={detail.entity} data={data} extensions={extensions}/>
				</>}
				{panel==="状态" && <StateView data={data} detail={detail} base={pinned ? undefined : base}/>}
				{panel==="关联" && <Relationships data={data} detail={detail} recheck={()=>setGeneration(n=>n+1)}/>}
				{panel==="证据" && <>
					{evidence.length>0 && <div className="bar">
						<IconButton icon={ChevronLeft} label="上一条证据" disabled={record<=0} onClick={() => move({record:record-1},true)}/>
						<select aria-label="证据位置" value={record} onChange={e => move({record:+e.target.value},true)}>{evidence.map((r,i) => <option key={i} value={i}>{i+1} / {evidence.length} · {r.label ?? address(r)}</option>)}</select>
						<IconButton icon={ChevronRight} label="下一条证据" disabled={record>=evidence.length-1} onClick={() => move({record:record+1},true)}/>
					</div>}
					{active && /\.(?:jsonl?|log|txt|ndjson)$/i.test(active.path) && <button
						title="本机原文件可能含有工作台已遮盖的内容" onClick={()=>void showSource()}><ArrowUpRight/>在 VS Code 打开原文件</button>}
					{active ? <Evidence refData={active}/> : <p className="empty">{evidence.length ? "证据定位已失效" : "此对象没有附加证据"}</p>}
				</>}
			</>}
		</div>
		<div className="bar inspect-foot">
			<button disabled={!detail || pinned} onClick={() => detail && update({base:{snapshot:data.snap.id,entry:at.entry,detail,side,measurements:metrics}})}><GitCompare/>{pinned?"当前基准":base?"替换基准":"设为比较基准"}</button>
			<i/><small>定位链接</small><CopyButton text={location.origin+location.pathname+link(at)}/>
		</div>
	</aside>;
}
