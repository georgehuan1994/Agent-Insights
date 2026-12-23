import { changeLanguage, initializeLanguage, languagePreference, languages, setWebLanguagePacks, tr, useLanguageVersion, type ILanguagePack } from "./i18n.ts";
import { localizedContributions, pluginText, quantity, sessionTitle, w } from "./messages.ts";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Dialog as Sheet, DropdownMenu, Toolbar, Tooltip } from "radix-ui";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import { ArrowLeft, ArrowRight, Alert, Extensions, Info, Moon, IconContext, iconDefaults, Sidebar, Refresh, Search, Sessions, Settings, Sun, Warning, X } from "./icons.ts";
import { api, boot, load, move, open, select, switchView, update, useApp, useSummary, views, type ILoaded } from "./model.ts";
import { duration, IconButton, modifier, portal, pref, ROW_HEIGHT, save } from "./display.tsx";
import { Timeline, axisFor, eventWindow } from "./timeline.tsx";
import { failuresIn } from "./conversation.ts";
import { Inspector } from "./inspector.tsx";
import { Browser } from "./events.tsx";
import { Commands, Library, Plugins, useDirectory } from "./library.tsx";
import type { IContributions } from "@agent-insights/sdk";

const standard = { left: 240, right: 360, height: 0, inspect: true, light: false, collapsed: false };
/** 按像素保存手动调整的尺寸，时间轴高度为零时使用默认比例 */
type TLayout = typeof standard;
/** 会话目录和插件管理共用一个可调宽度的左侧面板 */
type TSidebarView = "nav" | "plugin";
const overviewHeight = "34%";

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
	return <Sheet.Root open onOpenChange={open => {if(!open) update({ drawer: undefined });}}>
		<Sheet.Portal container={portal()}>
			<Sheet.Overlay className="shade"/>
			<Sheet.Content className={"drawer " + side} aria-describedby={undefined}
				onOpenAutoFocus={e => {
					if(side !== "inspect") {e.preventDefault(); focusSidebar(side);}
				}}
				onCloseAutoFocus={e => {
					e.preventDefault();

					// 切换抽屉时由新面板接管焦点，关闭时重新查找移回工作台的窄栏按钮
					if(useApp.getState().drawer || !(origin instanceof HTMLElement)) return;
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
function Analysis({ data, layout, patch, extensions, shortcut, chart }: {
	/** 已发布的活动数据 */
	data: ILoaded;

	/** 当前主题及时间轴尺寸 */
	layout: TLayout;

	/** 保存操作完成后的尺寸 */
	patch: (value: Partial<TLayout>) => void;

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
	const axis = useMemo(() => axisFor(data, clock), [data, clock]);

	// 768 像素高的桌面约能展示十层轨道，小窗口仍为事件表保留足够高度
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
			patch({ collapsed, height: collapsed ? layout.height : Math.round(chart.current.getSize().inPixels) });
		}}>
			<Panel id="overview" panelRef={chart} minSize={106} maxSize="60%" defaultSize={layout.collapsed ? 32 : height}
				collapsible collapsedSize={32} groupResizeBehavior={layout.height ? "preserve-pixel-size" : "preserve-relative-size"}>
				<Timeline data={data} axis={axis} extensions={extensions} light={layout.light} shortcut={shortcut} locate={locate}
					collapsed={layout.collapsed} toggle={() => {
						if(layout.collapsed) chart.current?.resize(height);
						else chart.current?.collapse();
						patch({ collapsed: !layout.collapsed });
					}}/>
			</Panel>
			<Separator className="divider" aria-label={w("resizeTimeline")} onDoubleClick={() => {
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
	const { at, catalog, busy, error, data, drawer, modal, notice, checkError, summaryError } = state;
	const [layout, setLayout] = useState(() => {
		// 沿用已有尺寸和主题等偏好，移除旧版目录的固定标记
		const saved = { ...standard, ...pref("layout", standard) };
		if("pinned" in saved) delete saved.pinned;
		return saved;
	});
	const [large, setLarge] = useState(false);

	// 桌面初次显示会话目录，窄屏抽屉的切换不覆盖本页的桌面选择
	const [desktopNav, setDesktopNav] = useState<TSidebarView | undefined>("nav");
	const directory = useDirectory();
	const restoringSettings = useRef(false);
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

	/** 切换工作台和时间轴的明暗主题 */
	const theme = () => patch({ light: !layout.light });

	/** 恢复面板的默认尺寸和显示状态，保留当前主题 */
	const reset = () => {
		setLayout({ ...standard, light: layout.light });
		setDesktopNav("nav");
		setLarge(false);
		update({ drawer: undefined });

		// 已挂载的面板不会重新应用初始尺寸，待布局更新后再同步实际大小
		requestAnimationFrame(() => {
			left.current?.resize(standard.left);
			right.current?.resize(standard.right);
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
		setLarge(false);
		update({ drawer: undefined });
	};

	/**
	 * 打开指定侧栏并聚焦内容，命令和空白页入口重复触发时保持展开
	 * @param view 目标面板
	 */
	const showSidebar = (view: TSidebarView) => {
		// 快捷键可能在目录尚未挂载时触发，同步展开后再聚焦，避免延迟回调抢走后续操作的焦点
		flushSync(() => {
			setLarge(false);
			if(narrow) update({ drawer: view });
			else setDesktopNav(view);
		});
		focusSidebar(view);
	};

	/** 从快捷键或命令面板定位会话搜索框 */
	const focusLibrary = () => showSidebar("nav");

	/** 从空白页或命令面板定位插件状态 */
	const focusPlugins = () => showSidebar("plugin");

	/** 退出覆盖分析区的面板，确保筛选框可见后再接收键盘输入 */
	const focusQuery = () => {
		setLarge(false);
		update({ drawer: undefined });
		requestAnimationFrame(() => document.getElementById("query")?.focus());
	};

	// 来源检查失败时保留上次确认的版本，恢复后再决定是否展示更新
	const field = checkError ? "checkError" : summaryError && !summaryError.dismissed ? "summaryError" : "change";
	const warning = state[field];
	const message = error || notice || (!warning?.dismissed && warning?.message);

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
		if(modal) return;
		if(key === "Escape"){
			if(drawer) update({ drawer: undefined });
			else if(large) setLarge(false);
			else if(nav && document.activeElement?.closest("#catalog")) closeNav();
			else dismiss();
		} else if(/^Alt\+[1-4]$/.test(key)){
			switchView(views[Number(key.at(-1)) - 1]!);
		} else if(key === "Ctrl+k") update({ modal: "command" });
		else if(key === "Ctrl+p") focusLibrary();
		else if(key === "Ctrl+f") focusQuery();
	};

	// 从事件行显式请求检查器时，在桌面展开持久面板，窄屏保留临时抽屉
	useEffect(() => {
		if(drawer === "inspect" && !narrow){
			patch({ inspect: true });
			update({ drawer: undefined });
		}
	}, [drawer, narrow]);
	useEffect(() => {setLarge(false); update({ drawer: undefined });}, [narrow]);
	useEffect(() => {save("layout", layout);}, [layout]);
	useEffect(() => {
		/**
		 * 保留输入法、弹窗和局部控件处理按键的优先权
		 * @param e 工作台主文档收到的键盘事件
		 */
		const keydown = (e: KeyboardEvent) => {
			if(e.defaultPrevented || modal || e.isComposing) return;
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
		{(error || (!notice && warning?.reload)) && at.entry && <button disabled={busy} onClick={() => void load(at.entry)}><Refresh/>{w("reload")}</button>}
		<IconButton label={w("dismiss")} icon={X} onClick={dismiss}/>
	</div>;
	const library = nav === "plugin" ? <Plugins onClose={closeNav}/> : <Library directory={directory} onClose={closeNav}/>;
	const rail = <nav className="activity-bar" aria-label={w("workbenchNavigation")}>
		<IconButton id="show-nav" icon={Sessions} label={w("sessions")} tipSide="right" active={!large && nav === "nav"}
			onClick={() => !large && nav === "nav" ? closeNav() : focusLibrary()}/>
		<IconButton id="show-plugin" icon={Extensions} label={w("plugins")} tipSide="right" active={!large && nav === "plugin"}
			onClick={() => !large && nav === "plugin" ? closeNav() : focusPlugins()}/>
		<i/>
		<DropdownMenu.Root>
			<DropdownMenu.Trigger asChild><IconButton label={w("settings")} icon={Settings} tipSide="right" onFocus={e => {
				if(restoringSettings.current) e.preventDefault();
			}}/></DropdownMenu.Trigger>
			<DropdownMenu.Portal container={portal()}>
				<DropdownMenu.Content className="popup menu" side="right" align="end" sideOffset={4} onCloseAutoFocus={() => {
					// 菜单关闭后抑制焦点触发的气泡，让下一次 Esc 可以关闭外层抽屉
					restoringSettings.current = true;
					queueMicrotask(() => {restoringSettings.current = false;});
				}}>
					<DropdownMenu.Item onSelect={theme}>{layout.light ? <Moon/> : <Sun/>}{w("toggleTheme")}</DropdownMenu.Item>
					<DropdownMenu.Item onSelect={reset}>{w("resetLayout")}</DropdownMenu.Item>
					<DropdownMenu.Separator/>
					<DropdownMenu.Label>{w("language")}</DropdownMenu.Label>
					<DropdownMenu.RadioGroup value={languagePreference()} onValueChange={changeLanguage}>
						{[["auto", w("followBrowser")], ...languages()].map(([id, name]) => <DropdownMenu.RadioItem key={id} value={id!}>
							<DropdownMenu.ItemIndicator>✓</DropdownMenu.ItemIndicator>{name}
						</DropdownMenu.RadioItem>)}
					</DropdownMenu.RadioGroup>
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	</nav>;
	const inspector = data && <Inspector data={data} extensions={extensions} large={large} toggle={() => setLarge(!large)} onClose={closeInspector}/>;
	const diagnostics = data?.info.diagnostics ?? [];
	const notes = diagnostics.filter(d => d.severity === "info").length;
	const issues = diagnostics.length - notes;
	const failures = useMemo(() => failuresIn(data?.rows ?? []), [data?.rows, language]);

	// 提示仅显示图标名称，移向相邻按钮时立即释放上一项的悬停区域
	return <Tooltip.Provider delayDuration={450} disableHoverableContent>
		<div className={"shell" + (layout.light ? " light" : "")} style={{ "--row-height": ROW_HEIGHT + "px", "--rail": railWidth + "px" } as CSSProperties}>
			<header className="bar">
				<div className="brand"><svg viewBox="0 0 24 24" aria-hidden><path d="M3 14V9m6 11V4m6 13V7m6 6v-2"/></svg><span>Agent Insights</span></div>
				<Toolbar.Root className="row navigation" aria-label={w("sessionNavigation")}>
					<Toolbar.Button asChild><IconButton className="history-button" icon={ArrowLeft} label={w("back2")} onClick={() => history.back()}/></Toolbar.Button>
					<Toolbar.Button asChild><IconButton className="history-button" icon={ArrowRight} label={w("forward")} onClick={() => history.forward()}/></Toolbar.Button>
				</Toolbar.Root>
				{current && <div className="crumb row">
					<small className="truncate">{current.workspace?.split(/[\\/]/).filter(Boolean).at(-1) || current.agent}</small><span className="slash">/</span>
					<span className="truncate" title={title}>{title}</span>
					{current.entries.length > 1 && <select aria-label={w("entryPoint")} value={at.entry} onChange={e => open(e.target.value)}>
						{current.entries.map((entry, i) => <option key={entry.id} value={entry.id}>{pluginText(entry.title ?? w("entry") + (i + 1), entry.titleMessage)}</option>)}
					</select>}
				</div>}
				<i/>
				<button className="command" aria-label={w("commandPalette")} onClick={() => update({ modal: "command" })}><Search/><span>{w("searchOrRunACommand")}</span><kbd>{modifier}K</kbd></button>
				<IconButton icon={Sidebar} mirrored label={w("inspector")} disabled={!data} active={inspect} onClick={() => inspect ? closeInspector() : update({ drawer: "inspect" })}/>
			</header>
			{busy && <div className="progress"/>}
			{!(narrow && drawer) && rail}
			{!(narrow && drawer) && notification}
			<Group orientation="horizontal" id="workspace" className={"workspace" + (large ? " maximized" : "")}
				onLayoutChanged={(_, meta) => {
					if(!meta.isUserInteraction) return;
					patch({ left: Math.round(left.current?.getSize().inPixels ?? layout.left), right: Math.round(right.current?.getSize().inPixels ?? layout.right) });
				}}>
				{!narrow && nav && <Panel id="catalog" panelRef={left} defaultSize={layout.left} minSize={196} maxSize="32%" groupResizeBehavior="preserve-pixel-size">{library}</Panel>}
				{!narrow && nav && <Separator className="divider" aria-label={w("resizeLeftSidebar")} onDoubleClick={() => {left.current?.resize(standard.left); patch({ left: standard.left });}}/>}
				<Panel id="central" minSize={narrow ? 0 : 390}>
					{data ? <Analysis data={data} chart={chart} key={data.snap.id} layout={layout} patch={patch} extensions={extensions} shortcut={shortcut}/> :
						<div className="empty landing"><b>{busy ? w("loadingSessions") : w("selectASessionToStart")}</b>
							<button onClick={focusLibrary}>{w("sessionBrowser")}</button>
							<button onClick={focusPlugins}>{w("viewPluginStatus")}</button></div>}
				</Panel>
				{!narrow && inspect && <Separator className="divider" aria-label={w("resizeInspector")} onDoubleClick={() => {right.current?.resize(standard.right); patch({ right: standard.right });}}/>}
				{!narrow && inspect && <Panel id="inspector" panelRef={right} defaultSize={layout.right} minSize={288} maxSize="48%" groupResizeBehavior="preserve-pixel-size">{inspector}</Panel>}
			</Group>
			{narrow && drawer && <Drawer key={drawer} side={drawer} rail={rail}>{drawer === "inspect" ? inspector : library}{notification}</Drawer>}
			<footer className="row"><span>{document.documentElement.dataset.server === "true" ? tr("web.serverReadOnly", "服务器只读", "Server · Read-only") : w("readOnly")}</span>
				{data && <><span>{quantity("activities", data.rows.length)}</span><span>{quantity("actors", data.info.actors.length)}</span>
					{failures.count > 0 && <span title={w("failuresAndReturnsForTheSameCall")}>{failures.label}</span>}
					<button onClick={() => move({ view: "统计" }, true)}>{issues > 0 && <Warning className="warn"/>}{quantity("diagnostics", issues)}{notes > 0 && " · " + quantity("notes", notes)}</button>
					<i/><span className="mono truncate" title={data.snap.id}>{w("snapshot2")}{data.snap.id.slice(0, 8)} · {duration(data.snap.elapsed)}</span></>}
				{busy && <span>{w("loading2")}</span>}
				{data?.info.pending && <span>{w("analyzing")}</span>}
			</footer>
			{modal === "command" && <Commands theme={theme} reset={reset} focusLibrary={focusLibrary} focusPlugins={focusPlugins} focusQuery={focusQuery}/>}
		</div>
	</Tooltip.Provider>;
}

// 首屏使用离线内置文案，市场资源加载失败时不阻断会话浏览
initializeLanguage();
void api<ILanguagePack[]>("languages", {}).then(setWebLanguagePacks).catch(() => undefined);
createRoot(document.getElementById("root")!).render(
	<IconContext.Provider value={iconDefaults}><App/></IconContext.Provider>
);
boot();
