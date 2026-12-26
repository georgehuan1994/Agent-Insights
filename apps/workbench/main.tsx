import { initializeLanguage, languageQuery, refreshWebLanguages, tr, useLanguageVersion, type ILanguagePack } from "./i18n.ts";
import { localizedContributions, pluginText, quantity, sessionTitle, w } from "./messages.ts";
import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Dialog as Sheet, Toolbar, Tooltip } from "radix-ui";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import { ArrowLeft, ArrowRight, Alert, Extensions, Info, IconContext, iconDefaults, Sidebar, Refresh, Search, Sessions, Warning, X } from "./icons.ts";
import { api, boot, cancelLoad, load, open, openSettings, progressLabel, select, showSession, startDemo, switchView, update, useApp, useSummary, views, type ILoaded } from "./model.ts";
import { embedded, pagesMode, previewRevision } from "./host.ts";
import { Example } from "./example.tsx";
import { duration, IconButton, modifier, portal, pref, ROW_HEIGHT, save } from "./display.tsx";
import { Timeline, useTimelinePage, eventWindow } from "./timeline.tsx";
import { failuresIn } from "./conversation.ts";
import { Inspector } from "./inspector.tsx";
import { ImageProvider } from "./session-images.tsx";
import { Browser } from "./events.tsx";
import { Commands, Library, Plugins, useDirectory } from "./library.tsx";
import { ManagementDialog } from "./management.tsx";
import { SettingsMenu, Workspace } from "./workspace.tsx";
import type { IContributions } from "@agent-insights/sdk";

const standard = { version: 2, left: 0, right: 0, height: 0, inspect: true, light: false, collapsed: false };
/** 按像素保存手动调整的尺寸，宽度或高度为零时使用对应面板的默认比例 */
type TLayout = typeof standard;
/** 会话目录和插件管理共用一个可调宽度的左侧面板 */
type TSidebarView = "nav" | "plugin";

// 左侧栏按整个工作区计算，检查器按扣除左侧栏后的宽度计算，三栏约占 18%、51%、31%
const sidebarWidth = "17.85%";
const inspectorWidth = "38.3%";
const overviewHeight = "34%";
const expandedHeight = "60%";

/**
 * 键盘调整分隔条时布局回调早于面板尺寸更新，等浏览器应用新布局后再保存像素值
 * @param panel 用户刚调整的面板
 * @param commit 接收面板的实际宽度或高度，单位为像素
 */
function rememberSize(panel: ReturnType<typeof usePanelRef>, commit: (pixels: number) => void) {
	requestAnimationFrame(() => {
		if (panel.current) commit(panel.current.getSize().inPixels);
	});
}

// 窄栏常驻，按扣除窄栏后的可用宽度判断能否容纳三栏
const railWidth = 46;
const compact = matchMedia("(max-width:" + (900 + railWidth) + "px)");

/**
 * 在跨越桌面和抽屉布局断点时更新面板
 * @param notify 通知 React 重新读取当前断点
 */
function watchWidth(notify: () => void) {
	compact.addEventListener("change", notify);
	return () => compact.removeEventListener("change", notify);
}

/**
 * 将键盘焦点放在目录搜索框或插件列表首项，空列表时聚焦扫描操作
 * @param view 已打开的左侧面板
 */
function focusSidebar(view: TSidebarView) {
	document.querySelector<HTMLElement>(view === "nav" ? "#findSession" : ".plugins summary, .plugin-actions button")?.focus({ preventScroll: true });
}

/**
 * 将窄栏与抽屉纳入同一焦点范围，关闭后回到打开它的控件
 * @param props 抽屉类型、常驻窄栏和页面内容
 */
