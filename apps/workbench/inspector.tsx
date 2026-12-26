import { getLocale, languageQuery, message, number, tr, useLanguageVersion } from "./i18n.ts";
import { embedded, pagesMode } from "./host.ts";
import { pluginField, pluginText, w, type TKey } from "./messages.ts";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import { Collapsible, ToggleGroup } from "radix-ui";
import { ArrowRight, BracketsCurly, CaretLeft, CaretRight, ExternalLink, fileIcon, Compare as CompareIcon, Maximize, Restore, Pin, Terminal, TextOutput, X, groups } from "./icons.ts";
import { InspectorCode, previewValue, sourceFile } from "./inspector-code.tsx";
import { InspectorPatch } from "./inspector-patch.tsx";
import { records, ToolDeclarations, WorldChanges } from "./context-details.tsx";
import { CompactionDetails, compactionFields } from "./compaction-details.tsx";
import { activityBlocks, activityFields, ActivityValue, IndexTiming } from "./activity-details.tsx";
import { activityHeading, activityTitle, oneLine } from "./conversation.ts";
import { primaryPoint, roleLabels } from "./operation-members.ts";
import { WindowContext } from "./reading-points.tsx";
import { receiptText } from "./receipt-text.ts";
import { SessionImages } from "./session-images.tsx";
import { within } from "../../packages/engine/reading-plan.ts";
import { redactionMarker } from "../../packages/engine/redact.ts";
import type { IDecodedContributions, IDecodedEntity, IDecodedEvidenceRef, IInspector as Component, IDecodedMeasurement } from "@agent-insights/sdk";
import type { IDetail, IRelated, ISnapshot } from "../../packages/engine/protocol.ts";
import { CopyButton, duration, elapsed, format, group, IconButton, Markdown, outcomes, Status, Tabs, time, Summary } from "./display.tsx";
import { api, inspectors, link, matchingEndpoints, move, restored, select, update, useApp, open, type IBaseline, type ILoaded } from "./model.ts";
import "./detail.css";

// 仅在查看补丁时加载差异表和配套样式，避免阻塞会话首屏
const DiffView = lazy(() => import("./patch.tsx"));

/** 预览图标与文本标签共同区分不同类型的工具内容 */
const previewIcons = { command: Terminal, output: TextOutput, json: BracketsCurly, patch: CompareIcon };

// 命令、补丁和输出优先展开，简短的定位信息与退出状态归入活动属性
const primary = ["command", "cmd", "changes", "patch", "input", "arguments", "output", "stdout", "stderr", "aggregated_output"];
const metadata = new Map<string, TKey>([
	["contextLimit", "compactionLimit"], ["tokenTotal", "compactionUsage"], ["tokenBase", "compactionBase"],
	["tokenReset", "compactionReset"], ["includesSubagents", "compactionInclusive"], ["compactionTurn", "compactionTurnId"],
	["tokenIncomplete", "compactionIncomplete"],
	["exitCode", "exitCode"], ["exit_code", "exitCode"], ["cwd", "workingDirectory"], ["path", "filePath"],
	["sourceType", "originalType"], ["sourceRole", "originalRole"], ["contentKind", "contentSource"], ["phase", "replyPhase"],
	["human", "userInput"], ["model", "model"], ["effort", "reasoningEffort"], ["toolCount", "declaredEntries"], ["full", "fullSnapshot"],
	["approval", "approvalPolicy"], ["sandbox", "sandboxRestrictions"], ["rootTurn", "rootTurn"]
]);

/**
 * 获取选中对象信息，异步核对其他来源时保持原阅读位置
 * @param snapshot 来源快照
 * @param entity 当前对象
 * @param side 状态边界
 * @param watching 是否正在阅读关联关系
 * @param generation 主动重新核对的代次
 * @param compact 是否只取当前行摘要，省略原文和长输出
 */
export function useDetail(snapshot: string, entity: string, side = "after", watching = false, generation = 0, compact = false) {
	const [result, set] = useState<[string, IDetail?, string?]>();
	const key = JSON.stringify([snapshot, entity, side, generation, compact]);
	useEffect(() => {
		if (!entity) return;
		const controller = new AbortController();
		let timer: number;

		/** 查询当前活动，关联核对尚未结束或当前正在阅读关联时定期更新 */
		const read = async () => {
			try {
				const next = await api<IDetail>("inspect", { snapshot, entity, side, ...(compact && { compact: "1" }) }, controller.signal);
				if (controller.signal.aborted) return;
				set([key, next]);

				// 静态演示的关联已在发布前核对，只有用户点击跳转时才再次校验双方版本
				if (!pagesMode && (next.pending || watching && next.related.length)) timer = window.setTimeout(read, next.pending ? 1200 : 4000);
			} catch (error) {
				if (!controller.signal.aborted) set([key, undefined, (error as Error).message]);
			}
		};
		void read();
		return () => { controller.abort(); clearTimeout(timer); };
	}, [snapshot, entity, side, key, watching, compact]);
	return result?.[0] === key ? result : [];
}

/**
 * 为长文本和嵌套值提供可复制的独立块
 * @param props 标签、内容及展示模式
 */
