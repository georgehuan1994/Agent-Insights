import { tr, useLanguageVersion } from "./i18n.ts";
import { pluginText, quantity, tokenCount, w } from "./messages.ts";
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { GapButton, MatchExcerpt, type ISearchContext } from "./search.tsx";
import { searchLines, type TChatLine } from "./search-results.ts";
import { compactLines } from "./chat-lines.ts";
import { operationStep, expandableOperation, primaryPoint, resultPoint, type IReadingOperation } from "./operation-members.ts";
import { InferredNotice, ReadingPoints, WindowContext } from "./reading-points.tsx";
import { eventExcerpt, hasEventBody } from "./event-search.ts";
import { ActivityBody, activityHeading, useBodyExpansion } from "./activity-summary.tsx";
import { activityLabel, activityParts, failureKey, failuresIn, messageLabel, messageRole, oneLine, pinnedMessages, processSummary, readingRows, visibleLines, type IConversation, type IProcessGroup, type IReadingContext } from "./conversation.ts";
import { Dialog, duration, elapsed, group, Markdown, ROW_HEIGHT, Status, time } from "./display.tsx";
import { ReadingBar } from "./reading.tsx";
import { Alert, CaretDown, CaretRight, FlatList, groups, Robot, Search, User } from "./icons.ts";
import { useDetail } from "./inspector.tsx";
import { SessionImages } from "./session-images.tsx";
import { directoryMessages, inspect, move, restored, select, update, useApp, type ILoaded } from "./model.ts";
import "./chat.css";

/**
 * 在紧凑活动标题中也显示压缩所属参与者，避免按代理名称猜测归属
 * @param props 当前活动声明的参与者
 */
function CompactionActor({ id }: {
	/** 参与者的快照内标识 */
	id: string;
}) {
	const actor = useApp(s => s.data?.info.actors.find(a => a.id === id));
	return actor && <span className="activity-preview truncate">{pluginText(actor.name, actor.nameMessage)}</span>;
}

/**
 * 分栏显示协议原名、语义名称和安全预览，发言阶段只拆分工作台生成的角色标签
 * @param props 当前活动和子代理归属
 */
export function ActivityCaption({ row, chat, heading, compact }: {
	/** 已脱敏的列表活动 */
	row: IRow;

	/** 当前快照中的主线与子代理归属 */
	chat: IConversation;

	/** 多行布局的操作与目标，传入时预览由下方的正文展示 */
	heading?: string;

	/** 是否在操作清单中省略已有语义说明的协议名 */
	compact?: boolean;
}) {
	const { source, title, role, child, preview: raw, protection } = activityParts(row, chat);
	const preview = heading ? undefined : raw;
	const showSource = !compact || !(heading || role || preview);
	const [name, phase] = role ? title.split(" · ") : [heading ?? title];

	// 优先在搜索表达式的分支之间换行，避免长标识符把整个模式挤到标题下一行
	const pattern = compact && !!row.activity?.pattern;
	return <span className="activity-caption" data-role={role} data-kind={row.kind} data-source={source || undefined} data-summary={heading ? true : undefined}
		data-command={row.kind === "command" && name === w("runCommand") && !!preview || undefined}>
		{showSource && source && row.kind !== "compaction" && <span className="activity-source truncate">{source}</span>}
		{child && <span className="activity-child">{w("subagent")}</span>}
		<span className="activity-title truncate" data-pattern={pattern || undefined}>
			{pattern ? name?.split(/(?<=\|)/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr/>}{part}</Fragment>) : name}
		</span>
		{phase && <span className="activity-phase">{phase}</span>}
		{row.kind === "compaction" && row.actor && <CompactionActor id={row.actor}/>}
		{preview && <span className="activity-preview truncate">{preview}</span>}
		{protection && <span className="activity-protection">{protection}</span>}
	</span>;
}

/**
 * 显示主线发言，只有选中的长消息需要补读列表预览之外的正文
 * @param props 消息、快照与选中状态
 */
