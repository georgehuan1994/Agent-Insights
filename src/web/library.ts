import { Archive, ChevronRight, Folder, FolderOpen, GitBranch, MessageSquare, Network, PanelLeft,
	ChevronsDownUp, ChevronsUpDown, PanelsTopLeft, X } from "lucide";
import { el, get, icon } from "../replay/view.js";
import type { IDirectory, TSessionRow } from "./protocol.js";
import { providers, type TProvider } from "./providers.js";

type TMode = "normal" | "archive" | "agents";
const search = get<HTMLInputElement>("findSession");
const list = get("list");
const small = matchMedia("(max-width: 1100px)");
const folded = new Set<string>();
const searchFolded = new Set<string>();
let mode: TMode = "normal";
let items: TSessionRow[] = [];
let active = "";
let prefix = "#/sessions/";
let host = false;
let groups = new Map<string, TSessionRow[]>();

/**
 * 宿主窗口和原生子代理是各自独立的观察入口，不重复计入会话
 * @param item 会话元数据
 */
function category(item: TSessionRow): TMode {
	return item.child ? "agents" : !host && item.archived ? "archive" : "normal";
}

/**
 * 同一目录的不同磁盘前缀和大小写归组
 * @param item 会话行
 */
function pathKey(item: TSessionRow): string {
	const path = item.cwd.replace(/[\\/]+$/, "");
	return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
}

/**
 * 今天显示时间，同年显示月日，完整时间保留在悬浮提示中
 * @param ms 活动时间
 */
function when(ms: number): string {
	if (!ms) return "";
	const now = new Date();
	const then = new Date(ms);
	if (now.toDateString() === then.toDateString()) return then.toTimeString().slice(0, 5);
	if (now.getFullYear() !== then.getFullYear()) return then.toLocaleDateString("zh-CN");
	return then.getMonth() + 1 + "/" + then.getDate();
}

/**
 * 保留浏览器原生前进后退与在新标签页打开的行为
 * @param row 一条逻辑会话
 */
function session(row: TSessionRow): HTMLAnchorElement {
	const link = el("a", "session");
	link.href = prefix + row.id;
	link.dataset.id = row.id;
	link.setAttribute("aria-current", row.id === active ? "page" : "false");
	const details = [row.name, row.cwd, row.id, new Date(row.updated).toLocaleString("zh-CN")];
	if (row.archived) details.push("已归档");
	if (row.branches.length > 1) details.push(row.branches.length + " 个物理分支");
	link.title = details.join("\n");
	const symbol = row.child ? host ? PanelsTopLeft : Network : row.archived ? Archive : MessageSquare;
	link.append(icon(symbol), el("span", "session-name", row.name));
	if (row.archived && row.child) link.append(icon(Archive));
	if (row.branches.length > 1) link.append(icon(GitBranch));
	link.append(el("time", "", row.branches.length ? when(row.updated) : "无文件"));
	return link;
}

/** 使折叠按钮与当前各分组一致 */
function updateFold(): void {
	let opened = false;
	for (const key of groups.keys()) if (!folded.has(key)) opened = true;
	const button = get<HTMLButtonElement>("fold");
	button.disabled = !!search.value.trim() || !groups.size;
	button.title = opened ? "折叠所有目录" : "展开所有目录";
	button.setAttribute("aria-label", button.title);
	button.replaceChildren(icon(opened ? ChevronsDownUp : ChevronsUpDown));
}

/**
 * 创建目录按钮，重绘后仍能按目录名恢复焦点
 * @param path 归一化的工作目录
 * @param rows 当前筛选条件下的子项
 */
function folder(path: string, rows: TSessionRow[]): HTMLElement {
	const state = search.value.trim() ? searchFolded : folded;
	const expanded = !state.has(path);
	const block = el("div", "workspace");
	const heading = el("button", "folder");
	const cwd = rows[0]?.cwd || "未记录工作目录";
	heading.title = cwd;
	heading.setAttribute("aria-expanded", String(expanded));
	heading.append(icon(ChevronRight), icon(expanded ? FolderOpen : Folder),
		el("span", "folder-name", cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd), el("span", "folder-total", String(rows.length)));
	block.append(heading);
	if (expanded) for (const row of rows) block.append(session(row));
	/** 过滤时也允许独立查看完整目录 */
	function toggle(): void {
		if (expanded) state.add(path);
		else state.delete(path);
		const replacement = folder(path, rows);
		block.replaceWith(replacement);
		replacement.querySelector("button")?.focus({ preventScroll: true });
		updateFold();
	}
	heading.onclick = toggle;
	return block;
}

/** 按最新会话出现顺序组织项目和组内行 */
function draw(): void {
	const q = search.value.trim().toLowerCase();
	groups = new Map();
	let total = 0;
	for (const item of items) {
		if (category(item) !== mode) continue;
		if (q && !(item.name + " " + item.id + " " + item.cwd).toLowerCase().includes(q)) continue;
		const key = pathKey(item);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key)!.push(item);
		total++;
	}
	get("total").textContent = String(total);
	for (const button of get("categories").querySelectorAll("button")) {
		button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
	}
	const fragment = document.createDocumentFragment();
	for (const [path, rows] of groups) fragment.append(folder(path, rows));
	const windows = host && mode === "agents";
	get("libraryTitle").textContent = windows ? "窗口列表" : "会话列表";
	get("list").setAttribute("aria-label", windows ? "按工作目录分组的窗口" : "按工作目录分组的会话");
	if (!total) fragment.append(el("div", "empty", (q ? "未找到匹配的" : "暂无此类") + (windows ? "窗口" : "会话")));
	list.replaceChildren(fragment);
	updateFold();
}