function Drawer({ side, rail, children }: {
	/** 会话与插件从窄栏右侧展开，检查器从屏幕右侧展开 */
	side: TSidebarView | "inspect";

	/** 抽屉打开时仍可操作的窄栏 */
	rail: ReactNode;

	/** 复用桌面面板的内容 */
	children: ReactNode;
}) {
	const [origin] = useState(() => document.activeElement);
	const [previousSettings] = useState(() => useApp.getState().settings);
	return <Sheet.Root open onOpenChange={open => {if(!open) update({ drawer: undefined });}}>
		<Sheet.Portal container={portal()}>
			<Sheet.Overlay className="shade"/>
			<Sheet.Content className={"drawer " + side} aria-describedby={undefined}
				onOpenAutoFocus={e => {
					if(side !== "inspect") {e.preventDefault(); focusSidebar(side);}
				}}
				onCloseAutoFocus={e => {
					e.preventDefault();

					// 抽屉或设置页切换时由新面板接管焦点，普通关闭时重新查找移回工作台的窄栏按钮
					const { drawer, settings } = useApp.getState();
					if(drawer || (settings?.active && settings !== previousSettings) || !(origin instanceof HTMLElement)) return;
					const trigger = origin.isConnected && origin !== document.body ? origin :
						document.getElementById(origin.id) ?? document.getElementById("show-" + side);
					trigger?.focus({ preventScroll: true });
				}}>
				<Sheet.Title className="sr-only">{{ nav: w("sessionBrowser"), plugin: w("managePlugins"), inspect: w("inspector") }[side]}</Sheet.Title>
				{children}
				{rail}
			</Sheet.Content>
		</Sheet.Portal>
	</Sheet.Root>;
}

/**
 * 以同一时钟组织时间轴和分析视图，拖动分隔条不改变分析区间
 * @param props 当前快照、布局和来源声明
 */
function Analysis({ data, layout, patch, expanded, setExpanded, extensions, shortcut, chart }: {
	/** 已发布的活动数据 */
	data: ILoaded;

	/** 当前主题及时间轴尺寸 */
	layout: TLayout;

	/** 保存操作完成后的尺寸 */
	patch: (value: Partial<TLayout>) => void;

	/** 是否临时放大执行概览并分行展示并行子代理 */
	expanded: boolean;

	/** 记录临时显示模式，保留上次手动调整的高度 */
	setExpanded: (value: boolean) => void;

	/** 插件提供的列和轨道 */
	extensions?: IContributions;

	/** 转交独立时间轴中触发的全局快捷键 */
	shortcut: (key: string) => void;

	/** 重置布局和局部操作共享的时间轴面板引用 */
	chart: ReturnType<typeof usePanelRef>;
}) {
	const clock = useApp(s => s.at.clock);
	const [locate, setLocate] = useState(0);
	useSummary(data.snap.id, data.info.pending);
	const { data: timeline, axis, usage } = useTimelinePage(data, clock, layout.collapsed);

	// 临时放大期间沿用原先的高度偏好，还原时按新窗口的可用空间重新计算
	const height = layout.height || overviewHeight;

	/**
	 * 点击事件时同步时间轴，在原视窗被历史记录保存后按当前倍率平移
	 * @param id 事件树或平铺列表中的活动标识
	 */
	function selectEvent(id: string) {
		// 当前时钟没有该事件的坐标时仍展示详情，保留原有时钟和分析区间
		const point = axis.points.get(id);
		if (!point) return select(id);
		select(id, false, { window: eventWindow(axis, point) });
		setLocate(n => n + 1);

		// 自动展开折叠的概览，键盘焦点继续留在事件列表
		if (layout.collapsed) {
			chart.current?.resize(height);
			patch({ collapsed: false });
		}
	}

	// 只有用户拖动或使用键盘调整时才保存高度，普通窗口缩放不覆盖首选值
	return <main>
		<Group orientation="vertical" id="analysis" onLayoutChanged={(_, meta) => {
			if(!meta.isUserInteraction || !chart.current) return;
			const collapsed = chart.current.isCollapsed();
			if (collapsed) {
				setExpanded(false);
				patch({ collapsed });
			} else {
				// 读完拖动后的像素值再退出放大模式，避免提前应用旧的首选高度
				rememberSize(chart, pixels => {
					setExpanded(false);
					patch({ collapsed, height: pixels });
				});
			}
		}}>
			<Panel id="overview" panelRef={chart} minSize={106} maxSize={expandedHeight} defaultSize={layout.collapsed ? 32 : expanded ? expandedHeight : height}
				collapsible collapsedSize={32} groupResizeBehavior={layout.height && !expanded ? "preserve-pixel-size" : "preserve-relative-size"}>
				<Timeline data={timeline} axis={axis} usage={usage} extensions={extensions} light={layout.light} shortcut={shortcut} locate={locate}
					expanded={expanded} expand={value => {
						setExpanded(value);
						chart.current?.resize(value ? expandedHeight : height);
					}}
					collapsed={layout.collapsed} toggle={() => {
						setExpanded(false);
						if(layout.collapsed) chart.current?.resize(height);
						else chart.current?.collapse();
						patch({ collapsed: !layout.collapsed });
					}}/>
			</Panel>
			<Separator className="divider" aria-label={w("resizeTimeline")} onDoubleClick={event => {
				event.preventDefault();
				setExpanded(false);
				patch({ height: 0, collapsed: false }); chart.current?.resize(overviewHeight);
			}}/>
			<Panel id="results" minSize="35%"><Browser data={data} axis={axis} extensions={extensions} selectEvent={selectEvent}/></Panel>
		</Group>
	</main>;
}