const Message = memo(function Message({ row, current, snapshot, match, nearby }: {
	/** 主线消息的安全预览 */
	row: IRow;

	/** 是否正在阅读该消息 */
	current: boolean;

	/** 所属快照标识 */
	snapshot: string;

	/** 正文或其他字段命中的安全片段 */
	match?: IRowMatch;

	/** 是否为帮助定位而保留的未命中发言 */
	nearby: boolean;
}) {
	useLanguageVersion();
	const long = row.text?.length === 240;
	// 大入口首条提问可能包含长正文，自动选中不应启动整段原文传输
	const paged = useApp(s => !!s.data?.page);
	const [requested, setRequested] = useState<string>();
	const reading = current && long && (!paged || requested === row.id);
	const [, full, error] = useDetail(snapshot, reading ? row.id : "");
	const body = full?.entity.text ?? row.text;
	const user = messageRole(row) === "user";
	const stage = row.message?.stage;
	const imageCount = row.images ?? row.attributes?.imageCount;
	const documentCount = row.attributes?.documentCount;
	const attachments = [
		typeof imageCount === "number" && imageCount > 0 && quantity("images", imageCount),
		typeof documentCount === "number" && documentCount > 0 && quantity("documents", documentCount)
	].filter(Boolean).join("、");
	const tone = user ? "user" : stage === "final" ? "final" : stage === "progress" ? "commentary" : "assistant";
	return <article className={"message " + tone} aria-current={current} data-entity={row.id} data-search={match ? "hit" : nearby ? "near" : undefined}
		aria-busy={reading && !full && !error || undefined} onClick={e => {
		// 复制正文时不移动焦点，也不切换右侧详情
		if (!window.getSelection()?.isCollapsed) return;
		e.currentTarget.closest<HTMLElement>("#events")?.focus({ preventScroll: true });
		select(row.id);
	}}>
		<div className="row message-title">
			{user ? <User weight="fill"/> : <Robot weight="fill"/>}
			<b>{messageLabel(row)}</b>
			{user && attachments && <small>{attachments}</small>}<i/>
			{row.outcome && <Status value={row.outcome}/>}<small className="mono">{time(row)}</small>
		</div>
		{body && <Markdown text={body}/>}
		{!!row.images && <SessionImages entity={row.id} count={row.images}/>}
		<MatchExcerpt match={match}/>
		{long && !full && !reading && <button className="more-message" onClick={() => setRequested(row.id)}>{w("showFullMessage")}<CaretRight/></button>}
		{current && error && <p className="note">{error}</p>}
	</article>;
});

/**
 * 显示执行段的活动数、摘要和异常入口，收起时由组头标出当前活动所在的位置
 * @param props 执行段的可见活动、展开状态和当前选择
 */
function Process({ block, open, toggle, hits, chat, selected, matches }: {
	/** 过滤后的活动及稳定段标识 */
	block: IProcessGroup;

	/** 是否展开了该段 */
	open: boolean;

	/** 切换本段的展开状态 */
	toggle: () => void;

	/** 实际命中的活动，不含临时展示的筛选外对象 */
	hits: ReadonlySet<string>;

	/** 异常活动所属的对话和子代理归属 */
	chat: IConversation;

	/** 本段中的选中活动标识，选中项不在本段可见范围时省略 */
	selected?: string;

	/** 当前关键词命中，范围外的临时选择不增加实体计数 */
	matches?: ISearchContext["matches"];
}) {
	// 筛选外的定位目标可以出现在组内，但不计入活动数和异常数
	const language = useLanguageVersion();
	const { count, images, summary, errors } = useMemo(() => {
		const rows = block.activities.filter(row => hits.has(row.id));
		// 直接按组内原始活动统计图片，避免操作合并后重复统计回执或遗漏搜索省略段
		return {
			count: rows.length,
			images: block.activities.reduce((sum, row) => sum + (row.images ?? 0), 0),
			summary: processSummary(matches || !rows.length ? block.activities : rows),
			errors: failuresIn(rows)
		};
	}, [block, hits, language, matches]);

	// 从当前选中项继续循环定位本段异常
	const current = errors.matched.find(row => row.id === selected);
	const previous = current ? errors.targets.findIndex(row => failureKey(row) === failureKey(current)) : -1;
	const next = errors.count ? errors.targets[(previous + 1) % errors.count] : undefined;

	// 展开时由真实活动声明当前位置，组头只保留归属提示
	return <div className="process" data-current={!!selected}>
		<button className="process-toggle" aria-expanded={open} aria-current={!!selected && !open} onClick={toggle}>
			{open ? <CaretDown weight="fill"/> : <CaretRight weight="fill"/>}
			<span className="truncate" title={summary}>{summary}</span>
			<small>{matches ? tr("web.groupHits", "命中 {hits} / {total}", "{hits} hits / {total}", { hits: count, total: block.activities.length }) :
				count ? quantity("activities", count) : w("outsideFilter")}{images > 0 && " · " + quantity("images", images)}</small>
		</button>
		{next && <button className="process-error" title={activityLabel(next, chat)} onClick={() => {
			select(next.id, true, { panel: "details" });
			inspect();
		}}>
			<Alert weight="fill"/><ActivityCaption row={next} chat={chat}/>
			<span>{next.outcome === "denied" ? w("denied2") : w("failed")}</span>
			{errors.matched.length > 1 && <span>{errors.label}{errors.count > 1 && w("goToNext")}</span>}
		</button>}
	</div>;
}

