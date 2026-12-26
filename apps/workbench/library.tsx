import { Management } from "./management.tsx";
import { pagesMode } from "./host.ts";
import { getLocale, message, tr, useLanguageVersion } from "./i18n.ts";
import { localizedContributions, quantity, sessionNotice, sessionTitle, sourceError, w } from "./messages.ts";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Command } from "cmdk";
import { Tooltip } from "radix-ui";
import { ArrowRight, CaretDown, CaretRight, Clock, Filter, Folder, GitBranch, Refresh, Search, Pin, Diagnostics, X } from "./icons.ts";
import { AgentLogo } from "./agent-logos.tsx";
import { ActivityCaption } from "./chat.tsx";
import { activityLabel } from "./conversation.ts";
import type { ISessionRow } from "../../packages/engine/protocol.ts";
import { Dialog, duration, IconButton, modifier, Popup, portal, pref, save, Summary } from "./display.tsx";
import { discover, load, open, openSettings, preferred, select, switchView, update, useApp, views } from "./model.ts";
import "./explorer.css";

/** 按展示顺序关联内置来源的插件 ID 和快捷筛选名称 */
const quickAgents = [["codex", "Codex"], ["claude", "Claude"], ["copilot", "Copilot"]] as const;

/** 每个项目初次显示和单次追加的会话数 */
const pageSize = 5;

/** 归一化旧版置顶清单中偶尔使用的十六进制摘要，保留暂未发现的会话 */
function readPins() {
	const raw = pref<unknown>("pins", []);
	const entries = new Set<string>();
	let migrated = false;
	if (Array.isArray(raw)) for (const key of raw) {
		if (typeof key !== "string") continue;
		if (!/^[0-9a-f]{64}$/.test(key)) {
			entries.add(key);
			continue;
		}

		// 旧键和当前键对应同一份 32 字节摘要，不需要访问会话内容
		const bytes = key.match(/../g)!.map(hex => Number.parseInt(hex, 16));
		entries.add(btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""));
		migrated = true;
	}
	return { entries, migrated };
}

/**
 * 按日期显示会话最近活跃时间
 * @param date 更新时间，毫秒
 */
function stamp(date?: number) {
	if (!date) return "";
	const d = new Date(date), today = new Date();
	if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
	return d.toLocaleDateString(getLocale(), { month: "numeric", day: "numeric", year: today.getFullYear() === d.getFullYear() ? undefined : "numeric" });
}

/**
 * 显示目录已提供的会话信息，悬停时无需打开或解析会话
 * @param props 会话及其本地化标题和提示
 */
