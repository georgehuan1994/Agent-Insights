import { tr, useLanguageVersion } from "./i18n.ts";
import { quantity, w } from "./messages.ts";
import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { GapButton, MatchExcerpt, type ISearchContext } from "./search.tsx";
import { searchLines, type TChatLine } from "./search-results.ts";
import { activityLabel, activityParts, failureKey, failuresIn, messageLabel, messageRole, oneLine, processSummary, visibleLines, type IConversation, type IProcessGroup } from "./conversation.ts";
import { Dialog, duration, elapsed, group, Markdown, Status, time } from "./display.tsx";
import { Alert, CaretDown, CaretRight, FlatList, groups, Robot, Search, User } from "./icons.ts";
import { useDetail } from "./inspector.tsx";
import { inspect, move, restored, select, useApp, type ILoaded } from "./model.ts";
import "./chat.css";

/**
 * 分栏显示协议原名、语义名称和安全预览，发言阶段只拆分工作台生成的角色标签
 * @param props 当前活动和子代理归属
 */
export function ActivityCaption({ row, chat }: {
	/** 已脱敏的列表活动 */
	row: IRow;

	/** 当前快照中的主线与子代理归属 */
	chat: IConversation;
}) {
	const { source, title, role, child, preview, protection } = activityParts(row, chat);
	const [name, phase] = role ? title.split(" · ") : [title];
	return <span className="activity-caption" data-role={role} data-kind={row.kind} data-source={source || undefined}
		data-command={row.kind === "command" && name === w("runCommand") && !!preview || undefined}>
		{source && <span className="activity-source truncate">{source}</span>}
		{child && <span className="activity-child">{w("subagent")}</span>}
		<span className="activity-title truncate">{name}</span>
		{phase && <span className="activity-phase">{phase}</span>}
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
	const [, full, error] = useDetail(snapshot, current && long ? row.id : "");
	const body = full?.entity.text ?? row.text;
	const user = messageRole(row) === "user";
	const phase = row.attributes?.phase;
	const { imageCount, documentCount } = row.attributes ?? {};
	const attachments = [
		typeof imageCount === "number" && imageCount > 0 && quantity("images", imageCount),
		typeof documentCount === "number" && documentCount > 0 && quantity("documents", documentCount)
	].filter(Boolean).join("、");
	const tone = user ? "user" : phase === "final_answer" ? "final" : phase === "commentary" ? "commentary" : "assistant";
	return <article className={"message " + tone} aria-current={current} data-entity={row.id} data-search={match ? "hit" : nearby ? "near" : undefined} onClick={e => {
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
		<MatchExcerpt match={match}/>
		{long && !full && !current && <button className="more-message">{w("showFullMessage")}<CaretRight/></button>}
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

	/** 搜索期间同一组合命中的两端共用导航目标 */
	matches?: ISearchContext["matches"];
}) {
	// 筛选外的定位目标可以出现在组内，但不计入活动数和异常数
	const language = useLanguageVersion();
	const { count, summary, errors } = useMemo(() => {
		const rows = block.activities.filter(row => hits.has(row.id));
		return {
			count: matches ? new Set(rows.map(row => matches.get(row.id)?.target ?? row.id)).size : rows.length,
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
				count ? quantity("activities", count) : w("outsideFilter")}</small>
		</button>
		{next && <button className="process-error" title={activityLabel(next, chat)} onClick={() => {
			select(next.id, true, { panel: "详情" });
			inspect();
		}}>
			<Alert weight="fill"/><ActivityCaption row={next} chat={chat}/>
			<span>{next.outcome === "denied" ? w("denied2") : w("failed")}</span>
			{errors.matched.length > 1 && <span>{errors.label}{errors.count > 1 && w("goToNext")}</span>}
		</button>}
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
	const { items, opened } = useMemo(() => search ? searchLines(chat, allowed, hits, at.expanded, search.gaps, show) :
		{ items: visibleLines(chat, at.expanded, filter, show) as TChatLine[], opened: undefined }, [search, chat, allowed, hits, at.expanded, filter, show]);
	const selected = at.selected;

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
		item.id === currentGroup && !isOpen(item.id) : item.id === selected), [items, selected, currentGroup, at.expanded, opened]);
	const list = useVirtualizer({
		count: items.length, getScrollElement: () => scroller.current, overscan: 10,
		estimateSize: i => {
			const item = items[i]!;
			if ("count" in item) return 24;
			if ("activities" in item) return 33;
			return (chat.owner.has(item.id) ? 28 : 82) + (search?.matches.get(item.id)?.text ? 18 : 0);
		},
		getItemKey: useMemo(() => (i: number) => {
			const item = items[i]!;
			return ("activities" in item ? "group:" : "count" in item ? "gap:" :
				search?.matches.get(item.id)?.text ? "match:" : "activity:") + item.id;
		}, [items, search?.matches])
	});

	// 普通切页优先找真实活动，目标所在段仍收起时只滚到摘要
	const reading = at.reading;
	const destination = useMemo(() => {
		if (!reading) return -1;
		const group = chat.owner.get(reading);
		return items.findIndex(item => "activities" in item ?
			item.id === group && !isOpen(item.id) : item.id === reading);
	}, [items, reading, chat, at.expanded, opened]);

	// 后退使用各自的滚动位置，筛选尚未稳定时不抢先定位到旧选择
	const last = useRef<typeof at | undefined>(undefined);
	useLayoutEffect(() => {
		if (searching) return;
		const pos = restored("scroll");
		if (pos !== undefined) list.scrollToOffset(pos);
		else if (destination >= 0) {
			// 恢复同一活动在视口中的偏移，前面的摘录和省略行已随清空一起消失
			if (at.readingOffset !== undefined) {
				const top = list.measurementsCache[destination]?.start ?? 0;
				list.scrollToOffset(Math.max(0, top - at.readingOffset));
			} else list.scrollToIndex(destination, { align: "start" });
		} else if (search && at.query !== last.current?.query) {
			// 输入只定位到第一处可见命中，保持现有详情选择，回车后再切换
			const first = current >= 0 && hits.has(selected) ? current :
				items.findIndex(item => !("activities" in item) && !("count" in item) && hits.has(item.id));
			if (first >= 0) list.scrollToIndex(first, { align: "auto" });
		} else if (last.current?.selected !== selected || last.current.jump !== at.jump) {
			if (current >= 0) list.scrollToIndex(current, { align: "auto" });
			else list.scrollToOffset(0);
		}
		last.current = at;
	}, [selected, current, at.jump, at.query, at.readingOffset, list, destination, reading, searching, search, hits, items]);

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
		if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index + (event.key === "ArrowUp" ? -1 : 1);
		const n = Math.max(0, Math.min(next, items.length - 1));
		const line = items[n]!;
		if ("activities" in line || "count" in line) {
			list.scrollToIndex(n, { align: "auto" });
			requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>('[data-index="' + n + '"] :is(.process-toggle,.search-gap)')?.focus({ preventScroll: true }));
		} else {
			scroller.current?.focus({ preventScroll: true });
			select(line.id);
		}
	}

	return <div id="events" ref={scroller} role="list" aria-label={w("conversationMessages")} tabIndex={0}
		className="scroll event-list conversation" onKeyDown={navigate}>
		{!items.length && <p className="empty">{w("noMatchingActivities")}</p>}
		<div style={{ height: list.getTotalSize(), position: "relative" }}>
			{list.getVirtualItems().map(v => {
				const item = items[v.index]!;
				if ("count" in item) return <div key={v.key} ref={list.measureElement} data-index={v.index}
					style={{ transform: "translateY(" + v.start + "px)" }} className="virtual" role="listitem">
					<GapButton count={item.count} open={item.open} onToggle={() => search?.toggleGap(item.id)}/>
				</div>;
				const active = item.id === selected;
				const match = search?.matches.get(item.id);
				const label = "activities" in item ? "" : activityLabel(item, chat);

				// 执行段本身没有实体，用当前收起的选中项或首条真实活动关联事件页
				const anchor = "activities" in item ?
					v.index === current ? selected : item.activities[0]?.id : item.id;

				// 按可见序列的实际行号交替底色，避免虚拟滚动回收前面的行时整屏变色
				const stripe = v.index % 2 === 1;
				return <div key={v.key} ref={list.measureElement} data-index={v.index} data-reading={anchor} data-revealed={show === anchor || undefined}
					style={{ transform: "translateY(" + v.start + "px)" }} className="virtual" role="listitem">
					{"activities" in item ?
						<Process block={item} hits={hits} chat={chat} matches={search?.matches} open={isOpen(item.id)} toggle={() => toggle(item.id)}
							selected={item.id === currentGroup ? selected : undefined}/> :
						!chat.owner.has(item.id) ? <Message row={item} current={active} snapshot={data.snap.id} match={match} nearby={!!search && !match}/> :
						<button className="process-activity" data-entity={item.id} aria-current={active} title={label}
							data-search={match ? "hit" : search ? "near" : undefined}
							data-stripe={stripe} data-child={chat.delegated.has(item.id)}
							onClick={() => {select(item.id, false, { panel: "详情" }); inspect();}}>
							{groups[group(item)]![1]}<ActivityCaption row={item} chat={chat}/>
							{!hits.has(item.id) && (!search || allowed && !allowed.has(item.id)) && <small className="outside">{w("outsideFilter")}</small>}
							{elapsed(item) !== undefined && <small className="mono">{duration(elapsed(item))}</small>}
							{item.outcome && <Status value={item.outcome}/>}
							<small className="mono">{time(item)}</small>
							<MatchExcerpt match={match}/>
						</button>}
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
	const matched = useMemo(() => {
		if (!open) return [];
		const term = query.trim().toLowerCase();
		return messages.filter(row => (progress || row.attributes?.phase !== "commentary") &&
			(!term || activityLabel(row).toLowerCase().includes(term)));
	}, [open, messages, query, progress]);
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
						select(row.id, true, { view: "对话", panel: "详情" });
					}}>
					<b>{messageLabel(row)}</b><span className="truncate">{oneLine(row.text ?? row.title)}</span>
					<i/><small className="mono">{time(row)}</small>
				</button>)}
				{matched.length > limit && <button className="stretch" onClick={() => setLimit(limit + 80)}>{w("showMoreMessages")}</button>}
			</div>
		</Dialog>}
	</>;
}