/**
 * 在同一虚拟行内展示操作和回执，保留独立的证据、搜索命中和键盘入口
 * @param props 发起活动、可见回执及当前阅读状态
 */
function Operation({ row, result, members, chat, selected, search, stripe, outside, expanded, onToggle, details, onDetails }: IReadingOperation & {
	/** 是否展开本次操作的其他端点 */
	details: boolean;

	/** 切换操作内的控制请求、尝试及其他证据 */
	onDetails: () => void;

	/** 当前会话的主线和代理归属 */
	chat: IConversation;

	/** 当前检查器选中的原始记录 */
	selected: string;

	/** 当前搜索命中的字段与摘录 */
	search?: ISearchContext;

	/** 是否使用交替行背景色 */
	stripe: boolean;

	/** 是否临时揭示了筛选外的操作 */
	outside: boolean;

	/** 是否就地展示完整命令或脚本 */
	expanded: boolean;

	/** 切换命令或脚本预览 */
	onToggle: () => void;
}) {
	const fact = useApp(s => s.at.fact);
	const operation = { row, result, members };
	const primary = primaryPoint(row);
	const terminal = resultPoint(operation);
	const heading = activityHeading(row);
	const match = search?.matches.get(row.id);
	const response = result && result !== row ? search?.matches.get(result.id) : undefined;
	const active = selected === row.id && (!fact || fact === primary?.fact);
	const returned = selected === result?.id && (fact ? fact === terminal?.fact : result !== row);
	const inside = !active && !returned && (row.id === selected || members?.some(child => child.id === selected));
	const extras = [row, ...members ?? []].reduce((sum, child) => sum + (child.endpoints?.length || 1), 0) - (result ? 2 : 1);
	const opened = details || !!inside || !!members?.some(child => child !== result && search?.matches.has(child.id));
	const length = primary ? primary.durationMs ?? primary.executionMs : elapsed(row);
	const outcome = primary?.outcome ?? row.outcome;
	const receipt = result && activityParts(result, chat);
	const preview = receipt?.preview || receipt?.protection;
	const state = match ? "hit" : search ? "near" : undefined;
	const caption = <>{groups[group(row)]![1]}<ActivityCaption row={row} chat={chat} heading={heading}/>
		{primary?.context || row.context ? <WindowContext/> : outside && <small className="outside">{w("outsideFilter")}</small>}
		{length !== undefined && <small className="mono">{duration(length)}</small>}
		{primary?.conflict || outcome === "conflict" ? <small>{w("resultConflict")}</small> : outcome && <Status value={outcome}/>}
		<small className="mono">{time(row)}</small>
	</>;

	/**
	 * 展示本次点击的原始记录，避免仅复制路径时改变检查器
	 * @param id 调用或回执的原始活动标识
	 * @param response 是否选择当前请求独立或内联的终回执
	 */
	function open(id: string, response = false) {
		if (!window.getSelection()?.isCollapsed) return;
		const point = response ? terminal : primary;
		select(id, false, { panel: "details", ...(point && { fact: point.fact, record: point.evidence[0] ?? 0 }) });
		inspect();
	}

	// 普通协议行沿用紧凑的单行排版，带图活动为缩略图保留独立的按钮
	if (!result && !heading && !extras && !row.images) return <button className="process-activity" data-entity={row.id} aria-current={active}
		title={activityLabel(row, chat)} data-search={state} data-stripe={stripe} data-child={chat.delegated.has(row.id)}
		onClick={() => open(row.id)}>{caption}<MatchExcerpt match={match}/></button>;

	// 标题、命令展开控件和回执各自接收焦点，不在按钮中嵌套按钮
	return <div className="process-activity operation" data-entity={returned || inside ? selected : row.id} aria-current={active || returned || !!inside}
		data-stripe={stripe} data-child={chat.delegated.has(row.id)} data-search={result ? undefined : state}>
		<div className="operation-main" data-search={result ? state : undefined} aria-current={active} onClick={() => open(row.id)}>
			<button className="operation-title" title={activityLabel(row, chat)} data-request={row.id}>{caption}</button>
			<ActivityBody row={row} match={match} expanded={expanded} onToggle={onToggle}/>
			<MatchExcerpt match={eventExcerpt(row, match)}/>
		</div>
		{result && <button className="operation-result" data-result={result.id} aria-current={returned}
			title={activityLabel(result, chat)} data-search={response ? "hit" : search ? "near" : undefined} onClick={() => open(result.id, true)}>
			<span className="operation-return" data-outcome={terminal?.outcome ?? result.outcome}>
				{(terminal?.context || result.context) && <WindowContext/>}
				<span>{w("result")}</span>
				{preview && <span className="activity-preview truncate">{preview}</span>}
				{typeof result.attributes?.exitCode === "number" && <span>{tr("web.commandExit", "退出码 {code}", "Exit {code}", { code: result.attributes.exitCode })}</span>}
				<small className="mono">{time(result)}</small>
			</span>
			{/* 回执中再次出现同一路径时保留命中状态，原文只在调用侧高亮一次 */}
			<MatchExcerpt match={match && response?.field === "receipt" ? eventExcerpt(row, response) : response}/>
		</button>}
		{/* 外置回执已包含在成员中，内联回执归主行，避免将结果图片展示两次 */}
		{!!row.images && <SessionImages entity={row.id} count={row.images}/>}
		{members?.map(member => member.images ? <SessionImages key={member.id} entity={member.id} count={member.images}/> : null)}
		<InferredNotice {...operation}/>
		{extras > 0 && <>
			<button type="button" className="operation-more" aria-expanded={opened} aria-disabled={opened && !details || undefined}
				onClick={() => { if (!opened || details) onDetails(); }}>
				{opened ? <CaretDown/> : <CaretRight/>}{tr("web.extraOperationPoints", "其他端点 · {count}", "Other endpoints · {count}", { count: extras })}
			</button>
			{opened && <ReadingPoints {...operation} chat={chat} inChat matches={search?.matches}/>}
		</>}
	</div>;
}