function SessionPreview({ row, title, notice }: {
	/** 当前悬停或键盘聚焦的会话 */
	row: ISessionRow;

	/** 列表中可能被截断的会话标题 */
	title: string;

	/** 插件提供的入口提示 */
	notice?: string;
}) {
	return <>
		<b>{title}</b>
		{row.updatedAt !== undefined && <span className="row"><Clock/>{new Date(row.updatedAt).toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" })}</span>}
		{notice && <span className="warn">{notice}</span>}
		<span className="row session-project"><Folder/><span>{row.workspace || (row.diagnostic ? w("diagnosticRecords") : w("noProject"))}</span></span>
		<span className="row"><AgentLogo plugin={row.plugin}/><span>{[row.agent, row.client].filter(Boolean).join(" · ")}</span></span>
		{row.entries.length > 1 && <span className="row"><GitBranch/>{w("entryPoint")} · {row.entries.length}</span>}
		{(row.archived || row.parent || !row.entries.length) && <span className="row">
			{row.archived && <span className="badge">{w("archived")}</span>}
			{row.parent && <span className="badge">{w("subagent")}</span>}
			{!row.entries.length && <span className="warn">{w("unavailable")}</span>}
		</span>}
	</>;
}

/** 以项目或置顶会话为单位的目录分组 */
interface IGroup {
	/** 稳定分组键，区分置顶组与同名项目 */
	key: string;

	/** 项目路径或系统分组名 */
	title: string;

	/** 按最近使用时间排列的会话 */
	items: ISessionRow[];
}

/** 追加同一项目下一批会话的虚拟列表行 */
interface IMore {
	/** 尚有会话未展示的项目 */
	more: IGroup;
}

/** 在工作台内保留本页目录状态，切换面板与跨越抽屉断点时共用 */
export function useDirectory() {
	return useRef({
		/** 目录搜索条件，与分析区的活动筛选相互独立 */
		filters: { text: "", plugin: "", client: "", workspace: "", kind: "", period: 0, host: "" },

		/** 已折叠的分组键，如 `pinned` */
		collapsed: new Set<string>(),

		/** 当前筛选下各项目已展开的会话数上限，缺省时只显示首批 */
		limits: new Map<string, number>(),

		/** 虚拟列表距离顶部的滚动偏移，单位为像素 */
		offset: 0,

		/** 上次在目录自动定位的执行入口，空字符串表示尚未定位 */
		revealed: "",

		/** 是否已选择初始目录，防止重新挂载时覆盖手动选择 */
		initialized: false
	});
}

/**
 * 按客户端、项目和来源筛选原生会话或宿主诊断入口
 * @param props 目录的恢复状态与关闭操作
 */
export function Library({ directory, onClose }: {
	/** 上次离开目录时的筛选、分组及滚动位置 */
	directory: ReturnType<typeof useDirectory>;

	/** 关闭会话浏览器 */
	onClose: () => void;
}) {
	const catalog = useApp(s => s.catalog);
	const entry = useApp(s => s.at.entry);
	const drawer = useApp(s => s.drawer === "nav");

	// 从关联或链接打开 UED 记录后仍展示普通会话，只恢复有独立入口的诊断分类
	const diagnostic = catalog.plugins.filter(p => p.diagnostic && p.id !== "ued");
	const [filters, updateFilters] = useState(() => {
		const saved = directory.current;
		if (saved.initialized) return saved.filters;
		const initial = catalog.sessions.find(s => s.diagnostic && diagnostic.some(p => p.id === s.plugin) && s.entries.some(e => e.id === entry));
		return initial ? { ...saved.filters, kind: initial.diagnostic ?? "", host: initial.plugin } : saved.filters;
	});
	const { text, plugin, client, workspace, kind, period, host } = filters;

	// 快捷按钮与更多筛选共用插件 ID，其他插件仍可通过下拉菜单选择
	const agents = catalog.plugins.filter(p => !p.diagnostic);
	const [extra, setExtra] = useState(false);

	// 置顶状态按会话的首选入口 ID 保存
	const [initialPins] = useState(readPins);
	const [pins, setPins] = useState(initialPins.entries);
	useLayoutEffect(() => {
		if (initialPins.migrated) save("pins", [...initialPins.entries]);
	}, [initialPins]);
	const [collapsed, setCollapsed] = useState(() => directory.current.collapsed);
	const [limits, setLimits] = useState(() => directory.current.limits);
	const scroller = useRef<HTMLDivElement>(null);
	const filterCount = [kind, client, workspace, period, plugin].filter(Boolean).length;
	const quickSelected = quickAgents.some(([id]) => id === plugin);

	/**
	 * 切换查询范围后各项目重新从首批会话开始显示
	 * @param next 新的目录筛选条件
	 */
	function setFilters(next: typeof filters) {
		updateFilters(next);
		setLimits(new Map());
	}

	/**
	 * 切换会话的置顶状态，不影响当前打开的执行入口
	 * @param target 目录首选的执行入口 ID
	 */
	function togglePin(target: string) {
		const next = new Set(pins);
		if (next.has(target)) next.delete(target);
		else next.add(target);
		setPins(next);
		save("pins", [...next]);
	}

	/**
	 * 切换诊断入口时清空搜索文本，仅重置筛选时保留原搜索
	 * @param next 目标诊断插件标识，空字符串表示返回普通会话
	 */
	function resetFilters(next?: string) {
		setFilters({ host: next ?? host, kind: next ? "window" : "", text: next === undefined ? text : "", workspace: "", client: "", period: 0, plugin: "" });
	}

	// 先筛选和排序，再折叠分组，目录总数不受折叠状态影响
	const language = useLanguageVersion();
	const { groups, count } = useMemo(() => {
		const groups = new Map<string, IGroup>();
		const search = text.trim().toLowerCase();
		const cutoff = Date.now() - period * 86400000;
		const active = catalog.sessions.filter(s => {
			if (host ? s.plugin !== host || s.diagnostic !== kind : s.diagnostic || plugin && plugin !== s.plugin) return false;
			if (client && client !== s.client || workspace && workspace !== s.workspace || period && (s.updatedAt ?? 0) < cutoff) return false;
			if (!host && !search && !kind && (s.parent || s.archived)) return false;
			if (kind === "children" && !s.parent || kind === "archived" && !s.archived || kind === "unavailable" && s.entries.length || kind === "pinned" && !pins.has(preferred(s)?.id ?? "")) return false;
			return !search || [s.title, sessionTitle(s, catalog.plugins), s.workspace, s.agent, s.client, s.id].join(" ").toLowerCase().includes(search);
		}).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

		// 置顶会话只出现在首组，普通项目即便取名为「置顶」也保留独立分组
		for (const row of active) {
			const pinned = pins.has(preferred(row)?.id ?? "");
			const key = pinned ? "pinned" : "workspace:" + (row.workspace ?? "");
			const title = pinned ? w("pinned") : row.workspace || (host ? w("diagnosticRecords") : w("noProject"));
			if (!groups.has(key)) groups.set(key, { key, title, items: [] });
			groups.get(key)!.items.push(row);
		}
		return { groups: [...groups.values()].sort((a, b) => +(b.key === "pinned") - +(a.key === "pinned")), count: active.length };
	}, [catalog, host, kind, text, plugin, client, workspace, period, pins, language]);

	// 置顶组和宿主诊断保留全部记录，项目的显示上限只影响行列表，不改变分组计数
	const items = useMemo(() => {
		const visible: (IGroup | ISessionRow | IMore)[] = [];
		for (const group of groups) {
			visible.push(group);
			if (collapsed.has(group.key)) continue;
			const limit = host || group.key === "pinned" ? group.items.length : limits.get(group.key) ?? pageSize;
			for (let i = 0; i < Math.min(limit, group.items.length); i++) visible.push(group.items[i]!);
			if (limit < group.items.length) visible.push({ more: group });
		}
		return visible;
	}, [groups, collapsed, host, limits]);
	const getKey = useMemo(() => (index: number) => {
		const row = items[index]!;
		if ("more" in row) return "more:" + row.more.key;
		return "items" in row ? "group:" + row.key : JSON.stringify([row.plugin, row.id]);
	}, [items]);
	const virtual = useVirtualizer({
		count: items.length, getScrollElement: () => scroller.current, getItemKey: getKey,
		estimateSize: index => "entries" in items[index]! ? 50 : 30, overscan: 8,
		initialOffset: () => directory.current.offset
	});
	const [visible, setVisible] = useState(false);

	// 刚挂载的分栏宽度可能为零，浏览器会忽略初始滚动，宽度变化本身也不一定触发虚拟列表重绘
	useLayoutEffect(() => {
		const node = scroller.current!;
		const observer = new ResizeObserver(() => {
			if (!node.clientWidth) return;
			observer.disconnect();
			node.scrollTop = directory.current.offset;
			setVisible(true);
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, [directory]);

	// 新筛选从第一项开始，重新挂载时沿用上次的滚动位置
	useLayoutEffect(() => {
		const saved = directory.current;
		if (saved.filters !== filters) {
			saved.offset = 0;
			virtual.scrollToOffset(0);
		}
		saved.filters = filters;
		saved.collapsed = collapsed;
		saved.limits = limits;
		saved.initialized = true;
	}, [directory, filters, collapsed, limits, virtual]);

	// 刷新时链接中的入口可能早于目录到达，等目录包含该会话后再定位，后续加载其他来源时不打断手动滚动
	useLayoutEffect(() => {
		if (!visible || !entry || entry === directory.current.revealed) return;
		const index = items.findIndex(row => "entries" in row && row.entries.some(e => e.id === entry));
		if (index < 0) {
			// 链接或命令面板可能指向尚未展开的批次，保留用户主动折叠的项目
			for (const row of items) {
				if (!("more" in row)) continue;
				const at = row.more.items.findIndex(s => s.entries.some(e => e.id === entry));
				if (at < 0) continue;
				setLimits(new Map(limits).set(row.more.key, Math.ceil((at + 1) / pageSize) * pageSize));
				break;
			}
			return;
		}
		directory.current.revealed = entry;
		virtual.scrollToIndex(index, { align: "auto" });
	}, [entry, items, limits, virtual, directory, visible]);

	/**
	 * 提取常规会话中存在的候选值
	 * @param field 需要列举的目录字段
	 */
	function distinct(field: "workspace" | "client") {
		return [...new Set(catalog.sessions.filter(s => !s.diagnostic).map(s => s[field]).filter(Boolean))].sort();
	}

	/**
	 * 切换目录分组的展开状态
	 * @param key 当前目录内的分组键
	 */
	function toggleGroup(key: string) {
		const next = new Set(collapsed);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		setCollapsed(next);
	}

	/**
	 * 在虚拟目录完成滚动后聚焦相应行，方向键仅移动焦点，回车再打开会话
	 * @param index 展开列表中从 0 开始的行号
	 */
	function focusRow(index: number) {
		if (index < 0 || index >= items.length) return;
		virtual.scrollToIndex(index, { align: "auto" });
		requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>('[data-index="' + index + '"] .session-action')?.focus({ preventScroll: true }));
	}

	/**
	 * 用上下键移动目录焦点，用左右键控制项目分组
	 * @param e 目录列表接收的键盘事件
	 */
	function navigate(e: KeyboardEvent<HTMLDivElement>) {
		const node = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
		if (!node || e.altKey || e.ctrlKey || e.metaKey) return;
		const index = Number(node.dataset.index);
		const row = items[index]!;
		if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			if ("items" in row) {
				if (collapsed.has(row.key) === (e.key === "ArrowRight")) toggleGroup(row.key);
				else if (e.key === "ArrowRight") focusRow(index + 1);
			} else if (e.key === "ArrowLeft") focusRow(items.findLastIndex((item, i) => i < index && "items" in item));
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown") focusRow(index + (e.key === "ArrowDown" ? 1 : -1));
		else if (e.key === "Home" || e.key === "End") focusRow(e.key === "Home" ? 0 : items.length - 1);
		else return;
		e.preventDefault();
	}

	return <nav className="library" aria-label={host ? w("hostDiagnostics") : w("sessions")}>
		<div className="bar library-head">
			<b>{host ? w("hostDiagnostics") : w("sessions")}</b><small>{count.toLocaleString(getLocale())}</small><i/>
			{!pagesMode && <IconButton label={w("rescanDirectory")} icon={Refresh} onClick={() => void discover(true)}/>}
			<IconButton label={w("closeSessionBrowser")} icon={X} onClick={onClose}/>
		</div>
		<div className="filter-box">
			<div className="row">
				<div className="input"><Search/>
					<input type="search" id="findSession" placeholder={w("searchSessionsAndProjects")} aria-label={w("searchSessions")} value={text}
						onChange={e => {setFilters({ ...filters, text: e.target.value }); setCollapsed(new Set());}}
						onKeyDown={e => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Escape" && text) {
								e.preventDefault();
								e.stopPropagation();
								setFilters({ ...filters, text: "" });
							}
							if (e.key === "ArrowDown" || e.key === "Enter") {
								e.preventDefault();
								const first = items.findIndex(row => "entries" in row);
								if (e.key === "Enter" && first >= 0) {
									const target = preferred(items[first] as ISessionRow);
									if (target) open(target.id);
									else focusRow(first);
								} else focusRow(Math.max(0, first));
							}
						}}/>
					{text && <IconButton label={w("clearSessionSearch")} icon={X} onClick={() => {
						setFilters({ ...filters, text: "" });
						document.getElementById("findSession")?.focus();
					}}/>}
				</div>
				{!host && <Popup label={w("moreFilters")} icon={Filter} open={extra} onOpenChange={setExtra}>
					<div className="session-filters">
						{/* 左侧文字不关联控件，点击时由浏览器收起当前展开的原生下拉菜单 */}
						<div><span>Agent</span><select aria-label="Agent" value={plugin} onChange={e => setFilters({ ...filters, plugin: e.target.value })}>
							<option value="">{w("allAgents")}</option>
							{agents.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
						</select></div>
						<div><span>{w("client")}</span><select aria-label={w("client")} value={client} onChange={e => setFilters({ ...filters, client: e.target.value })}>
							<option value="">{w("allClients")}</option>{distinct("client").map(c => <option key={c}>{c}</option>)}
						</select></div>
						<div><span>{w("project")}</span><select aria-label={w("project")} value={workspace} onChange={e => setFilters({ ...filters, workspace: e.target.value })}>
							<option value="">{w("allProjects")}</option>{distinct("workspace").map(c => <option key={c}>{c}</option>)}
						</select></div>
						<div><span>{w("time")}</span><select aria-label={w("time")} value={period} onChange={e => setFilters({ ...filters, period: +e.target.value })}>
							<option value={0}>{w("allDates")}</option>{[1, 7, 30].map(n => <option key={n} value={n}>{message("web.recentDays", "Last {count} days", {
								zh: "最近 {count} 天", en: { one: "Last {count} day", other: "Last {count} days" }
							}, { count: n }, "count")}</option>)}
						</select></div>
						<div><span>{w("status")}</span><select aria-label={w("status")} value={kind} onChange={e => setFilters({ ...filters, kind: e.target.value })}>
							<option value="">{w("regularSessions")}</option><option value="all">{w("allSessions")}</option><option value="pinned">{w("pinnedSessions")}</option>
							<option value="archived">{w("archived")}</option><option value="children">{w("subagent")}</option><option value="unavailable">{w("unavailable")}</option>
						</select></div>
						<button disabled={!filterCount} onClick={() => resetFilters()}>{w("resetFilters")}</button>
					</div>
				</Popup>}
			</div>
			{host ? <select aria-label={w("diagnosticType")} value={kind} onChange={e => setFilters({ ...filters, kind: e.target.value })}>
				<option value="window">{w("windowLogs")}</option><option value="session">{w("hostSessions")}</option><option value="files">{w("fileTracking")}</option>
			</select> : <div className="agent-filters" role="group" aria-label={w("filterByAgent")}>
				{quickAgents.map(([id, label]) => <button key={id} data-plugin={id} aria-pressed={plugin === id}
					disabled={!agents.some(p => p.id === id)} onClick={() => setFilters({ ...filters, plugin: plugin === id ? "" : id })}>
					<AgentLogo plugin={id}/>{label}
				</button>)}
			</div>}
			{/* 只有快捷按钮已标明的条件时，省去重复摘要，避免会话列表上下跳动 */}
			{!host && filterCount > (quickSelected ? 1 : 0) && <button className="filter-summary" onClick={() => resetFilters()} title={w("clearSessionFilters")}>
				{message("web.appliedFilters", "Applied {count} filters", {
					zh: "已应用 {count} 项筛选", en: { one: "Applied {count} filter", other: "Applied {count} filters" }
				}, { count: filterCount }, "count")}<X/>
			</button>}
		</div>
		<div className="scroll sessions" ref={scroller} onKeyDown={navigate} onScroll={e => {directory.current.offset = e.currentTarget.scrollTop;}}>
			{!items.length && <p className="empty">{catalog.plugins.some(p => p.status === "loading") ? w("findingSessions") : w("noMatchingSessions")}</p>}
			<div style={{ height: virtual.getTotalSize(), position: "relative" }}>
				{virtual.getVirtualItems().map(v => {
					const row = items[v.index]!;
					const style = { transform: "translateY(" + v.start + "px)" };
					if ("items" in row) {
						const closed = collapsed.has(row.key);
						const name = row.title.split(/[\\/]/).filter(Boolean).at(-1) ?? row.title;
						return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual">
							<button className="session-action folder" title={row.title} aria-expanded={!closed} onClick={() => toggleGroup(row.key)}>
								{closed ? <CaretRight/> : <CaretDown/>}
								{row.key === "pinned" ? <Pin weight="fill"/> : <Folder weight="duotone"/>}
								<span className="truncate">{name}</span><i/><small>{row.items.length}</small>
							</button>
						</div>;
					}
					if ("more" in row) {
						const key = row.more.key;
						return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual">
							<button className="session-action session-more" onClick={e => {
								setLimits(new Map(limits).set(key, (limits.get(key) ?? pageSize) + pageSize));

								// 键盘触发时让焦点留在原行位置，从第一条新增会话继续浏览
								if (e.detail === 0) focusRow(v.index);
							}}>{w("showMoreSessions")}<CaretDown/></button>
						</div>;
					}
					const target = preferred(row)?.id;
					const pinned = !!target && pins.has(target);
					const title = sessionTitle(row, catalog.plugins);
					const notice = sessionNotice(row, catalog.plugins);
					return <div key={v.key} data-index={v.index} ref={virtual.measureElement} style={style} className="virtual session">
						<Tooltip.Root>
							<Tooltip.Trigger asChild>
								<button className="session-action" data-entry={target} aria-current={row.entries.some(e => e.id === entry)}
									onClick={() => target ? open(target) : update({ notice: () => sessionNotice(row, catalog.plugins) ?? w("noEntryPointAvailableForThisRecord") })}>
									<span className="row session-title"><span className="truncate">{title}</span><i/><small className="session-date">{stamp(row.updatedAt)}</small></span>
									<span className="row session-meta">
										<span className="badge agent-badge" data-plugin={row.plugin}>
											<AgentLogo plugin={row.plugin}/><span className="truncate">{row.agent}</span>
										</span>
										{row.client && <span className="badge client-badge truncate">{row.client}</span>}
										{row.entries.length > 1 && <GitBranch/>}{!target && <small className="warn">{w("unavailable2")}</small>}
									</span>
								</button>
							</Tooltip.Trigger>
							<Tooltip.Portal container={portal()}>
								<Tooltip.Content className="tip session-preview" side={drawer ? "bottom" : "right"} align="start" sideOffset={10} collisionPadding={8} hideWhenDetached>
									<SessionPreview row={row} title={title} notice={notice}/>
								</Tooltip.Content>
							</Tooltip.Portal>
						</Tooltip.Root>
						{target && <IconButton className="pin" label={pinned ? w("unpinSession") : w("pinSession")} active={pinned} icon={Pin}
							onClick={() => togglePin(target)}/>}
					</div>;
				})}
			</div>
		</div>
		{diagnostic.map(p => <button key={p.id} className="stretch diag" aria-pressed={host === p.id} onClick={() => {
			const next = host === p.id ? "" : p.id;
			resetFilters(next);
			setCollapsed(new Set());

			// 只在进入宿主诊断时自动定位首个可用窗口
			const target = catalog.sessions.find(s => s.plugin === next && s.diagnostic === "window" && preferred(s));
			if (target) open(preferred(target)!.id);
		}}><Diagnostics/>{host === p.id ? w("backToSessions") : tr("web.sourceDiagnostics", "{name} 诊断", "{name} diagnostics", { name: p.name })}<i/><ArrowRight/></button>)}
	</nav>;
}

/** 关闭当前模态面板 */
function close() {
	update({ modal: undefined });
}

/**
 * 在共享侧栏展示各来源的扫描状态、耗时和已注册的界面扩展
 * @param props 插件面板的关闭操作
 */
export function Plugins({ onClose }: {
	/** 收起当前面板并将焦点还给插件按钮 */
	onClose: () => void;
}) {
	const catalog = useApp(s => s.catalog);
	const error = useApp(s => s.error);
	const scanning = !error && catalog.plugins.some(plugin => plugin.status === "loading");
	const labels = new Map([["fields", w("field")], ["metrics", w("metrics")], ["tracks", w("track")], ["columns", w("eventColumns")], ["inspectors", w("inspector")]]);
	return <section className="plugin-panel" aria-label={w("managePlugins")}>
		<div className="bar library-head">
			<b>{w("managePlugins")}</b><small>{catalog.plugins.length}</small><i/>
			<IconButton label={w("closePluginManager")} icon={X} onClick={onClose}/>
		</div>
		<div className="plugins scroll">
			{catalog.plugins.map(p => <details key={p.id} open={p.status === "error"}>
				<Summary>
					<span className="truncate" title={p.name}>{p.name}</span>
					<span className={{ ready: "ready", loading: "warn", error: "failed", missing: "muted" }[p.status]}>
						{{ ready: w("ready"), loading: w("scanning"), error: w("issues3"), missing: w("directoryMissing") }[p.status]}
					</span>
					<small className="truncate">{p.version && p.version + " · "}{p.count === undefined ? "—" : quantity("items", p.count)} · {duration(p.elapsed)}</small>
				</Summary>
				<p className="note">{p.name} · {p.id}</p>
				{(p.code || p.message) && <p className={p.status === "error" ? "failed" : "warn"}>
					{p.code ? sourceError(p.code, p.args) : p.message === "source.partial" ? w("someDataRootsCouldNotBeRead") :
						p.message === "source.directory" ? w("couldNotReadDirectoryCheckDataRoots") : p.message}
				</p>}
				{Object.entries(localizedContributions(p) ?? {}).filter(([, values]) => values?.length).map(([key, values]) => <p className="note" key={key}>
					{labels.get(key) ?? key} · {new Intl.ListFormat(getLocale(), { type: "unit" }).format(values.map((v: {
						/** 插件声明的扩展项名称 */
						title: string;
					}) => v.title))}
				</p>)}
			</details>)}
			{!catalog.plugins.length && <p className="empty">{w("noPluginsFound")}</p>}
		</div>
		<Management/>
		{!pagesMode && <div className="plugin-actions">
			<button disabled={scanning} onClick={() => void discover(true)}><Refresh/>{scanning ? w("scanning2") : w("rescan")}</button>
		</div>}
	</section>;
}

/** 在同一搜索面板中可运行的命令或可定位的对象 */
type TChoice = [title:string, hint:string, run:() => void, caption?:ReactElement];

/**
 * 统一呈现匹配的操作、会话、活动和文件，按组保留原始顺序
 * @param props 搜索结果及分组名称
 */
function Results({ name, items }: {
	/** 命令分组的可见名称 */
	name: string;

	/** 当前查询命中的候选项 */
	items: TChoice[];
}) {
	if (!items.length) return null;
	return <Command.Group heading={name}>
		{items.map(([title, hint, run, caption], index) => <Command.Item key={index} value={name + "-" + index} title={caption ? title : undefined} onSelect={() => {
			// 等模态焦点约束解除后再聚焦工作台，避免命令执行后焦点退回弹窗
			close();
			requestAnimationFrame(() => run());
		}}>
			{caption ?? <><span className="truncate">{title}</span><i/></>}{hint && <small>{hint}</small>}
		</Command.Item>)}
	</Command.Group>;
}

/**
 * 用命令面板跨视图搜索，正文只检索已载入的摘要
 * @param props 工作台布局与主题操作
 */
export function Commands({ theme, reset, focusLibrary, focusPlugins, focusQuery }: {
	/** 切换主题 */
	theme: () => void;

	/** 恢复布局 */
	reset: () => void;

	/** 展开会话面板并聚焦搜索框 */
	focusLibrary: () => void;

	/** 打开插件侧栏并聚焦插件列表 */
	focusPlugins: () => void;

	/** 显示分析视图并聚焦活动筛选框 */
	focusQuery: () => void;
}) {
	const { catalog, data, at } = useApp();
	const [q, setQ] = useState("");
	const search = q.toLowerCase().trim();
	const actions: TChoice[] = [
		[w("findSession"), modifier + "P", focusLibrary],
		[w("openSettings"), "", () => openSettings()],
		[w("toggleTheme"), "", theme], [w("resetLayout"), "", reset], [w("managePlugins"), "", focusPlugins]
	];
	if (data) actions.splice(1, 0, [w("filterActivities"), modifier + "F", focusQuery]);
	if (at.entry && !pagesMode) actions.push([w("reloadSnapshot"), "", () => void load(at.entry)]);
	const tabs = data ? views.map((view, i): TChoice => [tr("web.switchView", "切换至{view}", "Switch to {view}", { view: w(view === "stats" ? "statistics" : view) }), "Alt + " + (i + 1), () => switchView(view)]) : [];

	// 各类结果独立限量，长会话只遍历到命中上限，不为未显示的候选创建节点
	const sessions: TChoice[] = [], events: TChoice[] = [], files: TChoice[] = [];
	if (search) {
		for (const row of catalog.sessions) {
			const target = preferred(row);
			const title = sessionTitle(row, catalog.plugins);
			if (target && (title.toLowerCase().includes(search) || row.title.toLowerCase().includes(search))) sessions.push([title, row.agent, () => open(target.id)]);
			if (sessions.length === 12) break;
		}
		if (data) for (const row of data.rows) {
			// 配对区间同时接受起止协议名，中文用途和原始标题也能定位到同一项
			const a = row.attributes;
			if ([row.title, row.text, activityLabel(row, data.chat), a?.displayName, a?.sourceType, a?.endSourceType, a?.preview]
				.some(value => typeof value === "string" && value.toLowerCase().includes(search))) {
				const caption = row.kind === "context" || a?.sourceType ? <ActivityCaption row={row} chat={data.chat}/> : undefined;
				events.push([activityLabel(row, data.chat), "#" + row.sequence, () => select(row.id, true, { view: at.view === "conversation" ? "conversation" : "events" }), caption]);
			}
			if (events.length === 36) break;
		}
		for (const file of data?.info.artifacts ?? []) {
			if (!file.path.toLowerCase().includes(search)) continue;
			const rev = data?.info.revisions.find(v => v.artifact === file.id);
			if (rev) files.push([file.path, "", () => select(rev.entity, true, { view: "files", version: rev.id })]);
			else {
				// 没有修改版本时仍可通过文件名定位已确认的读取记录
				const read = data?.info.relations.find(r => r.kind === "reads" && r.confidence === "confirmed" && r.to === file.id);
				if (read) files.push([file.path, w("read"), () => select(read.from, true, { view: "files", panel: "details" })]);
			}
			if (files.length === 12) break;
		}
	}

	return <Dialog title={w("commandsAndSearch")} onClose={close}>
		<Command label={w("commandsAndSearch")} shouldFilter={false} loop className="commands">
			<div className="input"><Search/><Command.Input placeholder={w("searchCommandsSessionsActivitiesAndFiles")} value={q} onValueChange={setQ}/></div>
			<Command.List label={w("commandsAndResults")} className="scroll">
				<Command.Empty className="empty">{w("noResults")}</Command.Empty>
				<Results name={w("command")} items={actions.filter(([title]) => title.toLowerCase().includes(search))}/>
				<Results name={w("views")} items={tabs.filter(([title]) => title.toLowerCase().includes(search))}/>
				<Results name={w("sessions")} items={sessions}/>
				<Results name={w("activities2")} items={events}/>
				<Results name={w("files")} items={files}/>
			</Command.List>
		</Command>
		<div className="command-help">
			<p className="note">{w("selectEnterRunEscClose")}</p>
			{!search && <details><Summary>{w("eventNavigationAndFilterShortcuts")}</Summary>
				<p className="note">{w("eventTreeSelectCollapseOrExpandHome")}</p>
				<p className="note">{w("filterEnterNextShiftEnterPreviousEsc")}</p>
				<p className="note mono">type:tool　status:failed　duration:&gt;2s　agent:reviewer　file:price.ts</p>
			</details>}
		</div>
	</Dialog>;
}