/** 仅改变当前分类的展开状态 */
function toggleAll(): void {
	let open = true;
	for (const key of groups.keys()) if (!folded.has(key)) open = false;
	for (const key of groups.keys()) {
		if (open) folded.delete(key);
		else folded.add(key);
	}
	draw();
}

/**
 * 是否使用覆盖式侧栏取决于窗口宽度
 * @param open 是否显示目录
 */
function show(open: boolean): void {
	document.body.classList.toggle("nav-open", open);
	get("toggleNav").setAttribute("aria-expanded", String(open));
	get("shade").hidden = !small.matches || !open;
}

/** 媒体断点切换时调整导航方式 */
function adjust(): void { show(!small.matches); }
/** 在宽屏上回收对照区宽度，在窄屏上切换抽屉 */
function toggleNav(): void { show(!document.body.classList.contains("nav-open")); }
/** 隐藏会话列表 */
function closeNav(): void { show(false); }

/**
 * 重选同一会话不会触发 hashchange，抽屉仍需关闭
 * @param event 点击的会话链接
 */
function selectLink(event: MouseEvent): void {
	if (small.matches && event.target instanceof Element && event.target.closest("a.session")) closeNav();
}

/**
 * 选中目标，首次定位时展开对应目录
 * @param row 目标会话
 * @param reveal 是否滚入视口
 */
export function mark(row: TSessionRow, reveal: boolean): void {
	active = row.id;
	if (reveal) {
		mode = category(row);
		folded.delete(pathKey(row));
		search.value = "";
		draw();
		list.querySelector("[aria-current=page]")?.scrollIntoView({ block: "nearest" });
	} else {
		for (const link of list.querySelectorAll<HTMLAnchorElement>("a")) {
			link.setAttribute("aria-current", String(link.dataset.id === active ? "page" : "false"));
		}
	}
	if (small.matches) closeNav();
}

/**
 * 刷新目录时保留列表阅读位置和折叠状态
 * @param data 最新目录
 */
export function updateDirectory(data: IDirectory): void {
	get("degraded").hidden = !data.degraded;
	const offset = list.scrollTop;
	items = data.items;
	draw();
	list.scrollTop = offset;
}

/**
 * 选择筛选范围
 * @param event 分类按钮点击
 */
function changeMode(event: Event): void {
	if (!(event.target instanceof Element)) return;
	const value = event.target.closest("button")?.dataset.mode;
	if (value !== "normal" && value !== "archive" && value !== "agents") return;
	mode = value;
	search.value = "";
	list.scrollTop = 0;
	draw();
}

/**
 * 开始拖拽时捕获指针
 * @param event 按下位置
 */
function capture(event: PointerEvent): void {
	get("sideGrip").setPointerCapture(event.pointerId);
}

/**
 * 为右侧双栏预留最小宽度
 * @param px 目标像素数
 */
function setWidth(px: number): void {
	document.body.style.setProperty("--library", Math.max(220, Math.min(430, innerWidth - 790, px)) + "px");
}

/**
 * 更新侧栏宽度
 * @param event 拖动位置
 */
function drag(event: PointerEvent): void {
	if (get("sideGrip").hasPointerCapture(event.pointerId)) setWidth(event.clientX);
}

/**
 * 键盘控制抽屉与分隔条
 * @param event 当前按键
 */
function keyboard(event: KeyboardEvent): void {
	if (event.key === "Escape" && small.matches && document.body.classList.contains("nav-open")) {
		event.preventDefault();
		closeNav();
	}
	if (event.target === get("sideGrip") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
		event.preventDefault();
		setWidth(get("explorer").offsetWidth + (event.key === "ArrowLeft" ? -12 : 12));
	}
}

/** 每次输入后展开所有匹配组 */
function find(): void {
	searchFolded.clear();
	draw();
	list.scrollTop = 0;
}

/**
 * 切换产品时清除不属于新目录的筛选、折叠和选中状态
 * @param provider 当前内置来源
 */
export function switchLibrary(provider: TProvider): void {
	const info = providers[provider];
	host = info.role === "host";
	prefix = "#" + info.path + "/";
	active = "";
	items = [];
	search.value = "";
	mode = "normal";
	folded.clear();
	searchFolded.clear();
	get("explorer").setAttribute("aria-label", info.name + (host ? " 会话和窗口目录" : " 会话目录"));
	search.placeholder = host ? "搜索名称、目录或 ID" : "搜索会话、目录或 ID";
	search.setAttribute("aria-label", host ? "搜索会话或窗口名称、工作目录或 ID" : "搜索会话名称、工作目录或线程 ID");
	get("categories").querySelector<HTMLButtonElement>('[data-mode="archive"]')!.hidden = provider !== "codex";
	get("categories").querySelector<HTMLButtonElement>('[data-mode="agents"]')!.textContent = host ? "窗口" : "子代理";
	get("degraded").textContent = host ? "部分宿主来源暂不可用，仅列出可读取的记录" : "索引暂不可用，按本地文件列出";
	get("degraded").hidden = true;
	draw();
}

/** 初始化侧边导航 */
export function setupLibrary(): void {
	get("toggleNav").append(icon(PanelLeft));
	get("closeNav").append(icon(X));
	get("sideGrip").onpointerdown = capture;
	get("sideGrip").onpointermove = drag;
	get("toggleNav").onclick = toggleNav;
	get("shade").onclick = closeNav;
	get("closeNav").onclick = closeNav;
	get("fold").onclick = toggleAll;
	get("categories").onclick = changeMode;
	list.onclick = selectLink;
	search.oninput = find;
	small.addEventListener("change", adjust);
	document.addEventListener("keydown", keyboard, true);
	adjust();
}