function Block({ name, label, value, type, collapsed = false, shownOutput }: {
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

	/** 已在输出区展示的内容，仅用于省略工具回执中重复的预览 */
	shownOutput?: unknown;
}) {
	const [raw, setRaw] = useState(false);
	const content = useMemo(() => format(value), [value]);

	// 插件专属的 Markdown、表格和完整差异仍使用既有组件，预览不会改变复制内容
	const preview = useMemo(() => {
		if (type === "markdown" || type === "table" || type === "diff") return;
		const body = previewValue(name, value, type);

		// 回执重复输出时只预览其余字段，没有附加字段则收起整块，原文和复制仍保留完整回执
		if (shownOutput !== undefined && body?.value === shownOutput && body.extra) return previewValue(name, body.extra);
		return body;
	}, [name, value, type, shownOutput]);
	const duplicate = shownOutput !== undefined && preview?.value === shownOutput;
	const Icon = preview && previewIcons[preview.kind];
	return <details open={!collapsed && !duplicate} className="block" data-preview={preview?.kind}>
		<Summary>
			{Icon && <Icon className="preview-icon"/>}
			<span className="truncate" title={name}>{label && label !== name ? label + " · " : ""}{name}</span><i/>
			{preview && <button className="preview-toggle" aria-label={raw ? tr("web.previewField", "查看{name}预览", "Show {name} preview", { name }) : tr("web.showSource", "查看{name}原文", "Show {name} source", { name })}
				onClick={e => {e.preventDefault(); setRaw(!raw);}}>{raw ? w("preview") : w("source2")}</button>}
			<CopyButton label={tr("web.copyField", "复制{name}", "Copy {name}", { name: name })} text={content}/>
		</Summary>
		{preview ? raw ? <pre className="raw-value">{content}</pre> : <>
			{preview.kind === "patch" ? <InspectorPatch value={preview.value}/> :
				<InspectorCode text={preview.value === value ? content : format(preview.value)}
					kind={type === "code" && preview.kind === "output" ? "source" : preview.kind}/>}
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
	return <Suspense fallback={<p className="note" role="status">{w("loadingDiff")}</p>}><DiffView text={text}/></Suspense>;
}

/**
 * 从两份完整文本生成带行号的统一差异，正文和文件版本共用同一算法
 * @param a 变更前文本
 * @param b 变更后文本
 * @returns 统一补丁或内容一致提示，超出计算预算时返回 undefined
 */
export function diff(a: string, b: string) {
	// 两个秘密即使不同也会变成同一占位符，不把可见部分一致解释为原始文本相同
	if (a === b && a.includes(redactionMarker)) return tr("web.sameVisibleValues", "可见部分相同，已遮盖的值无法比较", "Visible content matches. Redacted values cannot be compared.");
	if (a === b) return w("identicalContent");

	// 使用固定版本名，避免把本机路径写入生成的补丁或让路径中的换行改变补丁结构
	return createTwoFilesPatch("a/before", "b/after", a, b, undefined, undefined, {
		headerOptions: FILE_HEADERS_ONLY, context: 4, timeout: 80, maxEditLength: 4000
	});
}

/**
 * 把离散证据组合为可检索的精确位置
 * @param ref 证据中的资源与块定位
 */
function address(ref: IDecodedEvidenceRef) {
	return ref.path + (ref.line === undefined ? "" : ":" + ref.line) + (ref.block === undefined ? "" : "[" + ref.block + "]") +
		(ref.offset === undefined ? "" : " @" + ref.offset) + (ref.pointer ? " " + ref.pointer : "") +
		(ref.logicalPointer ? " → " + ref.logicalPointer : "");
}

/**
 * 显示证据原文与格式化结果，检查器中的多条证据共用一个地址栏
 * @param props 采集记录及检查器提供的导航和本机编辑器操作
 */
export function Evidence({ refData, records, record = 0, openSource }: {
	/** 采集记录 */
	refData: IDecodedEvidenceRef;

	/** 检查器中的全部证据，独立嵌入的证据省略 */
	records?: IDecodedEvidenceRef[];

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
	const content = (pretty && formatted || refData.raw) ?? w("onlyTheLocationIsAvailable");
	return <section className="proof">
		<div className="bar proof-address">
			{records && records.length > 1 ? <>
				<IconButton icon={CaretLeft} label={w("previousEvidence")} disabled={record <= 0} onClick={() => move({ record: record - 1 }, true)}/>
				<select aria-label={w("evidenceLocation")} title={pos} value={record} onChange={e => move({ record: +e.target.value }, true)}>
					{records.map((r, i) => <option key={i} value={i}>{i + 1} / {records.length} · {r.label ? pluginText(r.label, r.labelMessage) + " · " : ""}{address(r)}</option>)}
				</select>
				<IconButton icon={CaretRight} label={w("nextEvidence")} disabled={record >= records.length - 1} onClick={() => move({ record: record + 1 }, true)}/>
			</> : <span className="mono" title={pos}>{refData.label && pluginText(refData.label, refData.labelMessage) + " · "}{pos}</span>}
			<CopyButton text={pos} label={w("copyEvidenceLocation")}/>
		</div>
		{(openSource || refData.projected || refData.masked || refData.raw !== undefined) && <div className="bar proof-tools">
			{openSource && <button onClick={openSource} aria-label={w("openOriginalFileInVsCode")} title={w("theOriginalFileMayContainInformationRedacted")}><ExternalLink/>VS Code</button>}
			{refData.projected && <span className="tag">{w("projection")}</span>}
			{refData.masked && <span className="tag warn">{w(refData.raw && refData.raw !== redactionMarker ? "partlyRedacted" : "redacted")}</span>}
			<i/>{formatted && <button aria-pressed={pretty} onClick={() => setPretty(!pretty)}>{w("formatted")}</button>}
			{refData.raw !== undefined && <CopyButton text={content} label={w("copyEvidenceText")}/>}
		</div>}
		{pretty && formatted ? <InspectorCode kind="json" text={content}/> : <pre>{content}</pre>}</section>;
}

/**
 * 将已注册的计量、活动属性转换为独立的比较字段，避免与系统字段重名
 * @param entity 参与比较的对象
 * @param metrics 此对象的全部指标
 */
function comparable(entity: IDecodedEntity, metrics: IDecodedMeasurement[]) {
	const values = new Map<string, unknown>(Object.entries({
		name: activityTitle(entity), type: entity.kind, actor: entity.actor, duration: duration(elapsed(entity)),
		result: entity.outcome ? w(outcomes[entity.outcome]) : "—"
	}));
	for (const [k, v] of Object.entries(entity.attributes ?? {})) values.set("attribute:" + k, v);
	const readings = new Map<string, number[]>();
	for (const m of metrics) {
		const key = [m.metric, m.unit, m.mode, m.scope].join(" · ");
		if (!readings.has(key)) readings.set(key, []);
		readings.get(key)!.push(m.value);
	}
	for (const [k, items] of readings) values.set("metric:" + k, items.length === 1 ? items[0] : items);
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
		if (raw.length > 350) return <details><Summary><span className="truncate">{raw.slice(0, 60)}…</span></Summary><pre>{raw}</pre><CopyButton text={raw} label={w("copyPropertyValue")}/></details>;
		return value === "" ? '""' : raw;
	};
	const count = pairs.filter(p => p.changed).length;
	return <div className="compare">
		<div className="bar"><small>{message("web.changedFieldCount", "{count} fields changed", {
			zh: "{count} 个字段有变化", en: { one: "{count} field changed", other: "{count} fields changed" }
		}, { count }, "count")}</small><i/><button aria-pressed={changedOnly} onClick={() => setChanged(!changedOnly)}>{w("changesOnly")}</button></div>
		<table><thead><tr><th>{w("field")}</th><th>{w("baseline")}</th><th>{w("current")}</th></tr></thead><tbody>
			{pairs.filter(p => !changedOnly || p.changed).map(({ k, a, b, changed }) => <tr key={k} className={changed ? "changed" : ""}>
				<th scope="row">{k.startsWith("attribute:") ? tr("web.propertyName", "属性 · {name}", "Property · {name}", { name: k.slice(10) }) : k.startsWith("metric:") ? k.slice(7) : w(k as TKey)}</th><td>{content(a)}</td><td>{content(b)}</td>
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
	entity: IDecodedEntity;

	/** 当前对象的计量 */
	metrics: IDecodedMeasurement[];
}) {
	const a = base.detail.entity, b = entity;
	const start = elapsed(a), end = elapsed(b);
	const delta = start !== undefined && end !== undefined ? end - start : undefined;
	const patch = useMemo(() => a.text !== undefined && b.text !== undefined ? diff(a.text, b.text) : undefined, [a.text, b.text]);
	return <Collapsible.Root defaultOpen className="comparison">
		<Collapsible.Trigger className="comparison-heading">
			<CaretRight aria-hidden/>{w("comparison")}<i/>
			{delta !== undefined && <small className="mono">{tr("web.durationChange", "耗时 {duration}", "Duration {duration}", { duration: (delta > 0 ? "+" : "") + duration(delta) })}</small>}
		</Collapsible.Trigger>
		<Collapsible.Content>
			<ComparisonTable left={comparable(a, base.measurements)} right={comparable(b, metrics)}/>
			{patch !== undefined ? <Block name={w("textDiff")} value={patch} type="diff"/> :
				(a.text !== undefined || b.text !== undefined) && <>
					<p className="note">{a.text === undefined ? w("noBaselineTextRecorded") : b.text === undefined ? w("noTextRecordedForTheCurrentActivity") : w("diffTooLargeShowingBothTextsSeparately")}</p>
					{a.text !== undefined && <Block name={w("baselineText")} value={a.text}/>}
					{b.text !== undefined && <Block name={w("currentText")} value={b.text}/>}
				</>}
		</Collapsible.Content>
	</Collapsible.Root>;
}

/** 检查器的快照和插件声明 */
interface IInspector {
	/** 当前使用的快照 */
	data: ILoaded;

	/** 插件声明 */
	extensions?: IDecodedContributions;
}

/**
 * 呈现执行详情、可检索的属性和来源提供的扩展
 * @param props 已解析的对象与快照
 */
function Properties({ detail, data, extensions, metrics }: IInspector & {
	/** 选中的完整对象及所在快照核实的调用参数 */
	detail: IDetail;

	/** 当前对象对应的计量读数 */
	metrics: IDecodedMeasurement[];
}) {
	const { entity, request: toolRequest } = detail;
	const extra = entity.attributes ?? {};
	const blocks = extensions?.inspectors ?? [];
	const handled = new Set(blocks.flatMap(b => b.fields));
	// 占用曲线的来源标志由专属文案解释，避免在每次模型响应下展示内部布尔值
	for (const key of ["contextInputEstimate", "contextQuality", "summaryState", "compactionStage"]) handled.add(key);
	if (detail.compaction) for (const field of compactionFields) handled.add(field);
	for (const key of ["displayNameKey", "explanationKey", "explanationArgs", "previewKey", "previewGenerated", "previewOriginal", "inputKind",
		"inputSourceKey", "parameterSourceKey", "outputSourceKey", "inputFromHost", "responseStatusKey", "confirmationLabelKey",
		"usageStatusKey", "reviewStatusKey", "availabilityKey"]) handled.add(key);
	const context = entity.kind === "context";
	const index = extra.lastMessageDate != null || !!extra.timing && typeof extra.timing === "object";
	const described = context || index || typeof extra.sourceType === "string" || typeof extra.displayName === "string";
	const explanation = described && typeof extra.explanation === "string" ? extra.explanation : undefined;
	const preview = receiptText(entity) ?? (described && typeof extra.preview === "string" ? extra.preview : undefined);
	const declarations = context ? records(extra.toolGroups) : undefined;
	const changes = context ? records(extra.stateDelta) : undefined;

	// 已配对结果的原始类别在证据中核对，详情直接展示对应工具及其参数
	if (toolRequest) handled.add("sourceType");

	// 用途、轨道和摘要已用于标题或专属说明
	if (described) {
		handled.add("masked");
		handled.add("displayName");
		handled.add("track");
	}
	if (index && extra.lastMessageDate != null) handled.add("lastMessageDate");
	if (typeof extra.callEntity === "string") handled.add("callEntity");
	if (extra.parameterSourceKey && extra.parameterSourceKey === extra.inputSourceKey) handled.add("parameterSource");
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
	const firstRecord = entity.kind === "agent" && typeof extra.firstRecordTime === "number" && extra.firstRecordTime === entity.start;

	// 模型轮次和子代理日志可能只给出记录时点，不能用作运行时长
	if (roundTime) handled.add("roundTimestamp");
	if (firstRecord) handled.add("firstRecordTime");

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

	// 优先使用插件注册的显示名称，保留既有字段标签和未知字段的原名
	const request = entity.kind === "turn" && typeof extra.state === "number";
	const reference = context && (extra.materialKind !== undefined || extra.referenceStatus !== undefined || !!extra.availabilityKey);
	const labeled = described && (!context || reference);
	const language = useLanguageVersion();
	const labels = useMemo(() => {
		const result = new Map(Array.from(metadata, ([key, label]) => [key, w(label)]));
		if (key === "compaction") {
			result.set("responseId", w("compactionResponseId"));
			result.set("itemId", w("compactionItemId"));
			result.set("replacementCount", w("compactionReplacementCount"));
			result.set("window", w("compactionWindow"));
			result.set("previousWindow", w("compactionPrevious"));
		}
		if (labeled) for (const [key, title] of activityFields) result.set(key, w(title));
		if (reference) {
			result.set("type", w("materialType"));
			result.set("name", w("materialName"));
		}
		if (request) result.set("state", w("responseCode"));
		for (const field of extensions?.fields ?? []) {
			if (field.title !== field.id) result.set(field.id, field.title);
		}
		return result;
	}, [key, labeled, reference, request, extensions?.fields, language]);

	// 将实际命令、输入和输出放在通用属性前，保留插件声明的字段分组及重复参数的原文
	const fields = Object.entries(extra).filter(([k]) => !handled.has(k) && !primary.includes(k));
	const compact = fields.filter(([k, v]) => labels.has(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"));
	const blockLabels = labeled ? activityBlocks : undefined;

	/**
	 * 仅对拥有显式词典键的属性应用译文，原生参数继续交给原文或代码视图
	 * @param key 展示属性的字段名
	 */
	function displayValue(key: string) {
		const value = extra[key];
		return typeof value === "string" ? pluginField(value, extra[key + "Key"]) : value;
	}

	return <>
		{detail.compaction && <CompactionDetails key={data.snap.id + ":" + entity.id} snapshot={data.snap.id} entity={entity}
			info={detail.compaction} actor={actor?.name ? pluginText(actor.name, actor.nameMessage) : entity.actor}/>}
		{explanation && <p className="context-explanation">{pluginField(explanation, extra.explanationKey, extra.explanationArgs)}</p>}
		{declarations && <ToolDeclarations groups={declarations}/>}
		{changes && <WorldChanges entries={changes} full={extra.full === true}/>}
		{preview && !detail.compaction && !declarations && !changes && preview !== extra.command && preview !== entity.text &&
			<p className="note context-preview">{preview}</p>}
		{index && <IndexTiming fields={extra}/>}
		{call && <button className="stretch" onClick={() => select(call.id, true, { view: "events", panel: "details" })}>
			{tr("web.relatedCallNumber", "对应调用 #{index}", "Related call #{index}", { index: call.sequence })} · {activityTitle(call)}<i/><ArrowRight/>
		</button>}
		{notification && <button className="stretch" onClick={() => select(notification.id, true, { view: "events", panel: "details" })}>
			{tr("web.taskNotificationNumber", "后续任务通知 #{index}", "Task notification #{index}", { index: notification.sequence })} · {activityTitle(notification)}<i/><ArrowRight/>
		</button>}
		{delivery && <button className="stretch" onClick={() => select(delivery.id, true, { view: "events", panel: "details" })}>
			{tr("web.messageDeliveryNumber", "消息交付记录 #{index}", "Message delivery #{index}", { index: delivery.sequence })} · {activityTitle(delivery)}<i/><ArrowRight/>
		</button>}
		{read && <button className="stretch" onClick={() => {select(entity.id, true, { view: "files" }); if (!embedded) update({ drawer: undefined });}}>{fileIcon}{w("viewFileRead")}<i/><ArrowRight/></button>}
		{versions.length > 0 && <button className="stretch" onClick={() => {move({ view: "files", reveal: true }, true); if (!embedded) update({ drawer: undefined });}}>{fileIcon}{message("web.versionCount", "{count} file versions", {
			zh: "{count} 个文件版本", en: { one: "{count} file version", other: "{count} file versions" }
		}, { count: versions.length }, "count")}<i/><ArrowRight/></button>}
		{/* 结构化参数中的命令和其余选项在同一块内预览，复制时保留整份参数 */}
		{toolRequest?.command !== undefined && <Block name="command" label={w("command")} value={toolRequest.command}/>}
		{toolRequest?.input !== undefined && <Block name="input" label={w("arguments")} value={toolRequest.input}/>}
		{primary.filter(k => !handled.has(k) && Object.hasOwn(extra, k)).map(k => {
			const value = extra[k];
			const duplicate = (k === "input" || k === "arguments") && typeof extra.command === "string" &&
				(value === extra.command || value && typeof value === "object" && "command" in value && value.command === extra.command);

			// 只给有明确读取关系和源码路径的文件正文着色，终端控制序列仍由输出预览处理
			const code = read && k === "output" && typeof extra.path === "string" && sourceFile.test(extra.path)
				&& typeof value === "string" && !value.includes("\x1b");
			const label = blockLabels?.get(k);
			const largeOutput = ["output", "stdout", "stderr", "aggregated_output"].includes(k) &&
				(typeof value === "string" ? value.length > 4096 : !!value && typeof value === "object");
			return <Block key={k} name={k} label={label && w(label)} value={value} type={code ? "code" : undefined}
				collapsed={!!duplicate || !!detail.endpoints?.length && largeOutput}/>;
		})}
		{!detail.compaction && entity.text !== undefined && <Block name={terminal ? w("result2") : w("text")} value={entity.text} type={key === "message" ? "markdown" : terminal ? "terminal" : "code"}/>}
		<details open={!detail.compaction}>
			<Summary>{w("activityProperties")}</Summary>
			<dl>
				<dt>{w("type")}</dt><dd>{entity.kind} · {entity.type}</dd>
				{entity.phase && <><dt>{w("phase")}</dt><dd>{entity.phase}</dd></>}
				{entity.actor && <><dt>{w("actor")}</dt><dd>{actor?.name ? pluginText(actor.name, actor.nameMessage) : entity.actor}</dd></>}
				{!index && !detail.compaction && <><dt>{roundTime ? w("recordedAt") : firstRecord ? w("firstRecord") : w("start")}</dt><dd className="mono" title={String(entity.start ?? "")}>{time(entity)} {entity.clock}</dd></>}
				{roundTime && <><dt>{w("duration")}</dt><dd>{w("turnTimestampOnlyDurationIsUnavailable")}</dd></>}
				{compact.map(([k]) => <ActivityValue key={k} name={k} label={labels.get(k)!} value={displayValue(k)} date={k === "responseTimestamp" || k === "observedEnd" || k === "costStartTime"}/>)}
				{metrics.map((m, i) => <div className="pair" key={i}>
					<dt title={m.metric}>{extensions?.metrics?.find(def => def.id === m.metric && def.unit === m.unit)?.title ?? m.metric}</dt>
					<dd className="mono">{m.value.toLocaleString(getLocale())} {m.unit} · {m.mode}</dd>
				</div>)}
			</dl>
		</details>
		{blocks.map(b => {
			const fields = b.fields.filter(k => Object.hasOwn(extra, k) && !(detail.compaction && compactionFields.has(k)));
			if (!fields.length) return null;
			if (b.type === "properties") return <details open={!detail.compaction} key={b.id}><Summary>{b.title}</Summary>
				<dl>{fields.map(k => <ActivityValue key={k} name={k} label={labels.get(k) ?? k} value={displayValue(k)} date={k === "observedEnd" || k === "costStartTime"}/>)}</dl>
			</details>;
			return <section key={b.id}><h3>{b.title}</h3>{fields.map(k => <Block key={k} name={k} type={b.type} value={extra[k]}/>)}</section>;
		})}
		{fields.filter(field => !compact.includes(field)).map(([k, v]) => <Block key={k} collapsed={!!detail.compaction || index && k === "timing" ||
			!!detail.endpoints?.length && (/Id$/.test(k) || /_id$/.test(k) || !!v && typeof v === "object" && !blockLabels?.has(k))}
			shownOutput={toolRequest && k === "receipt" ? extra.output : undefined}
			label={index && k === "timing" ? w("rawIndexTime") : blockLabels?.has(k) ? w(blockLabels.get(k)!) : undefined}
			name={context && k === "tools" ? w("knownTools") : context && k === "state" ? w("visibleStateFields") : k} value={v}/>)}
		{changes && !!extra.state && Object.keys(extra.state).length > 0 && <Block name={w("recordedStateFields")} value={extra.state} collapsed/>}
		<Block name={w("objectId")} value={entity.id} collapsed/>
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

	/**
	 * 标明状态采样时点，避免混淆选中活动与比较基准各自的状态边界
	 * @param value 采样位于事件之前或之后
	 */
	const sideTitle = (value: string) => value === "before" ? w("beforeEvent") : w("afterEvent");

	/**
	 * 将状态值投影为当前语言，保留原始执行者、路径和版本标识
	 * @param state 当前快照或比较基准在选中边界的状态
	 */
	const stateEntries = (state: IDetail["state"]) => {
		const fields = {
			boundary: sideTitle(state.boundary), actor: state.actor ?? w("unknown"),
			concurrentActivities: state.concurrentActivities.map(r => pluginText(r.title, r.titleMessage)),
			activeParticipants: state.activeParticipants,
			runningTools: state.runningTools.map(r => pluginText(r.title, r.titleMessage)),
			latestReadings: state.latestReadings.map(m => [m.metric, number(m.value), m.unit, m.mode, m.scope].join(" · ")),
			latestFileVersions: state.latestFileVersions.map(file => ({ ...file, material: w(file.material) })),
			lastKnownState: state.lastKnownState.map(r => [r.kind, pluginText(r.title, r.titleMessage), r.outcome && w(outcomes[r.outcome]), r.model, r.path].filter(Boolean).join(" · "))
		} satisfies Record<TKey & keyof IDetail["state"], unknown>;
		return (Object.keys(fields) as (keyof typeof fields)[]).map(k => [k, fields[k]] as const);
	};
	const entries = stateEntries(detail.state);
	return <>
		<div className="bar">
			<ToggleGroup.Root className="detail-mode row" type="single" aria-label={w("stateBoundary")} value={side}
				onValueChange={v => {if (v === "before" || v === "after") move({ side: v }, true);}}>
				{(["before", "after"] as const).map(v => <ToggleGroup.Item key={v} value={v}>{sideTitle(v)}</ToggleGroup.Item>)}
			</ToggleGroup.Root>
			<i/><small>#{detail.entity.sequence}</small>
		</div>
		<p className="note">{w("onlyRecordedStateIsShownMissingValues")}</p>
		{base && <details open><Summary>{tr("web.compareBoundary", "基准{before}与当前{current}", "Baseline {before} vs. current {current}", { before: sideTitle(base.side), current: sideTitle(side) })}</Summary>
			<ComparisonTable left={new Map(stateEntries(base.detail.state))} right={new Map(entries)}/>
		</details>}
		<dl className="state-text">{entries.filter(([, value]) => !Array.isArray(value) && typeof value !== "object").map(([k, v]) =>
			<div className="pair" key={k}><dt>{w(k)}</dt><dd>{format(v)}</dd></div>
		)}</dl>
		{entries.map(([k, v]) => {
			if (!Array.isArray(v)) return typeof v === "object" ? <Block key={k} value={v} name={k}/> : null;
			return <details open={v.length > 0} key={k}><Summary>{w(k)}<small>{number(v.length)}</small><i/><CopyButton text={format(v)} label={tr("web.copyStateField", "复制{field}", "Copy {field}", { field: w(k) })}/></Summary>
				{!v.length && <p className="note">{w("noRecordsToShow")}</p>}
				{v.map((item, i) => {
					if (typeof item === "string") return <div key={i} className="state-item">{item}</div>;
					const version = data.info.revisions.find(r => r.id === item.version);
					if (version) return <button className="relation" key={i} onClick={() => {
						select(version.entity, true, { view: "files", version: version.id });
						if (!embedded) update({ drawer: undefined });
					}}>
						<div className="row">{fileIcon}<span className="truncate" title={item.path}>{item.path}</span><i/><ArrowRight/></div>
						<small>{item.material}{item.checkpoint && " · " + item.checkpoint}{item.active === false && w("inactive")}</small>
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
				update({ notice: () => w("theRelatedSnapshotChangedOrIsUnavailable") });
				recheck();
			}
		} finally {
			if (!c.signal.aborted) setChecking(false);
		}
	};
	return <>
		<h3>{tr("web.relationshipsCount", "执行关系 · {index}", "Relationships · {index}", { index: relatives.length })}</h3>
		{relatives.map((r, i) => {
			const other = r.from === id ? r.to : r.from;
			const target = data.byId.get(other);
			// 已核实的读取关系指向文件，文件标识不属于活动表
			if (r.kind === "reads" && r.from === id && r.confidence === "confirmed") {
				const file = data.info.artifacts.find(f => f.id === r.to);
				if (file || data.page) return <button key={i} className="relation" onClick={() => select(id, true, { view: "files", panel: "details" })}>
					<small>{w("fileReadConfirmed")}</small><div className="row"><span className="truncate">{file?.path ?? w("fileHistory")}</span><i/><ArrowRight/></div>
				</button>;
			}
			return <button className="relation" key={i} disabled={!target && !data.page} onClick={() => select(other, true, { view: "events" })}>
				<small>{r.from === id ? w("downstream") : w("upstream")} · {r.kind} · {r.confidence === "confirmed" ? w("confirmed") : w("inferred")}</small>
				<div className="row"><span className="truncate">{target ? activityTitle(target) : data.page ? w("showEvents") : w("missingTarget")}</span><i/><ArrowRight/></div>
			</button>;
		})}
		<h3>{tr("web.otherSourcesCount", "跨来源记录 · {index}", "Other sources · {index}", { index: detail.related.length })}</h3>
		{detail.pending && <p className="note">{w("checkingOtherSources")}</p>}
		{detail.notice && <p className="note">{detail.notice === "snapshot.stale" ? w("showingTheOldSnapshotRefreshToVerify") : w("someSourcesCouldNotBeReadRefresh")}</p>}
		{!detail.related.length && !detail.pending && !detail.notice && <p className="note">{w("noRelatedRecordsFound")}</p>}
		{checking && <p className="note">{w("verifyingSnapshot")}</p>}
		{detail.related.map(({ entity, agent, confidence }, i) => <section key={i}>
			<button className="relation" disabled={checking} onClick={() => void follow(detail.related[i]!)}>
				<small>{agent} · {confidence === "confirmed" ? w("confirmed") : w("candidate")} · {entity.phase ?? entity.type}</small>
				<div className="row">{activityTitle(entity)}<i/><ArrowRight/></div>
			</button>
			{entity.text && <Block name={w("record")} value={entity.text}/>}
			{entity.evidence.map((ref, j) => <details key={j}><Summary>{tr("web.relatedEvidenceCount", "关联证据 {index}", "Related evidence {index}", { index: j + 1 })}</Summary><Evidence refData={ref}/></details>)}
		</section>)}
	</>;
}

/**
 * 将操作内的每份事实定位到其自身证据，同一实体或同一证据的不同角色也可独立选中
 * @param props 由快照返回的全部操作端点
 */
function OperationEvidence({ points }: {
	/** 所选活动参与的各个操作的事实端点 */
	points: NonNullable<IDetail["endpoints"]>;
}) {
	const { at, data } = useApp();
	const selected = at.fact ?? matchingEndpoints(at.selected)?.[0]?.fact;
	const row = data?.byId.get(at.selected);
	const local = points.filter(item => item.entity === at.selected && (!item.evidence.length || item.evidence.includes(at.record)));
	const active = local.find(item => item.fact === selected) ?? local.find(item => row && primaryPoint(row)?.fact === item.fact) ?? local[0];
	const point = row?.endpoints?.find(item => item.fact === active?.fact);
	const heading = row && activityHeading(row);
	const target = row?.activity?.path ?? row?.activity?.command?.preview;
	const range = at.range && { clock: at.clock ?? "unix", start: at.range[0], end: at.range[1] };
	return <nav className="operation-evidence" aria-label={w("operationEvidence")}>
		{heading && <p className="operation-heading">{heading}{target && !heading.includes(target) && <code>{target}</code>}</p>}
		{(point?.conflict || active?.outcome === "conflict") && <p className="operation-conflict">{w("resultConflict")}</p>}
		{!!point?.candidates?.length && <button type="button" className="candidate-link" onClick={() => move({ panel: "relations" }, true)}>
			{tr("web.inferredCandidates", "推断候选 · {count}，查看关联依据", "Inferred candidates · {count}, view related records", { count: point.candidates.length })}
		</button>}
		<h3>{w("operationEvidence")}</h3>
		{points.map(point => {
			const hit = matchingEndpoints(point.entity)?.some(item => item.fact === point.fact);

			// 小入口保留原始轻量行，按引擎同一半开区间判窗，缺页端点不借用载体时刻
			const carrier = range && data?.byId.get(point.entity);
			const endpoint = carrier?.endpoints?.find(item => item.fact === point.fact);
			const outside = range && (point.context || carrier && endpoint && !within(carrier, endpoint, range));
			return <button type="button" key={point.fact} data-endpoint={point.role} data-hit={hit || undefined}
				aria-current={active === point} onClick={() => select(point.entity, true, {
					panel: "evidence", fact: point.fact, record: point.evidence[0] ?? 0,
				})}>
				<span><span className="mono">#{point.sequence}</span> {w(roleLabels[point.role])}</span>
				{point.outcome && <span>{point.outcome === "conflict" ? w("resultConflict") : w(outcomes[point.outcome])}</span>}
				{outside && <WindowContext/>}
				{point.durationMs !== undefined && <small>{w("responseDuration")} {tr("web.milliseconds", "{n} ms", "{n} ms", { n: point.durationMs })}</small>}
				{point.executionMs !== undefined && <small>{w("executionDuration")} {tr("web.milliseconds", "{n} ms", "{n} ms", { n: point.executionMs })}</small>}
				{point.reportedMs.map((ms, index) => <small key={index} title={point.reported[index]?.source}>
					{w("reportedDuration")} {tr("web.milliseconds", "{n} ms", "{n} ms", { n: ms })}
				</small>)}
			</button>;
		})}
	</nav>;
}

/**
 * 检查器跟随选择，比较基准保留其原有快照身份
 * @param props 数据来源与布局动作
 */
export function Inspector({ data: loaded, extensions, large, toggle, onClose }: IInspector & {
	/** 是否已最大化 */
	large: boolean;

	/** 切换最大化，嵌入页没有独立布局可调整 */
	toggle?: () => void;

	/** 关闭桌面检查器或窄屏抽屉 */
	onClose?: () => void;
}) {
	const { at, base } = useApp();
	const { selected, panel, record, side } = at;
	const [generation, setGeneration] = useState(0);
	const [expanded, setExpanded] = useState<string>();
	const key = JSON.stringify([loaded.snap.id, selected]);
	const compact = !!loaded.page && expanded !== key && panel === "details" && !base && loaded.byId.get(selected)?.kind !== "compaction";
	const [, detail, error] = useDetail(loaded.snap.id, selected, side, panel === "relations", generation, compact);

	// 时间轴可定位到当前页之外的压缩，紧凑查询确认类别后只为本次选中的活动补读摘要
	useEffect(() => {
		if (compact && detail?.compaction) setExpanded(key);
	}, [key, compact, detail?.compaction]);

	// 局部读数、版本和关系只用于本次检查与比较，不能反写当前列表或其他活动
	const data = useMemo(() => detail?.materials ? { ...loaded, info: { ...loaded.info, ...detail.materials } } : loaded,
		[loaded, detail?.materials]);
	const ref = useRef<HTMLDivElement>(null);
	const [comparing, setComparing] = useState(false);
	const previousScroll = useRef<number | undefined>(undefined);
	const evidence = detail?.entity.evidence ?? [];
	const active = evidence[record];

	/** 让本机服务校验证据来源，仅打开当前仍在查看的原始记录 */
	const showSource = async () => {
		// 风险说明和操作名称只能来自官方词典，取消时不申请原文件定位
		if (!window.confirm(w("openOriginalFileInVsCode") + "\n\n" + w("theOriginalFileMayContainInformationRedacted"))) return;
		try {
			const result = await api<{
				/** 由快照定位的 VS Code 文件地址 */
				uri: string;
			}>("editor", { snapshot: data.snap.id, entity: selected, index: String(record) });
			const current = useApp.getState();
			if (current.data?.snap.id !== data.snap.id || current.at.selected !== selected || current.at.record !== record) return;
			if (result.uri.startsWith("vscode://file/")) window.location.assign(result.uri);
		} catch {
			update({ notice: () => w("theSourceChangedOrIsUnavailableRefresh") });
		}
	};

	// 详情页直接展示比较，其余页签临时查看时保留原来的证据或状态内容
	const metrics = useMemo(() => data.info.measurements.filter(m => m.subject === selected), [data.info.measurements, selected]);
	const pinned = base?.snapshot === data.snap.id && base.detail.entity.id === selected && base.side === side;
	const canCompare = !!base && !pinned && !!detail;
	const preview = canCompare && comparing && panel !== "details";
	const identity = detail?.entity ?? data.byId.get(selected);
	const name = identity && activityTitle({ ...identity, endpoints: data.byId.get(selected)?.endpoints });
	const original = identity?.attributes?.sourceType;
	const source = detail?.request ? oneLine(detail.request.toolName) : original;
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

	const body = <div id="detail" ref={ref} className="scroll" data-ready-entity={detail?.entity.id} data-compact={compact && !!detail || undefined}>
		<div className="inspector-head">
			{identity && <div className="identity">
				<div className="row"><span>{w(groups[group(identity)]![0])} <span className="mono">#{identity.sequence}</span></span>
					<i/>{elapsed(identity) !== undefined && <span className="mono">{duration(elapsed(identity))}</span>}
					{identity.outcome && <Status value={identity.outcome}/>}
				</div>
				{detail ? <h2 title={detail.request ? [protocol, name].filter(Boolean).join(" · ") : activityTitle(identity)}>
					{protocol && <code className="context-protocol">{protocol}</code>}{name}
				</h2> :
					<strong className="truncate">{name}</strong>}
			</div>}
			{base && <div className="bar pinned">
				<Pin aria-hidden/>
				<span className="truncate" title={activityTitle(base.detail.entity) + " · " + base.snapshot}>{tr("web.baselineNumber", "基准 #{index}", "Baseline #{index}", { index: base.detail.entity.sequence })} · {activityTitle(base.detail.entity)}</span>
				{base.snapshot !== data.snap.id && <small title={base.snapshot}>{tr("web.snapshotId", "快照 {id}", "Snapshot {id}", { id: base.snapshot.slice(0, 6) })}</small>}
				{canCompare && panel !== "details" && <button className="compare-action" aria-pressed={preview} onClick={() => {
					if (!preview) previousScroll.current = ref.current?.scrollTop ?? 0;
					setComparing(!preview);
				}}>{preview ? tr("web.backToPanel", "返回{panel}", "Back to {panel}", { panel: w(panel === "state" ? "status" : panel) }) : w("compare")}</button>}
				{base.snapshot === data.snap.id && <IconButton label={w("goToBaseline")} icon={ArrowRight} onClick={() => select(base.detail.entity.id, true, { side: base.side, view: "events", panel: "details" })}/>}
				<IconButton label={w("clearBaseline")} icon={X} onClick={() => update({ base: undefined })}/>
			</div>}
		</div>
		{!detail ? <p className="empty">{!selected ? w("selectAnActivityForDetails") : error ?? w("loading")}</p> : <>
			{canCompare && (panel === "details" || preview) && <Compare base={base} entity={detail.entity} metrics={metrics}/>}
			<div hidden={preview} key={selected}>
				{!!detail.endpoints?.length && (panel === "details" || panel === "evidence") && <OperationEvidence points={detail.endpoints}/>}
				{panel === "details" && <>
					{pinned && <p className="note">{w("baselineSetSelectAnotherActivityToCompare")}</p>}
					{/* 对话由消息与展开的执行段控制加载，其他视图可直接从活动详情看图 */}
					{(at.view !== "conversation" || !data.chat.messages.length) && !!detail.entity.images &&
						<SessionImages entity={detail.entity.id} count={detail.entity.images}/>}
					{compact && detail.truncated && <button className="load-full" data-load-full onClick={() => setExpanded(key)}>
						<TextOutput/>{w("loadFullDetail")}
					</button>}
					<Properties detail={detail} data={data} extensions={extensions} metrics={metrics}/>
				</>}
				{panel === "state" && <StateView data={data} detail={detail} base={pinned ? undefined : base}/>}
				{panel === "relations" && <Relationships data={data} detail={detail} recheck={() => setGeneration(n => n + 1)}/>}
				{panel === "evidence" && detail.request && typeof original === "string" &&
					<dl><ActivityValue name="sourceType" label={w("originalType")} value={original}/></dl>}
				{panel === "evidence" && (active ? <Evidence refData={active} records={evidence} record={record}
					openSource={!pagesMode && document.documentElement.dataset.server !== "true" && /\.(?:jsonl?|log|txt|ndjson)$/i.test(active.path) ? showSource : undefined}/> :
					<div className="empty">{evidence.length ? <>{w("evidenceLocationExpired")}<button onClick={() => move({ record: 0 }, true)}>{w("showFirstEvidence")}</button></> : w("noEvidenceAttached")}</div>)}
			</div>
		</>}
	</div>;

	return <aside className="inspector" aria-label={w("activityInspector")}>
		<Tabs items={inspectors} renderItem={tab => w(tab === "state" ? "status" : tab)} value={panel} label={w("inspectorViews")} onChange={p => move({ panel: p }, true)}
			dot={detail?.related.length ? "relations" : undefined} content={body}>
			{toggle && <IconButton className="inspect-resize" label={large ? w("restoreInspector") : w("maximizeInspector")} icon={large ? Restore : Maximize} onClick={toggle}/>}
			{!embedded && <IconButton label={w("closeInspector")} icon={X} onClick={onClose ?? (() => update({ drawer: undefined }))}/>}
		</Tabs>
		<div className="bar inspect-foot">
			<button disabled={!detail || pinned || !!detail.truncated} onClick={() => detail && update({ base: { snapshot: data.snap.id, entry: at.entry, detail, side, measurements: metrics } })}><CompareIcon/>{pinned ? w("currentBaseline") : base ? w("replaceBaseline") : w("setAsBaseline")}</button>
			<i/><small>{w("link")}</small><CopyButton label={w("copyLink")} text={location.origin + location.pathname + languageQuery() + link(at)}/>
		</div>
	</aside>;
}