/** 组装工作台，分别管理桌面共享面板和窄屏抽屉 */
function App() {
	const language = useLanguageVersion();
	const state = useApp();
	const { at, catalog, busy, error, data, drawer, large, modal, management, settings, notice, checkError, summaryError } = state;
	const [layout, setLayout] = useState(() => {
		// 旧版会自动写入两栏的默认像素值，只在首次迁移时将它们换成随窗口变化的比例
		const previous = pref("layout", standard);
		const saved = { ...standard, ...previous };
		if (!previous.version) {
			if (saved.left === 240) saved.left = standard.left;
			if (saved.right === 360) saved.right = standard.right;
		}
		if("pinned" in saved) delete saved.pinned;
		return saved;
	});

	// 桌面初次显示会话目录，窄屏抽屉的切换不覆盖本页的桌面选择
	const [desktopNav, setDesktopNav] = useState<TSidebarView | undefined>("nav");
	const [expanded, setExpanded] = useState(false);
	const directory = useDirectory();
	const narrow = useSyncExternalStore(watchWidth, () => compact.matches);
	const left = usePanelRef(), right = usePanelRef(), chart = usePanelRef();

	/**
	 * 局部更新布局，保留同一帧内其他面板的调整
	 * @param value 需要覆盖的布局偏好
	 */
	const patch = (value: Partial<TLayout>) => setLayout(old => ({ ...old, ...value }));
	const current = catalog.sessions.find(s => s.entries.some(e => e.id === at.entry));
	const source = catalog.plugins.find(p => p.id === current?.plugin);
	const title = current && sessionTitle(current, catalog.plugins);
	const extensions = useMemo(() => localizedContributions(source), [source, language]);
	const nav = narrow ? (drawer === "inspect" ? undefined : drawer) : desktopNav;
	const inspect = narrow ? drawer === "inspect" : layout.inspect && !!data;
	const maximized = large && !settings?.active;

	/** 切换工作台和时间轴的明暗主题 */
	const theme = () => patch({ light: !layout.light });

	/** 恢复面板的默认尺寸和显示状态，保留当前主题 */
	const reset = () => {
		setLayout({ ...standard, light: layout.light });
		setExpanded(false);
		setDesktopNav("nav");
		update({ large: false, drawer: undefined });

		// 已挂载的面板不会重新应用初始尺寸，待布局更新后再同步实际大小
		requestAnimationFrame(() => {
			left.current?.resize(sidebarWidth);
			right.current?.resize(inspectorWidth);
			chart.current?.resize(overviewHeight);
		});
	};

	/** 仅收起当前布局的左侧面板，桌面直接聚焦对应按钮，抽屉自行恢复焦点 */
	const closeNav = () => {
		if(narrow) update({ drawer: undefined });
		else {
			setDesktopNav(undefined);
			document.getElementById("show-" + nav)?.focus({ preventScroll: true });
		}
	};

	/** 退出最大化并关闭当前检查器 */
	const closeInspector = () => {
		if(!narrow) patch({ inspect: false });
		update({ large: false, drawer: undefined });
	};

	/**
	 * 打开指定侧栏并聚焦内容，命令和空白页入口重复触发时保持展开
	 * @param view 目标面板
	 */
	const showSidebar = (view: TSidebarView) => {
		// 快捷键可能在目录尚未挂载时触发，同步展开后再聚焦，避免延迟回调抢走后续操作的焦点
		flushSync(() => {
			if(narrow) update({ drawer: view });
			else {
				if(maximized) update({ large: false });
				setDesktopNav(view);
			}
		});
		focusSidebar(view);
	};

	/** 从快捷键或命令面板定位会话搜索框 */
	const focusLibrary = () => showSidebar("nav");

	/** 从空白页或命令面板定位插件状态 */
	const focusPlugins = () => showSidebar("plugin");

	/** 退出覆盖分析区的面板，确保筛选框可见后再接收键盘输入 */
	const focusQuery = () => {
		showSession();
		update({ large: false, drawer: undefined });
		requestAnimationFrame(() => document.getElementById("query")?.focus());
	};

	// 来源检查失败时保留上次确认的版本，恢复后再决定是否展示更新
	const field = checkError ? "checkError" : summaryError && !summaryError.dismissed ? "summaryError" : "change";
	const warning = state[field];
	const message = error?.() || notice?.() || (!warning?.dismissed && warning?.message());

	/** 只关闭当前可见的提示，避免其他消息遮挡期间误确认来源更新 */
	function dismiss() {
		if (error) update({ error: undefined });
		else if (notice) update({ notice: undefined });
		else if (warning && !warning.dismissed) update({ [field]: { ...warning, dismissed: true } });
	}

	/**
	 * 从工作台和时间轴子页面执行同一组命令
	 * @param key 归一化的按键组合，如 `Ctrl+f`
	 */
	const shortcut = (key: string) => {
		if(modal || management || document.querySelector(".image-viewer")) return;
		if(key === "Escape"){
			if(drawer) update({ drawer: undefined });
			else if(maximized) update({ large: false });
			else if(nav && document.activeElement?.closest("#catalog")) closeNav();
			else dismiss();
		} else if(data && /^Alt\+[1-4]$/.test(key)){
			update({ large: false, drawer: undefined });
			switchView(views[Number(key.at(-1)) - 1]!);
		} else if(key === "Ctrl+k") update({ modal: "command" });
		else if(key === "Ctrl+p") focusLibrary();
		else if(key === "Ctrl+f") {
			if (settings?.active) openSettings();
			else focusQuery();
		}
	};

	// 从事件行显式请求检查器时，在桌面展开持久面板，窄屏保留临时抽屉
	useEffect(() => {
		if(drawer === "inspect" && !narrow){
			patch({ inspect: true });
			update({ drawer: undefined });
		}
	}, [drawer, narrow]);
	useEffect(() => {update({ large: false, drawer: undefined });}, [narrow]);
	useEffect(() => {save("layout", layout);}, [layout]);
	useEffect(() => {
		/**
		 * 保留输入法、弹窗和局部控件处理按键的优先权
		 * @param e 工作台主文档收到的键盘事件
		 */
		const keydown = (e: KeyboardEvent) => {
			if(e.defaultPrevented || modal || management || e.isComposing) return;
			const key = e.ctrlKey || e.metaKey ? "Ctrl+" + e.key.toLowerCase() : e.altKey ? "Alt+" + e.key : e.key;
			if(!/^(Ctrl\+[kpf]|Alt\+[1-4]|Escape)$/.test(key)) return;
			if(key === "Escape" && document.querySelector('[role="dialog"], [role="menu"]')) return;
			e.preventDefault();
			shortcut(key);
		};
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	});

	const notification = message && <div className="notice row" role="status">
		{error ? <Alert className="failed"/> : notice ? <Info/> : <Warning className="warn"/>}
		<span>{message}</span>
		{pagesMode && error && <button disabled={busy} onClick={() => void startDemo()}><Refresh/>{tr("web.demo.retry", "重试", "Retry")}</button>}
		{!pagesMode && (error || (!notice && warning?.reload)) && at.entry && <button disabled={busy} onClick={() => void load(at.entry)}><Refresh/>{w("reload")}</button>}
		<IconButton label={w("dismiss")} icon={X} onClick={dismiss}/>
	</div>;
	const library = nav === "plugin" ? <Plugins onClose={closeNav}/> : <Library directory={directory} onClose={closeNav}/>;
	const rail = <nav className="activity-bar" aria-label={w("workbenchNavigation")}>
		<IconButton id="show-nav" icon={Sessions} label={w("sessions")} tipSide="right" active={!maximized && nav === "nav"}
			onClick={() => !maximized && nav === "nav" ? closeNav() : focusLibrary()}/>
		<IconButton id="show-plugin" icon={Extensions} label={w("plugins")} tipSide="right" active={!maximized && nav === "plugin"}
			onClick={() => !maximized && nav === "plugin" ? closeNav() : focusPlugins()}/>
		<i/>
		<SettingsMenu light={layout.light} theme={theme} reset={reset}/>
	</nav>;
	const inspector = data && <Inspector data={data} extensions={extensions} large={large} toggle={() => update({ large: !large })} onClose={closeInspector}/>;
	const diagnostics = data?.info.diagnostics ?? [];
	const notes = data?.info.noteCount ?? diagnostics.filter(d => d.severity === "info").length;
	const issues = (data?.info.diagnosticCount ?? diagnostics.length) - notes;
	const failures = useMemo(() => failuresIn(data?.rows ?? []), [data?.rows, language]);

	// 在线试用从品牌入口返回项目主页，并标明演示数据对应的主分支版本
	const brand = <><svg viewBox="0 0 24 24" aria-hidden><path d="M3 14V9m6 11V4m6 13V7m6 6v-2"/></svg><span>Agent Insights</span></>;
	const preview = previewRevision === "local" ? tr("web.demo.local", "本地预览", "Local preview") :
		tr("web.demo.preview", "main 预览", "main preview") + " · " + previewRevision;
	const host = document.documentElement.dataset.server === "true" ? tr("web.serverReadOnly", "服务器只读", "Server · Read-only") : w("readOnly");

	// 提示仅显示图标名称，移向相邻按钮时立即释放上一项的悬停区域
	return <Tooltip.Provider delayDuration={450} disableHoverableContent><ImageProvider snapshot={data?.snap}>
		<div className={"shell" + (layout.light ? " light" : "")} style={{ "--row-height": ROW_HEIGHT + "px", "--rail": railWidth + "px" } as CSSProperties}>
			<header className="bar">
				{pagesMode ? <a className="brand" href={"../" + languageQuery()} aria-label={tr("web.demo.home", "返回 Agent Insights 主页", "Agent Insights home")}>{brand}</a> :
					<div className="brand">{brand}</div>}
				<Toolbar.Root className="row navigation" aria-label={w("sessionNavigation")}>
					<Toolbar.Button asChild><IconButton className="history-button" icon={ArrowLeft} label={w("back2")} onClick={() => history.back()}/></Toolbar.Button>
					<Toolbar.Button asChild><IconButton className="history-button" icon={ArrowRight} label={w("forward")} onClick={() => history.forward()}/></Toolbar.Button>
				</Toolbar.Root>
				{current && <div className="crumb row">
					<small className="truncate">{current.workspace?.split(/[\\/]/).filter(Boolean).at(-1) || current.agent}</small><span className="slash">/</span>
					<span className="truncate" title={title}>{title}</span>
					{current.entries.length > 1 && <select aria-label={w("entryPoint")} value={at.entry} onChange={e => open(e.target.value)}>
						{current.entries.map((entry, i) => <option key={entry.id} value={entry.id}>{pluginText(entry.title ?? tr("web.entryNumber", "入口 {index}", "Entry {index}", { index: i + 1 }), entry.titleMessage)}</option>)}
					</select>}
				</div>}
				<i/>
				<button className="command" aria-label={w("commandPalette")} onClick={() => update({ modal: "command" })}><Search/><span>{w("searchOrRunACommand")}</span><kbd>{modifier}K</kbd></button>
				<IconButton icon={Sidebar} mirrored label={w("inspector")} disabled={!data} active={!settings?.active && inspect} onClick={() => {
					showSession();
					if (!settings?.active && inspect) closeInspector();
					else update({ drawer: "inspect" });
				}}/>
			</header>
			{busy && <div className="progress"/>}
			{!(narrow && drawer) && rail}
			{!(narrow && drawer) && notification}
			<Group orientation="horizontal" id="workspace" className={"workspace" + (maximized ? " maximized" : "")}
				onLayoutChanged={(_, meta) => {
					if (meta.isUserInteraction) rememberSize(left, pixels => patch({ left: pixels }));
				}}>
				{!narrow && nav && <Panel id="catalog" panelRef={left} defaultSize={layout.left || sidebarWidth} minSize={196} maxSize="32%"
					groupResizeBehavior={layout.left ? "preserve-pixel-size" : "preserve-relative-size"}>{library}</Panel>}
				{!narrow && nav && <Separator className="divider" aria-label={w("resizeLeftSidebar")} onDoubleClick={event => {
					event.preventDefault();
					patch({ left: standard.left }); left.current?.resize(sidebarWidth);
				}}/>}
				<Panel id="editor" minSize={narrow ? 0 : inspect ? 390 + 288 + 1 : 390}>
					<Workspace light={layout.light} theme={theme} reset={reset}>
						<Group orientation="horizontal" id="session-panes" onLayoutChanged={(_, meta) => {
							if (meta.isUserInteraction) rememberSize(right, pixels => patch({ right: pixels }));
						}}>
							<Panel id="central" minSize={narrow ? 0 : 390}>
								{data ? <Analysis data={data} chart={chart} key={data.snap.id} layout={layout} patch={patch} expanded={expanded}
									setExpanded={setExpanded} extensions={extensions} shortcut={shortcut}/> :
									<div className="empty landing"><b>{busy ? state.stage ? progressLabel(state.stage) : pagesMode ? w("loading") : w("loadingSessions") : w("selectASessionToStart")}</b>
										{busy && state.stage && <button onClick={cancelLoad}>{w("cancelRead")}</button>}
										<button onClick={focusLibrary}>{w("sessionBrowser")}</button>
										<button onClick={focusPlugins}>{w("viewPluginStatus")}</button></div>}
							</Panel>
							{!narrow && inspect && <Separator className="divider" aria-label={w("resizeInspector")} onDoubleClick={event => {
								event.preventDefault();
								patch({ right: standard.right }); right.current?.resize(inspectorWidth);
							}}/>}
							{!narrow && inspect && <Panel id="inspector" panelRef={right} defaultSize={layout.right || inspectorWidth} minSize={288} maxSize="48vw"
								groupResizeBehavior={layout.right ? "preserve-pixel-size" : "preserve-relative-size"}>{inspector}</Panel>}
						</Group>
					</Workspace>
				</Panel>
			</Group>
			{narrow && drawer && <Drawer key={drawer} side={drawer} rail={rail}>{drawer === "inspect" ? inspector : library}{notification}</Drawer>}
			<footer className="row"><span>{pagesMode ? preview : host}</span>
				{(pagesMode || document.documentElement.dataset.demo === "true") &&
					<span>{tr("web.demo.simulatedUsage", "演示数据 · 模拟用量", "Demo data · Simulated usage")}</span>}
				{data && <><span>{quantity("activities", data.snap.count)}</span><span>{quantity("actors", data.info.actors.length)}</span>
					{(data.info.issues ?? failures.count) > 0 && <span title={w("failuresAndReturnsForTheSameCall")}>
						{data.page ? quantity("issues", data.info.issues ?? 0) : failures.label}</span>}
					<button onClick={() => switchView("stats")}>{issues > 0 && <Warning className="warn"/>}
						{quantity("diagnostics", issues)}{notes > 0 && " · " + quantity("notes", notes)}
					</button>
					<i/><span className="mono truncate" title={data.snap.id}>{tr("web.snapshotId", "快照 {id}", "Snapshot {id}", { id: data.snap.id.slice(0, 8) })} · {duration(data.snap.elapsed)}</span></>}
				{busy && <span role="status">{state.stage ? progressLabel(state.stage) : w("loading2")}</span>}
				{busy && state.stage && data && <button onClick={cancelLoad}>{w("cancelRead")}</button>}
				{data?.info.pending && <span>{w("analyzing")}</span>}
			</footer>
			{modal === "command" && <Commands theme={theme} reset={reset} focusLibrary={focusLibrary} focusPlugins={focusPlugins} focusQuery={focusQuery}/>}
			<ManagementDialog/>
		</div>
	</ImageProvider></Tooltip.Provider>;
}

// 首屏使用离线内置文案，市场资源加载失败时不阻断会话浏览
initializeLanguage();
void refreshWebLanguages(() => api<ILanguagePack[]>("languages", {})).catch(() => undefined);
createRoot(document.getElementById("root")!).render(
	<IconContext.Provider value={iconDefaults}>{embedded ? <Example/> : <App/>}</IconContext.Provider>
);
boot();
