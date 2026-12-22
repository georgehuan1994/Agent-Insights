import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import { Collapsible, ToggleGroup } from "radix-ui";
import { ArrowRight, BracketsCurly, CaretLeft, CaretRight, ExternalLink, fileIcon, Compare as CompareIcon, Maximize, Restore, Pin, Terminal, TextOutput, X, groups } from "./icons.ts";
import { InspectorCode, previewValue } from "./inspector-code.tsx";
import { InspectorPatch } from "./inspector-patch.tsx";
import { records, ToolDeclarations, WorldChanges } from "./context-details.tsx";
import { activityBlocks, activityFields, ActivityValue, IndexTiming } from "./activity-details.tsx";
import { activityTitle } from "./conversation.ts";
import type { IContributions, IEntity, IEvidenceRef, IInspector as Component, IMeasurement } from "@agent-insights/sdk";
import type { IDetail, IRelated, ISnapshot } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, format, group, IconButton, Markdown, outcomes, Status, Tabs, time, Summary } from "./display.tsx";
import { api, inspectors, link, move, restored, select, update, useApp, open, type IBaseline, type ILoaded } from "./model.ts";
import "./detail.css";

// 仅在查看补丁时加载差异表和配套样式，避免阻塞会话首屏
const DiffView = lazy(() => import("./patch.tsx"));

/** 预览图标与文本标签共同区分不同类型的工具内容 */
const previewIcons = { command: Terminal, output: TextOutput, json: BracketsCurly, patch: CompareIcon };

// 命令、补丁和输出优先展开，简短的定位信息与退出状态归入活动属性
const primary = ["command", "cmd", "changes", "patch", "input", "arguments", "output", "stdout", "stderr", "aggregated_output"];
const metadata = new Map([
	["exitCode", "退出码"], ["exit_code", "退出码"], ["cwd", "工作目录"], ["path", "文件路径"],
	["sourceType", "原始类型"], ["sourceRole", "原始角色"], ["contentKind", "内容来源"], ["phase", "回复阶段"],
	["human", "用户输入"], ["model", "模型"], ["effort", "推理强度"], ["toolCount", "声明条目数"], ["full", "完整快照"],
	["approval", "审批策略"], ["sandbox", "沙箱限制"], ["rootTurn", "根轮次"]
]);

/**
 * 获取选中对象信息，异步核对其他来源时保持原阅读位置
 * @param snapshot 来源快照
 * @param entity 当前对象
 * @param side 状态边界
 * @param watching 是否正在阅读关联关系
 * @param generation 主动重新核对的代次
 */