/**
 * 在对话中逐条展示执行记录，可通过鼠标或键盘查看对应证据
 * @param props 当前快照及筛选范围
 */
export function Chat({ data, hits, searching, search }: {
	/** 已建立对话索引的快照 */
	data: ILoaded;

	/** 当前筛选及框选范围内的活动 */
	hits: ReadonlySet<string>;

	/** 是否还在等待本次筛选的结果 */
	searching: boolean;

	/** 关键词搜索期间的上下文范围，纯结构化筛选省略 */
	search?: ISearchContext;
}) {
	const at = useApp(s => s.at);
	const scroller = useRef<HTMLDivElement>(null);
	const { chat } = data;
	const show = at.reveal && !hits.has(at.selected) ? at.selected : hits.size ? search?.anchor : undefined;
	const filter = hits.size === data.rows.length ? undefined : hits;
	const scope = search?.scope;
	const allowed = useMemo(() => scope && scope !== data.rows ? new Set(scope.map(row => row.id)) : undefined, [scope, data.rows]);
	const { items: lines, opened } = useMemo(() => search ? searchLines(chat, allowed, hits, at.expanded, search.gaps, show) :
		{ items: visibleLines(chat, at.expanded, filter, show) as TChatLine[], opened: undefined }, [search, chat, allowed, hits, at.expanded, filter, show]);
	const selected = at.selected;
	const [auxiliary, setAuxiliary] = useState<ReadonlySet<string>>(new Set());
	const expansion = useBodyExpansion(data.byId.get(selected), at.fact);
	const [details, setDetails] = useState<ReadonlySet<string>>(new Set());
	const warnings = useMemo(() => new Set(data.info.diagnostics.filter(d => d.entity && d.severity !== "info").map(d => d.entity!)), [data.info]);
	const reveal = at.reveal ? selected : at.reading;
	const queryHits = at.query.trim() ? hits : undefined;
	const { items, results, members, owners } = useMemo(() => compactLines(lines, auxiliary, warnings, queryHits, reveal, at.inferred),
		[lines, auxiliary, warnings, queryHits, reveal, at.inferred]);

	/**
	 * 只改变当前视图的展开状态，虚拟行离屏后再次挂载仍保持用户的选择
	 * @param previous 已展开的活动或辅助组
	 * @param id 当前操作的活动标识
	 */
	function toggled(previous: ReadonlySet<string>, id: string) {
		const next = new Set(previous);
		if (!next.delete(id)) next.add(id);
		return next;
	}

	/**
	 * 读取搜索自动展开与常规手动展开合并后的组状态
	 * @param id 组内第一条活动的真实标识
	 */
	function isOpen(id: string) {
		return opened ? opened.has(id) : !!at.expanded.get(id);
	}

	// 筛选隐藏选中项时不标记同段的其他命中，收起后键盘导航从组头继续
	const currentGroup = at.reveal || hits.has(selected) || search && at.search?.browsed ? chat.owner.get(selected) : undefined;
	const current = useMemo(() => items.findIndex(item => "activities" in item ?
		item.id === currentGroup && !isOpen(item.id) : "auxiliary" in item ? !item.open && item.auxiliary.some(row => row.id === selected) :
			item.id === (owners.get(selected) ?? selected)), [items, owners, selected, currentGroup, at.expanded, opened]);

	// 普通切页优先找真实活动，目标所在段仍收起时只滚到摘要
	const reading = at.reading;
	const destination = useMemo(() => {
		if (!reading) return -1;
		const group = chat.owner.get(reading);
		return items.findIndex(item => "activities" in item ?
			item.id === group && !isOpen(item.id) : "auxiliary" in item ? !item.open && item.auxiliary.some(row => row.id === reading) :
				item.id === (owners.get(reading) ?? reading));
	}, [items, owners, reading, chat, at.expanded, opened]);

	/**
	 * 为目标行保留已滚出视口或被筛选隐藏的主线发言
	 * @param index 可见序列中的行号，从 0 开始
	 * @returns 目标上方的摘要高度，单位为像素
	 */
	function inset(index: number) {
		const item = items[index];
		if (!item || "count" in item) return 0;
		const id = "activities" in item ? index === current ? selected : item.activities[0]!.id : item.id;
		return ROW_HEIGHT * readingRows(chat.context.get(id), id);
	}

	// 仅当筛选后的第一项已有前文时才给列表增加顶部留白，滚动过程中摘要不改变正文坐标
	const list = useVirtualizer({
		count: items.length, getScrollElement: () => scroller.current, overscan: 10,
		paddingStart: inset(0), scrollPaddingStart: destination >= 0 ? inset(destination) : at.reveal ? inset(current) : ROW_HEIGHT * 2,
		estimateSize: i => {
			const item = items[i]!;
			if ("count" in item) return 24;
			if ("activities" in item) return 33;
			if ("auxiliary" in item) return 26;
			const body = hasEventBody(item) ? 24 : 0;
			return (chat.owner.has(item.id) ? 28 + body + (results.has(item.id) ? 24 : 0) : 82) + (search?.matches.get(item.id)?.text ? 18 : 0);
		},
		getItemKey: useMemo(() => (i: number) => {
			const item = items[i]!;
			return ("activities" in item ? "group:" : "count" in item ? "gap:" : "auxiliary" in item ? "aux:" :
				search?.matches.get(item.id)?.text ? "match:" : "activity:") + item.id;
		}, [items, search?.matches])
	});

	const [pinned, setPinned] = useState<IReadingContext>({});

	/** 用顶部实际挂载的正文校正摘要，长消息在同一虚拟行内滚动时也检查标题边界 */
	function updateReading() {
		const node = scroller.current;
		if (!node) return;
		const top = node.getBoundingClientRect().top;
		const lines = [];
		for (const row of node.querySelectorAll<HTMLElement>("[data-reading]")) {
			const box = row.getBoundingClientRect();
			if (box.bottom <= top) continue;
			if (box.top >= top + 2 * ROW_HEIGHT && lines.length) break;
			const title = row.querySelector(".message-title");
			lines.push({ id: row.dataset.reading!, top: box.top - top, titleBottom: title ? title.getBoundingClientRect().bottom - top : undefined });
		}

		// 滚过同一执行段时复用已显示的摘要，避免每个像素都重绘虚拟列表
		const next = pinnedMessages(chat, lines, ROW_HEIGHT);
		if (next.question !== pinned.question || next.supplement !== pinned.supplement || next.assistant !== pinned.assistant) setPinned(next);
	}

	// 后退使用各自的滚动位置，筛选尚未稳定时不抢先定位到旧选择
	const last = useRef<typeof at | undefined>(undefined);
	const pendingScroll = useRef<number | undefined>(undefined);
	const pendingPart = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (searching) return;
		const pos = restored("scroll");
		pendingScroll.current = undefined;
		if (last.current?.selected !== selected || last.current.jump !== at.jump) pendingPart.current = undefined;
		if (pos !== undefined) {
			// 长消息可能只剩预览，先挂载原消息，待正文重新测高后再恢复历史中的像素位置
			if (current >= 0 && !chat.owner.has(selected) && data.byId.get(selected)?.text?.length === 240 &&
				pos > (list.measurementsCache[current]?.start ?? 0)) {
				pendingScroll.current = pos;
				list.scrollToIndex(current, { align: "start" });
			} else list.scrollToOffset(pos);
		} else if (destination >= 0) {
			// 恢复同一活动在视口中的偏移，前面的摘录和省略行已随清空一起消失
			if (at.readingOffset !== undefined) {
				const top = list.measurementsCache[destination]?.start ?? 0;
				list.scrollToOffset(Math.max(0, top - at.readingOffset));
			} else list.scrollToIndex(destination, { align: "start" });
		} else if (search && at.query !== last.current?.query) {
			// 输入只定位到第一处可见命中，保持现有详情选择，回车后再切换
			const first = current >= 0 && hits.has(selected) ? current :
				items.findIndex(item => "kind" in item && (hits.has(item.id) || members.get(item.id)?.some(child => hits.has(child.id))));
			if (first >= 0) list.scrollToIndex(first, { align: "auto" });
		} else if (last.current?.selected !== selected || last.current.jump !== at.jump) {
			// 长消息可能已占满视口，主动跳转时仍需回到消息标题
			if (current >= 0) {
				if (owners.has(selected) || results.has(selected) || at.fact) pendingPart.current = selected;
				list.scrollToIndex(current, { align: at.reveal && !chat.owner.has(selected) ? "start" : "auto" });
			} else list.scrollToOffset(0);
		}
		last.current = at;
	}, [selected, current, at.jump, at.query, at.readingOffset, list, destination, reading, searching, search, hits, items]);

	useLayoutEffect(() => {
		// 展开的长命令可能超过整个视口，定位回执时等虚拟行挂载后只滚动到实际选中的一端
		const node = scroller.current;
		if (node && pendingPart.current === selected) {
			const part = node.querySelector<HTMLElement>(".operation-result[aria-current=true],.operation-main[aria-current=true] .operation-title,.event-evidence button[aria-current=true]");
			if (part) {
				pendingPart.current = undefined;
				const bounds = node.getBoundingClientRect();
				const rect = part.getBoundingClientRect();
				const top = bounds.top + inset(current);
				if (rect.bottom > bounds.bottom) node.scrollTop += rect.bottom - bounds.bottom;
				else if (rect.top < top) node.scrollTop -= top - rect.top;
			}
		}

		// 虚拟列表收到正文实测高度后再定位，避免滚动距离被预览阶段的最大值截断
		if (pendingScroll.current !== undefined) {
			const message = scroller.current?.querySelector<HTMLElement>('.message[aria-current="true"]:not([aria-busy])');
			if (message && list.measurementsCache[current]?.size === message.offsetHeight) {
				list.scrollToOffset(pendingScroll.current);
				pendingScroll.current = undefined;
			}
		}

		// 初次挂载、筛选、消息补读及窗口缩放都可能在没有滚动事件时改变标题位置
		updateReading();
	});

	/**
	 * 切换对话执行段，保留事件树的独立折叠状态
	 * @param id 该段第一项的真实标识
	 */
	function toggle(id: string) {
		const expanded = new Map(at.expanded).set(id, !isOpen(id));
		move({ expanded, reveal: false });
	}

	/**
	 * 在消息、摘要和执行行之间逐行移动，分组只接收焦点，不创建虚假活动
	 * @param event 列表收到的键盘操作
	 */
	function navigate(event: KeyboardEvent<HTMLDivElement>) {
		if (!items.length || event.altKey || event.ctrlKey || event.metaKey) return;
		const target = event.target as HTMLElement;
		const index = Number(target.closest<HTMLElement>("[data-index]")?.dataset.index ?? current);
		const item = items[index];
		if (event.key === "Enter") {
			if (target === scroller.current && current >= 0) inspect();
			return;
		}
		if (item && "activities" in item && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
			event.preventDefault();
			if (isOpen(item.id) !== (event.key === "ArrowRight")) toggle(item.id);
			return;
		}
		if (item && "kind" in item && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
			const operation = { row: item, members: members.get(item.id), result: results.get(item.id) };
			if (!expandableOperation(operation)) return;
			event.preventDefault();
			scroller.current?.focus({ preventScroll: true });
			const { id, fact, record } = operationStep(operation, selected, at.fact, event.key === "ArrowRight");
			select(id, false, { fact, record });
			return;
		}
		if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index + (event.key === "ArrowUp" ? -1 : 1);
		const n = Math.max(0, Math.min(next, items.length - 1));
		const line = items[n]!;
		if ("activities" in line || "count" in line || "auxiliary" in line) {
			list.scrollToIndex(n, { align: "auto" });
			requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>('[data-index="' + n + '"] :is(.process-toggle,.search-gap,.auxiliary-toggle)')?.focus({ preventScroll: true }));
		} else {
			scroller.current?.focus({ preventScroll: true });
			select(line.id);
		}
	}

	return <div id="events" ref={scroller} role="list" aria-label={w("conversationMessages")} tabIndex={0}
		className="scroll event-list conversation" onKeyDown={navigate} onScroll={updateReading}>
		{!items.length && <p className="empty">{w("noMatchingActivities")}</p>}
		<div className="chat-reading">
			<ReadingBar context={pinned} onMessage={id => {
				scroller.current?.focus({ preventScroll: true });
				select(id, true);
			}}/>
		</div>
		<div style={{ height: list.getTotalSize(), position: "relative" }}>
			{list.getVirtualItems().map(v => {
				const item = items[v.index]!;
				if ("count" in item) return <div key={v.key} ref={list.measureElement} data-index={v.index}
					style={{ transform: "translateY(" + v.start + "px)" }} className="virtual" role="listitem">
					<GapButton count={item.count} open={item.open} onToggle={() => search?.toggleGap(item.id)}/>
				</div>;
				if ("auxiliary" in item) {
					const auto = item.auxiliary.some(row => reveal === row.id || queryHits?.has(row.id));
					return <div key={v.key} ref={list.measureElement} data-index={v.index} data-reading={item.id}
						style={{ transform: "translateY(" + v.start + "px)" }} className="virtual" role="listitem">
						<button className="auxiliary-toggle" aria-expanded={item.open} aria-current={v.index === current}
							aria-disabled={auto} onClick={() => { if (!auto) setAuxiliary(toggled(auxiliary, item.id)); }}>
							{item.open ? <CaretDown/> : <CaretRight/>}
							{tr("web.auxiliaryCount", "辅助记录 {count} 条", "{count} auxiliary records", { count: item.auxiliary.length })}
							{item.remaining !== undefined && <small className="truncate">{tr("web.tokensRemaining", "剩余 {count} Token",
								"{count} tokens remaining", { count: tokenCount.format(item.remaining) })}</small>}
						</button>
					</div>;
				}
				const active = item.id === selected;
				const match = search?.matches.get(item.id);
				const result = results.get(item.id);

				// 执行段本身没有实体，用当前收起的选中项或首条真实活动关联事件页
				const anchor = "activities" in item ?
					v.index === current ? selected : item.activities[0]?.id : owners.get(selected) === item.id ? selected : item.id;

				// 按可见序列的实际行号交替底色，避免虚拟滚动回收前面的行时整屏变色
				const stripe = v.index % 2 === 1;
				return <div key={v.key} ref={list.measureElement} data-index={v.index} data-reading={anchor} data-revealed={show === anchor || undefined}
					style={{ transform: "translateY(" + v.start + "px)" }} className="virtual" role="listitem">
					{"activities" in item ?
						<Process block={item} hits={hits} chat={chat} matches={search?.matches} open={isOpen(item.id)} toggle={() => toggle(item.id)}
							selected={item.id === currentGroup ? selected : undefined}/> :
						!chat.owner.has(item.id) ? <Message row={item} current={active} snapshot={data.snap.id} match={match} nearby={!!search && !match}/> :
						<Operation row={item} result={result} members={members.get(item.id)} selected={selected} chat={chat} stripe={stripe} search={search}
							details={details.has(item.id)} onDetails={() => setDetails(toggled(details, item.id))}
							outside={!hits.has(item.id) && (!search || !!allowed && !allowed.has(item.id))}
							{...expansion(item)}/>}
				</div>;
			})}
		</div>
	</div>;
}

/**
 * 提供独立于事件筛选的消息目录，按原始顺序定位无时间戳的发言
 * @param props 会话主线中的全部消息
 */
export function MessageDirectory({ messages }: {
	/** 已排除上下文和子代理派发的消息 */
	messages: IRow[];
}) {
	const [open, setOpen] = useState(false);
	const [progress, setProgress] = useState(false);
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(80);
	const selected = useApp(s => s.at.selected);
	const snapshot = useApp(s => s.data?.page ? s.data.snap.id : undefined);
	const [directory, setDirectory] = useState<IRow[]>();
	useEffect(() => {
		if (!open || !snapshot) return;
		const controller = new AbortController();
		const { signal } = controller;
		void directoryMessages(snapshot, signal).then(rows => {
			if (!signal.aborted) setDirectory(rows);
		}).catch(() => {
			if (!signal.aborted) update({ notice: () => w("filterQueryFailed") });
		});
		return () => controller.abort();
	}, [open, snapshot]);
	const matched = useMemo(() => {
		if (!open) return [];
		const term = query.trim().toLowerCase();

		// 当前页预览和跨页结果都可能缺少派发行，统一按快照中的消息归属排除子代理
		return (directory ?? messages).filter(row => !row.delegatedMessage && (progress || row.attributes?.phase !== "commentary") &&
			(!term || activityLabel(row).toLowerCase().includes(term)));
	}, [open, messages, directory, query, progress]);
	return <>
		<button className="directory-open" aria-label={w("messageList")} title={w("messageList")} aria-haspopup="dialog"
			onClick={() => setOpen(true)}><FlatList/><span>{w("messageList")}</span><CaretDown/></button>
		{open && <Dialog title={w("messageList")} onClose={() => setOpen(false)}>
			<div className="directory-filter row">
				<div className="input"><Search/><input type="search" placeholder={w("searchMessagePreviews")} aria-label={w("searchMessagePreviews")}
					value={query} onChange={e => {setQuery(e.target.value); setLimit(80);}}/></div>
				<label className="row"><input type="checkbox" checked={progress} onChange={e => setProgress(e.target.checked)}/>{w("includeProgress")}</label>
			</div>
			<div className="scroll directory">
				{!matched.length && <p className="empty">{w("noMatchingMessages")}</p>}
				{matched.slice(0, limit).map(row => <button key={row.id} data-message={row.id} className="stretch" aria-current={row.id === selected}
					data-role={messageRole(row)} title={activityLabel(row)} onClick={() => {
						setOpen(false);
						select(row.id, true, { view: "conversation", panel: "details" });
					}}>
					<b>{messageLabel(row)}</b><span className="truncate">{oneLine(row.text ?? row.title)}</span>
					<i/><small className="mono">{time(row)}</small>
				</button>)}
				{matched.length > limit && <button className="stretch" onClick={() => setLimit(limit + 80)}>{w("showMoreMessages")}</button>}
			</div>
		</Dialog>}
	</>;
}