export function useDetail(snapshot: string, entity: string, side = "after", watching = false, generation = 0) {
	const [result, set] = useState<[string, IDetail?, string?]>();
	const key = JSON.stringify([snapshot, entity, side, generation]);
	useEffect(() => {
		if (!entity) return;
		const controller = new AbortController();
		let timer: number;

		/** 查询当前活动，关联核对尚未结束或当前正在阅读关联时定期更新 */
		const read = async () => {
			try {
				const next = await api<IDetail>("inspect", { snapshot, entity, side }, controller.signal);
				if (controller.signal.aborted) return;
				set([key, next]);
				if (next.pending || watching && next.related.length) timer = window.setTimeout(read, next.pending ? 1200 : 4000);
			} catch (error) {
				if (!controller.signal.aborted) set([key, undefined, (error as Error).message]);
			}
		};
		void read();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [snapshot, entity, side, key, watching]);
	return result?.[0] === key ? result : [];
}

/**
 * 为长文本和嵌套值提供可复制的独立块
 * @param props 标签、内容及展示模式
 */
function Block({ name, label, value, type, collapsed = false }: {
	/** 字段名称 */
	name: string;

	/** 原始字段的用途，省略时只显示字段名 */
	label?: string;

	/** 原值 */
	value: unknown;

	/** 渲染组件 */
	type?: Component["type"];

	/** 是否默认收起低频属性 */
	collapsed?: boolean;
}) {
	const [raw, setRaw] = useState(false);
	const content = useMemo(() => format(value), [value]);

	// 插件专属的 Markdown、表格和完整差异仍使用既有组件，预览不会改变复制内容
	const preview = useMemo(() => type === "markdown" || type === "table" || type === "diff" ? undefined :
		previewValue(name, value, type), [name, value, type]);
	const Icon = preview && previewIcons[preview.kind];
	return <details open={!collapsed} className="block" data-preview={preview?.kind}>
		<Summary>
			{Icon && <Icon className="preview-icon"/>}
			<span className="truncate" title={name}>{label && label !== name ? label + " · " : ""}{name}</span><i/>
			{preview && <button className="preview-toggle" aria-label={"查看" + name + (raw ? "预览" : "原文")}
				onClick={e => {e.preventDefault(); setRaw(!raw);}}>{raw ? "预览" : "原文"}</button>}
			<CopyButton label={"复制" + name} text={content}/>
		</Summary>
		{preview ? raw ? <pre className="raw-value">{content}</pre> : <>
			{preview.kind === "patch" ? <InspectorPatch value={preview.value}/> :
				<InspectorCode text={preview.value === value ? content : format(preview.value)} kind={preview.kind}/>}
			{preview.extra && <InspectorCode text={format(preview.extra)} kind="json"/>}
		</> : type === "markdown" ? <Markdown text={content}/> :
			type === "diff" ? <Patch text={content}/> :
			type === "table" && Array.isArray(value) ? <div className="table-wrap"><table><tbody>{value.map((row, i) =>
				<tr key={i}>{Object.entries(typeof row === "object" && row !== null ? row : { value: row }).map(([k, v]) =>
					<td key={k}><small>{k}</small> {format(v)}</td>)}</tr>)}</tbody></table></div> :
			<pre className={type}>{content}</pre>}</details>;
}

/**
 * 只将带完整文件头的补丁交给差异表，保留插件直接提供的局部片段
 * @param props 按行组织的补丁
 */
export function Patch({ text }: {
	/** 补丁文本 */
	text: string;
}) {
	// 缺失文件头时解析器会误用前两行，超长补丁也避免为每一行创建表格节点
	if (text.length > 300_000 || !/^(?:diff --git |--- [^\n]*\n\+\+\+ )/.test(text) || text.split("\n", 3001).length > 3000) {
		return <pre className="raw-patch">{text}</pre>;
	}
	return <Suspense fallback={<p className="note" role="status">正在加载差异…</p>}><DiffView text={text}/></Suspense>;
}

/**
 * 从两份完整文本生成带行号的统一差异，正文和文件版本共用同一算法
 * @param a 变更前文本
 * @param b 变更后文本
 * @returns 统一补丁或内容一致提示，超出计算预算时返回 undefined
 */
export function diff(a: string, b: string) {
	if (a === b) return "内容一致";

	// 使用固定版本名，避免把本机路径写入生成的补丁或让路径中的换行改变补丁结构
	return createTwoFilesPatch("a/before", "b/after", a, b, undefined, undefined, {
		headerOptions: FILE_HEADERS_ONLY, context: 4, timeout: 80, maxEditLength: 4000
	});
}

/**
 * 把离散证据组合为可检索的精确位置
 * @param ref 证据中的资源与块定位
 */
function address(ref: IEvidenceRef) {
	return ref.path + (ref.line === undefined ? "" : ":" + ref.line) + (ref.block === undefined ? "" : "[" + ref.block + "]") +
		(ref.offset === undefined ? "" : " @" + ref.offset) + (ref.pointer ? " " + ref.pointer : "");
}

/**
 * 显示证据原文与格式化结果，检查器中的多条证据共用一个地址栏
 * @param props 采集记录及检查器提供的导航和本机编辑器操作
 */
export function Evidence({ refData, records, record = 0, openSource }: {
	/** 采集记录 */
	refData: IEvidenceRef;

	/** 检查器中的全部证据，独立嵌入的证据省略 */
	records?: IEvidenceRef[];

	/** 当前证据下标，从 0 开始 */
	record?: number;

	/** 在本机编辑器中打开经过核验的文档 */
	openSource?: () => void;
}) {
	const [pretty, setPretty] = useState(true);
	const formatted = useMemo(() => {
		// 只有可解析的 JSON 才提供格式切换，原文始终保留采集时的空白
		try {
			if (refData.raw) return JSON.stringify(JSON.parse(refData.raw), null, 2);
		} catch {
			return;
		}
	}, [refData.raw]);
	const pos = address(refData);
	const content = (pretty && formatted || refData.raw) ?? "此处只保留了定位信息";
	return <section className="proof">
		<div className="bar proof-address">
			{records && records.length > 1 ? <>
				<IconButton icon={CaretLeft} label="上一条证据" disabled={record <= 0} onClick={() => move({ record: record - 1 }, true)}/>
				<select aria-label="证据位置" title={pos} value={record} onChange={e => move({ record: +e.target.value }, true)}>
					{records.map((r, i) => <option key={i} value={i}>{i + 1} / {records.length} · {r.label ? r.label + " · " : ""}{address(r)}</option>)}
				</select>
				<IconButton icon={CaretRight} label="下一条证据" disabled={record >= records.length - 1} onClick={() => move({ record: record + 1 }, true)}/>
			</> : <span className="mono" title={pos}>{refData.label && refData.label + " · "}{pos}</span>}
			<CopyButton text={pos} label="复制证据位置"/>
		</div>
		{(openSource || refData.projected || refData.masked || refData.raw !== undefined) && <div className="bar proof-tools">
			{openSource && <button onClick={openSource} aria-label="在 VS Code 打开原文件" title="本机原文件可能含有工作台已遮盖的内容"><ExternalLink/>VS Code</button>}
			{refData.projected && <span className="tag">投影</span>}
			{refData.masked && <span className="tag warn">已遮盖</span>}
			<i/>{formatted && <button aria-pressed={pretty} onClick={() => setPretty(!pretty)}>格式化</button>}
			{refData.raw !== undefined && <CopyButton text={content} label="复制证据正文"/>}
		</div>}
		{pretty && formatted ? <InspectorCode kind="json" text={content}/> : <pre>{content}</pre>}</section>;
}

/**
 * 将已注册的计量、活动属性转换为独立的比较字段，避免与系统字段重名
 * @param entity 参与比较的对象
 * @param metrics 此对象的全部指标
 */
function comparable(entity: IEntity, metrics: IMeasurement[]) {
	const values = new Map<string, unknown>(Object.entries({
		名称: activityTitle(entity), 类型: entity.kind, 执行者: entity.actor, 耗时: duration(elapsed(entity)),
		结果: entity.outcome ? outcomes[entity.outcome] : "—"
	}));
	for (const [k, v] of Object.entries(entity.attributes ?? {})) values.set("属性 · " + k, v);
	const readings = new Map<string, number[]>();
	for (const m of metrics) {
		const key = [m.metric, m.unit, m.mode, m.scope].join(" · ");
		if (!readings.has(key)) readings.set(key, []);
		readings.get(key)!.push(m.value);
	}
	for (const [k, items] of readings) values.set(k, items.length === 1 ? items[0] : items);
	return values;
}

/**
 * 并排展示类型与值，保留缺失、空字符串及空数组之间的区别
 * @param props 选中对象和比较基准各自的字段
 */
function ComparisonTable({ left, right }: {
	/** 固定快照 */
	left: Map<string, unknown>;

	/** 当前快照 */
	right: Map<string, unknown>;
}) {
	const [changedOnly, setChanged] = useState(false);
	const pairs = [...new Set([...left.keys(), ...right.keys()])].map(k => {
		const a = left.get(k), b = right.get(k);
		const changed = JSON.stringify(a) !== JSON.stringify(b);
		return { k, a, b, changed };
	});
	/**
	 * 保留短字段并收起超长内容，展开后允许复制完整值
	 * @param value 一侧的原始属性值
	 */
	const content = (value: unknown) => {
		const raw = format(value);
		if (raw.length > 350) return <details><Summary><span className="truncate">{raw.slice(0, 60)}…</span></Summary><pre>{raw}</pre><CopyButton text={raw} label="复制属性值"/></details>;
		return value === "" ? '""' : raw;
	};
	const count = pairs.filter(p => p.changed).length;
	return <div className="compare">
		<div className="bar"><small>{count} 个字段有变化</small><i/><button aria-pressed={changedOnly} onClick={() => setChanged(!changedOnly)}>仅看变化</button></div>
		<table><thead><tr><th>字段</th><th>基准</th><th>当前</th></tr></thead><tbody>
			{pairs.filter(p => !changedOnly || p.changed).map(({ k, a, b, changed }) => <tr key={k} className={changed ? "changed" : ""}>
				<th scope="row">{k}</th><td>{content(a)}</td><td>{content(b)}</td>
			</tr>)}
		</tbody></table>
	</div>;
}

/**
 * 并排比较选中对象的执行结果、属性和输出
 * @param props 固定基准和目前选中的执行对象
 */
function Compare({ base, entity, metrics }: {
	/** 基准快照 */
	base: IBaseline;

	/** 当前对象 */
	entity: IEntity;

	/** 当前对象的计量 */
	metrics: IMeasurement[];
}) {
	const a = base.detail.entity, b = entity;
	const start = elapsed(a), end = elapsed(b);
	const delta = start !== undefined && end !== undefined ? end - start : undefined;
	const patch = useMemo(() => a.text !== undefined && b.text !== undefined ? diff(a.text, b.text) : undefined, [a.text, b.text]);
	return <Collapsible.Root defaultOpen className="comparison">
		<Collapsible.Trigger className="comparison-heading">
			<CaretRight aria-hidden/>比较结果<i/>
			{delta !== undefined && <small className="mono">耗时 {delta > 0 ? "+" : ""}{duration(delta)}</small>}
		</Collapsible.Trigger>
		<Collapsible.Content>
			<ComparisonTable left={comparable(a, base.measurements)} right={comparable(b, metrics)}/>
			{patch !== undefined ? <Block name="正文差异" value={patch} type="diff"/> :
				(a.text !== undefined || b.text !== undefined) && <>
					<p className="note">{a.text === undefined ? "基准未记录正文" : b.text === undefined ? "当前活动未记录正文" : "差异过大，分别显示两份正文"}</p>
					{a.text !== undefined && <Block name="基准正文" value={a.text}/>}
					{b.text !== undefined && <Block name="当前正文" value={b.text}/>}
				</>}
		</Collapsible.Content>
	</Collapsible.Root>;
}

/** 检查器的快照和插件声明 */
interface IInspector {
	/** 当前使用的快照 */
	data: ILoaded;

	/** 插件声明 */
	extensions?: IContributions;
}

/**
 * 呈现执行详情、可检索的属性和来源提供的扩展
 * @param props 已解析的对象与快照
 */
function Properties({ entity, data, extensions, metrics }: IInspector & {
	/** 选中的完整对象 */
	entity: IEntity;

	/** 当前对象对应的计量读数 */
	metrics: IMeasurement[];
}) {
	const extra = entity.attributes ?? {};
	const blocks = extensions?.inspectors ?? [];
	const handled = new Set(blocks.flatMap(b => b.fields));
	const context = entity.kind === "context";
	const index = entity.kind === "copilot.index";
	const described = context || index || typeof extra.sourceType === "string" || typeof extra.displayName === "string";
	const explanation = described && typeof extra.explanation === "string" ? extra.explanation : undefined;
	const preview = described && typeof extra.preview === "string" ? extra.preview : undefined;
	const declarations = context ? records(extra.toolGroups) : undefined;
	const changes = context && extra.sourceType === "world_state" ? records(extra.stateDelta) : undefined;

	// 用途、轨道和摘要已用于标题或专属说明，保留原始记录类别供复制和核对
	if (described) {
		handled.add("masked");
		handled.add("displayName");
		handled.add("track");
	}
	if (index && extra.lastMessageDate != null) handled.add("lastMessageDate");
	if (typeof extra.callEntity === "string") handled.add("callEntity");
	if (extra.parameterSource && extra.parameterSource === extra.inputSource) handled.add("parameterSource");
	if (explanation) handled.add("explanation");
	if (preview) handled.add("preview");
	if (declarations) {
		handled.add("tools");
		handled.add("toolGroups");
	}
	if (changes) {
		handled.add("stateDelta");
		handled.add("state");
	}
	const roundTime = entity.kind === "model" && typeof extra.roundTimestamp === "number";
	const fromCard = extra.timingSource === "toolInvocationSerialized";
	const firstRecord = entity.kind === "agent" && typeof extra.firstRecordTime === "number" && extra.firstRecordTime === entity.start;

	// 模型轮次和子代理日志可能只给出记录时点，不能用作运行时长
	if (roundTime) handled.add("roundTimestamp");
	if (firstRecord) handled.add("firstRecordTime");
	if (fromCard) {
		handled.add("timingSource");
		handled.add("timingEntity");
	}

	const versions = data.info.revisions.filter(v => v.entity === entity.id);
	const read = data.info.relations.some(r => r.kind === "reads" && r.confidence === "confirmed" && r.from === entity.id);
	const call = typeof extra.callEntity === "string" ? data.byId.get(extra.callEntity) : undefined;
	const notification = typeof extra.notificationEntity === "string" ? data.byId.get(extra.notificationEntity) : undefined;
	if (notification) handled.add("notificationEntity");
	const delivery = typeof extra.deliveryEntity === "string" ? data.byId.get(extra.deliveryEntity) : undefined;
	if (delivery) handled.add("deliveryEntity");
	const actor = data.info.actors.find(a => a.id === entity.actor);
	const key = group(entity);
	const terminal = key === "command" || key === "tool";

	// 优先使用插件注册的中文名称，保留既有字段标签和未知字段的原名
	const request = entity.kind === "turn" && extra.sourceType === "requests";
	const reference = context && (extra.sourceType === "variableData.variables" || extra.sourceType === "contentReferences");
	const labeled = described && (!context || reference);
	const labels = useMemo(() => {
		const result = new Map(metadata);
		if (labeled) for (const [key, title] of activityFields) result.set(key, title);
		if (reference) {
			result.set("type", "材料类型");
			result.set("name", "材料名称");
		}
		if (request) result.set("state", "响应状态码");
		for (const field of extensions?.fields ?? []) {
			if (field.title !== field.id) result.set(field.id, field.title);
		}
		return result;
	}, [labeled, reference, request, extensions?.fields]);

	// 将实际命令、输入和输出放在通用属性前，保留插件声明的字段分组及重复参数的原文
	const fields = Object.entries(extra).filter(([k]) => !handled.has(k) && !primary.includes(k));
	const compact = fields.filter(([k, v]) => labels.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"));
	const blockLabels = labeled ? activityBlocks : undefined;
	return <>
		{explanation && <p className="context-explanation">{explanation}</p>}
		{declarations && <ToolDeclarations groups={declarations}/>}
		{changes && <WorldChanges entries={changes} full={extra.full === true}/>}
		{preview && !declarations && !changes && preview !== extra.command && preview !== entity.text &&
			<p className="note context-preview">{preview}</p>}
		{index && <IndexTiming fields={extra}/>}
		{call && <button className="stretch" onClick={() => select(call.id, true, { view: "事件", panel: "详情" })}>对应调用 #{call.sequence} · {activityTitle(call)}<i/><ArrowRight/></button>}
		{notification && <button className="stretch" onClick={() => select(notification.id, true, { view: "事件", panel: "详情" })}>后续任务通知 #{notification.sequence} · {activityTitle(notification)}<i/><ArrowRight/></button>}
		{delivery && <button className="stretch" onClick={() => select(delivery.id, true, { view: "事件", panel: "详情" })}>消息交付记录 #{delivery.sequence} · {activityTitle(delivery)}<i/><ArrowRight/></button>}
		{read && <button className="stretch" onClick={() => {select(entity.id, true, { view: "文件" }); update({ drawer: undefined });}}>{fileIcon}查看文件读取记录<i/><ArrowRight/></button>}
		{versions.length > 0 && <button className="stretch" onClick={() => {move({ view: "文件", reveal: true }, true); update({ drawer: undefined });}}>{fileIcon}{versions.length} 个文件版本<i/><ArrowRight/></button>}
		{primary.filter(k => !handled.has(k) && Object.hasOwn(extra, k)).map(k => {
			const value = extra[k];
			const duplicate = (k === "input" || k === "arguments") && typeof extra.command === "string" &&
				(value === extra.command || value && typeof value === "object" && "command" in value && value.command === extra.command);
			return <Block key={k} name={k} label={blockLabels?.get(k)} value={value} collapsed={!!duplicate}/>;
		})}
		{entity.text !== undefined && <Block name={terminal ? "执行结果" : "正文"} value={entity.text} type={key === "message" ? "markdown" : terminal ? "terminal" : "code"}/>}
		<details open>
			<Summary>活动属性</Summary>
			<dl>
				<dt>类型</dt><dd>{entity.kind} · {entity.type}</dd>
				{entity.phase && <><dt>阶段</dt><dd>{entity.phase}</dd></>}
				{entity.actor && <><dt>执行者</dt><dd>{actor?.name ?? entity.actor}</dd></>}
				{!index && <><dt>{roundTime ? "记录时间" : firstRecord ? "首条记录" : "开始"}</dt><dd className="mono" title={String(entity.start ?? "")}>{time(entity)} {entity.clock}</dd></>}
				{roundTime && <><dt>耗时</dt><dd>只记录了轮次时刻，未提供耗时</dd></>}
				{fromCard && <><dt>计时来源</dt><dd>关联的 VS Code 工具调用</dd></>}
				{compact.map(([k, value]) => <ActivityValue key={k} name={k} label={labels.get(k)!} value={value} date={k === "responseTimestamp" || k === "observedEnd" || k === "costStartTime"}/>)}
				{metrics.map((m, i) => <div className="pair" key={i}>
					<dt title={m.metric}>{extensions?.metrics?.find(def => def.id === m.metric && def.unit === m.unit)?.title ?? m.metric}</dt>
					<dd className="mono">{m.value.toLocaleString()} {m.unit} · {m.mode}</dd>
				</div>)}
			</dl>
		</details>
		{blocks.map(b => {
			const fields = b.fields.filter(k => Object.hasOwn(extra, k));
			if (!fields.length) return null;
			if (b.type === "properties") return <details open key={b.id}><Summary>{b.title}</Summary>
				<dl>{fields.map(k => <ActivityValue key={k} name={k} label={labels.get(k) ?? k} value={extra[k]} date={k === "observedEnd" || k === "costStartTime"}/>)}</dl>
			</details>;
			return <section key={b.id}><h3>{b.title}</h3>{fields.map(k => <Block key={k} name={k} type={b.type} value={extra[k]}/>)}</section>;
		})}
		{fields.filter(field => !compact.includes(field)).map(([k, v]) => <Block key={k} collapsed={index && k === "timing"}
			label={index && k === "timing" ? "索引时间原值" : blockLabels?.get(k)}
			name={context && k === "tools" ? "已识别的工具" : context && k === "state" ? "可见状态字段" : k} value={v}/>)}
		{changes && !!extra.state && Object.keys(extra.state).length > 0 && <Block name="本条状态字段" value={extra.state} collapsed/>}
		<Block name="对象标识" value={entity.id} collapsed/>
	</>;
}

/**
 * 按事件边界展示状态，文件只通过快照中的唯一版本键关联
 * @param props 此次检查的状态、原始归属和比较基准
 */
function StateView({ detail, data, base }: IInspector & {
	/** 当前对象详情 */
	detail: IDetail;

	/** 已固定的比较对象 */
	base?: IBaseline;
}) {
	const side = useApp(s => s.at.side);
	const entries = Object.entries(detail.state);
	/**
	 * 标明状态采样时点，避免混淆选中活动与比较基准各自的状态边界
	 * @param value 采样位于事件之前或之后
	 */
	const sideTitle = (value: string) => value === "before" ? "事件前" : "事件后";
	return <>
		<div className="bar">
			<ToggleGroup.Root className="detail-mode row" type="single" aria-label="状态边界" value={side}
				onValueChange={v => {if (v === "before" || v === "after") move({ side: v }, true);}}>
				{(["before", "after"] as const).map(v => <ToggleGroup.Item key={v} value={v}>{sideTitle(v)}</ToggleGroup.Item>)}
			</ToggleGroup.Root>
			<i/><small>#{detail.entity.sequence}</small>
		</div>
		<p className="note">仅展示可从已采集记录还原的状态，缺失项未知</p>
		{base && <details open><Summary>基准{sideTitle(base.side)}与当前{sideTitle(side)}</Summary>
			<ComparisonTable left={new Map(Object.entries(base.detail.state))} right={new Map(entries)}/>
		</details>}
		<dl className="state-text">{entries.filter(([, value]) => !Array.isArray(value) && typeof value !== "object").map(([k, v]) =>
			<div className="pair" key={k}><dt>{k}</dt><dd>{format(v)}</dd></div>
		)}</dl>
		{entries.map(([k, v]) => {
			if (!Array.isArray(v)) return typeof v === "object" ? <Block key={k} value={v} name={k}/> : null;
			return <details open={v.length > 0} key={k}><Summary>{k}<small>{v.length}</small><i/><CopyButton text={format(v)} label={"复制" + k}/></Summary>
				{!v.length && <p className="note">暂无可显示的记录</p>}
				{v.map((item, i) => {
					const version = typeof item?.版本 === "string" ? data.info.revisions.find(r => r.id === item.版本) : undefined;
					if (version) return <button className="relation" key={i} onClick={() => {
						select(version.entity, true, { view: "文件", version: version.id });
						update({ drawer: undefined });
					}}>
						<div className="row">{fileIcon}<span className="truncate" title={item.路径}>{item.路径}</span><i/><ArrowRight/></div>
						<small>{item.材料}{item.检查点 && " · " + item.检查点}{item.生效 === false && " · 未生效"}</small>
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
function Relationships({ data, detail, recheck }: IInspector & {
	/** 当前对象的关联结果 */
	detail: IDetail;

	/** 关系变化时清除失效标识并重新获取 */
	recheck: () => void;
}) {
	const id = detail.entity.id;
	const relatives = data.info.relations.filter(r => r.from === id || r.to === id);
	const [checking, setChecking] = useState(false);
	const controller = useRef<AbortController | null>(null);
	useEffect(() => () => controller.current?.abort(), [data.snap.id, id]);

	/**
	 * 点击后再核对两端版本，任意一端变化时保留原视图并更新关联提示
	 * @param peer 待跳转的另一快照及其关联记录
	 */
	const follow = async (peer: IRelated) => {
		const c = controller.current = new AbortController();
		const origin = useApp.getState().at;
		setChecking(true);
		try {
			const [changes, current] = await Promise.all([
				api<{
					/** 文件是否变化 */
					changed: boolean;
				}>("changes", { snapshot: peer.snapshot }, c.signal),
				api<IDetail>("inspect", { snapshot: data.snap.id, entity: id, side: origin.side }, c.signal)
			]);
			if (changes.changed || !current.related.some(r => r.entry === peer.entry && r.entity.id === peer.entity.id && r.snapshot === peer.snapshot && r.confidence === peer.confidence)) throw new Error();
			const checked = await api<ISnapshot>("open", { entry: peer.entry }, c.signal);
			if (checked.id !== peer.snapshot || checked.entry !== peer.entry) throw new Error();
			if (!c.signal.aborted && useApp.getState().at === origin) open(peer.entry, peer.entity.id, checked);
		} catch {
			if (!c.signal.aborted) {
				update({ notice: "关联快照已变化或暂不可用，正在重新核对" });
				recheck();
			}
		} finally {
			if (!c.signal.aborted) setChecking(false);
		}
	};
	return <>
		<h3>执行关系 · {relatives.length}</h3>
		{relatives.map((r, i) => {
			const target = data.byId.get(r.from === id ? r.to : r.from);
			// 已核实的读取关系指向文件，文件标识不属于活动表
			if (r.kind === "reads" && r.from === id && r.confidence === "confirmed") {
				const file = data.info.artifacts.find(f => f.id === r.to);
				if (file) return <button key={i} className="relation" onClick={() => select(id, true, { view: "文件", panel: "详情" })}>
					<small>读取文件 · 已确认</small><div className="row"><span className="truncate">{file.path}</span><i/><ArrowRight/></div>
				</button>;
			}
			return <button className="relation" key={i} disabled={!target} onClick={() => target && select(target.id, true, { view: "事件" })}>
				<small>{r.from === id ? "下游" : "上游"} · {r.kind} · {r.confidence === "confirmed" ? "已确认" : "推断"}</small>
				<div className="row"><span className="truncate">{target ? activityTitle(target) : "目标缺失"}</span><i/><ArrowRight/></div>
			</button>;
		})}
		<h3>跨来源记录 · {detail.related.length}</h3>
		{detail.pending && <p className="note">正在核对其他来源…</p>}
		{detail.notice && <p className="note">{detail.notice}</p>}
		{!detail.related.length && !detail.pending && !detail.notice && <p className="note">未找到可核对的关联记录</p>}
		{checking && <p className="note">正在验证快照…</p>}
		{detail.related.map(({ entity, agent, confidence }, i) => <section key={i}>
			<button className="relation" disabled={checking} onClick={() => void follow(detail.related[i]!)}>
				<small>{agent} · {confidence === "confirmed" ? "已确认" : "候选"} · {entity.phase ?? entity.type}</small>
				<div className="row">{activityTitle(entity)}<i/><ArrowRight/></div>
			</button>
			{entity.text && <Block name="记录" value={entity.text}/>}
			{entity.evidence.map((ref, j) => <details key={j}><Summary>关联证据 {j + 1}</Summary><Evidence refData={ref}/></details>)}
		</section>)}
	</>;
}

/**
 * 检查器跟随选择，比较基准保留其原有快照身份
 * @param props 数据来源与布局动作
 */
export function Inspector({ data, extensions, large, toggle, onClose }: IInspector & {
	/** 是否已最大化 */
	large: boolean;

	/** 切换最大化 */
	toggle: () => void;

	/** 关闭桌面检查器或窄屏抽屉 */
	onClose?: () => void;
}) {
	const { at, base } = useApp();
	const { selected, panel, record, side } = at;
	const [generation, setGeneration] = useState(0);
	const [, detail, error] = useDetail(data.snap.id, selected, side, panel === "关联", generation);
	const ref = useRef<HTMLDivElement>(null);
	const [comparing, setComparing] = useState(false);
	const previousScroll = useRef<number | undefined>(undefined);
	const evidence = detail?.entity.evidence ?? [];
	const active = evidence[record];

	/** 让本机服务校验证据来源，仅打开当前仍在查看的原始记录 */
	const showSource = async () => {
		try {
			const result = await api<{
				/** 由快照定位的 VS Code 文件地址 */
				uri: string;
			}>("editor", { snapshot: data.snap.id, entity: selected, index: String(record) });
			const current = useApp.getState();
			if (current.data?.snap.id !== data.snap.id || current.at.selected !== selected || current.at.record !== record) return;
			if (result.uri.startsWith("vscode://file/")) window.location.assign(result.uri);
		} catch {
			update({ notice: "源文件已变化或不可用，请刷新后重新定位" });
		}
	};

	// 详情页直接展示比较，其余页签临时查看时保留原来的证据或状态内容
	const metrics = useMemo(() => data.info.measurements.filter(m => m.subject === selected), [data.info.measurements, selected]);
	const pinned = base?.snapshot === data.snap.id && base.detail.entity.id === selected && base.side === side;
	const canCompare = !!base && !pinned && !!detail;
	const preview = canCompare && comparing && panel !== "详情";
	const identity = detail?.entity ?? data.byId.get(selected);
	const name = identity && activityTitle(identity);
	const source = identity?.attributes?.sourceType;
	const protocol = typeof source === "string" && source !== name ? source : undefined;
	useLayoutEffect(() => {
		previousScroll.current = undefined;
		setComparing(false);
		if (detail && ref.current) ref.current.scrollTop = restored("inspector") ?? 0;
	}, [data.snap.id, selected, panel, record, side, !!detail, base]);

	// 隐藏原面板后再更新滚动位置，避免较短的比较结果截断原来的阅读偏移
	useLayoutEffect(() => {
		if (!ref.current || previousScroll.current === undefined) return;
		ref.current.scrollTop = preview ? 0 : previousScroll.current;
		if (!preview) previousScroll.current = undefined;
	}, [preview]);

	const body = <div id="detail" ref={ref} className="scroll">
		<div className="inspector-head">
			{identity && <div className="identity">
				<div className="row"><span>{groups[group(identity)]![0]} <span className="mono">#{identity.sequence}</span></span>
					<i/>{elapsed(identity) !== undefined && <span className="mono">{duration(elapsed(identity))}</span>}
					{identity.outcome && <Status value={identity.outcome}/>}
				</div>
				{detail ? <h2 title={identity.title}>{protocol && <code className="context-protocol">{protocol}</code>}{name}</h2> :
					<strong className="truncate">{name}</strong>}
			</div>}
			{base && <div className="bar pinned">
				<Pin aria-hidden/>
				<span className="truncate" title={base.detail.entity.title + " · " + base.snapshot}>基准 #{base.detail.entity.sequence} · {activityTitle(base.detail.entity)}</span>
				{base.snapshot !== data.snap.id && <small title={base.snapshot}>快照 {base.snapshot.slice(0, 6)}</small>}
				{canCompare && panel !== "详情" && <button className="compare-action" aria-pressed={preview} onClick={() => {
					if (!preview) previousScroll.current = ref.current?.scrollTop ?? 0;
					setComparing(!preview);
				}}>{preview ? "返回" + panel : "查看比较"}</button>}
				{base.snapshot === data.snap.id && <IconButton label="定位比较基准" icon={ArrowRight} onClick={() => select(base.detail.entity.id, true, { side: base.side, view: "事件", panel: "详情" })}/>}
				<IconButton label="清除基准" icon={X} onClick={() => update({ base: undefined })}/>
			</div>}
		</div>
		{!detail ? <p className="empty">{!selected ? "选择活动以查看详情" : error ?? "正在加载…"}</p> : <>
			{canCompare && (panel === "详情" || preview) && <Compare base={base} entity={detail.entity} metrics={metrics}/>}
			<div hidden={preview} key={selected}>
				{panel === "详情" && <>
					{pinned && <p className="note">已固定为基准，选择另一项活动即可比较</p>}
					<Properties entity={detail.entity} data={data} extensions={extensions} metrics={metrics}/>
				</>}
				{panel === "状态" && <StateView data={data} detail={detail} base={pinned ? undefined : base}/>}
				{panel === "关联" && <Relationships data={data} detail={detail} recheck={() => setGeneration(n => n + 1)}/>}
				{panel === "证据" && (active ? <Evidence refData={active} records={evidence} record={record}
					openSource={/\.(?:jsonl?|log|txt|ndjson)$/i.test(active.path) ? showSource : undefined}/> :
					<div className="empty">{evidence.length ? <>证据定位已失效<button onClick={() => move({ record: 0 }, true)}>查看第一条证据</button></> : "此对象没有附加证据"}</div>)}
			</div>
		</>}
	</div>;

	return <aside className="inspector" aria-label="活动检查器">
		<Tabs items={inspectors} value={panel} label="检查器视图" onChange={p => move({ panel: p }, true)}
			dot={detail?.related.length ? "关联" : undefined} content={body}>
			<IconButton className="inspect-resize" label={large ? "还原检查器" : "最大化检查器"} icon={large ? Restore : Maximize} onClick={toggle}/>
			<IconButton label="关闭检查器" icon={X} onClick={onClose ?? (() => update({ drawer: undefined }))}/>
		</Tabs>
		<div className="bar inspect-foot">
			<button disabled={!detail || pinned} onClick={() => detail && update({ base: { snapshot: data.snap.id, entry: at.entry, detail, side, measurements: metrics } })}><CompareIcon/>{pinned ? "当前基准" : base ? "替换基准" : "设为比较基准"}</button>
			<i/><small>定位链接</small><CopyButton label="复制定位链接" text={location.origin + location.pathname + link(at)}/>
		</div>
	</aside>;
}
