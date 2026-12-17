import { Activity, Archive, CalendarClock, ChevronRight, Folder, FolderOpen, GitBranch, MessageSquare, Network, PanelLeft,
	ChevronsDownUp, ChevronsUpDown, PanelsTopLeft, X } from "lucide";
import { el, get, icon } from "../../replay/view.js";
import type { TDirectory, TSessionRow } from "../protocol.js";
import type { TProvider } from "../../shared/provider.js";
import { providers } from "./providers.js";

/** 侧栏的会话分类，agents 在宿主目录中对应窗口 */
type TMode = "normal" | "archive" | "agents";

const search = get<HTMLInputElement>("findSession");
const list = get("list");
const diagnostics = get<HTMLAnchorElement>("uedDiagnostics");
const small = matchMedia("(max-width: 1100px)");
const folded = new Set<string>();
const searchFolded = new Set<string>();
let mode: TMode = "normal";
let items: TSessionRow[] = [];
let active = "";
let prefix = "#" + providers.codex.path + "/";
let host = false;
let groups = new Map<string, TSessionRow[]>();

/**
 * 确定一条目录记录所属的侧栏分类
 * @param item 会话元数据
 */
function category(item: TSessionRow): TMode {
	// 子代理和宿主窗口单独归类，只有原生会话区分归档状态
	return item.child ? "agents" : !host && item.archived ? "archive" : "normal";
}

/**
 * 根据工作目录或宿主窗口的启动时间生成侧栏分组键
 * @param item 会话或窗口目录项
 * @returns 归一化后的分组键，带盘符的路径如 `d:\projects\demo`，窗口启动时间如 `20260102T030405`
 */
function pathKey(item: TSessionRow): string {
	// 去掉末尾的目录分隔符，仅对带盘符的路径忽略大小写
	const path = item.cwd.replace(/[\\/]+$/, "");
	return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
}

/**
 * 将会话的最后活动时间格式化为列表中的短文本
 * @param ms 最后活动时间的毫秒时间戳
 */
function when(ms: number): string {
	if (!ms) return "";
	const now = new Date();
	const then = new Date(ms);

	// 今天只显示时分，同年其他日期省略年份，跨年时显示完整日期
	if (now.toDateString() === then.toDateString()) return then.toTimeString().slice(0, 5);
	if (now.getFullYear() !== then.getFullYear()) return then.toLocaleDateString("zh-CN");
	return then.getMonth() + 1 + "/" + then.getDate();
}

/**
 * 返回原生会话的可见来源标签，宿主列表沿用原有的会话和窗口标题
 * @param row 当前产品的目录项
 */
function clientLabel(row: TSessionRow): string {
	if (host) return "";
	return "client" in row && row.client ? row.client : "来源未知";
}

/**
 * 创建侧栏中的单条会话链接
 * @param row 一条逻辑会话
 */
function session(row: TSessionRow): HTMLAnchorElement {
	// 使用原生链接保留浏览器的前进、后退和新标签页打开行为
	const link = el("a", "session");
	link.href = prefix + row.id;
	link.dataset.id = row.id;
	link.setAttribute("aria-current", row.id === active ? "page" : "false");

	// 悬浮提示保留完整路径、活动时间和分支数量，并说明原生会话的记录来源
	const client = clientLabel(row);
	const details = [row.name, row.cwd, row.id, new Date(row.updated).toLocaleString("zh-CN")];
	if (client) details.push(client);
	if (row.archived) details.push("已归档");
	if (row.branches.length > 1) details.push(row.branches.length + " 个物理分支");
	link.title = details.join("\n");

	// 用主图标区分入口类型，并为归档子项和多分支会话追加标记
	const symbol = row.child ? host ? PanelsTopLeft : Network : row.archived ? Archive : MessageSquare;
	link.append(icon(symbol), el("span", "session-name", row.name));
	if (row.archived && row.child) link.append(icon(Archive));
	if (row.branches.length > 1) link.append(icon(GitBranch));

	// 原生会话将来源和时间放在标题下方，给较长的客户端名留出空间
	const time = el("time", "", row.branches.length ? when(row.updated) : "无文件");
	if (client) {
		const meta = el("span", "session-meta");
		const badge = el("span", "session-client", client);
		badge.setAttribute("aria-label", "会话来源 " + client);
		meta.append(badge, time);
		link.append(meta);
	} else link.append(time);
	return link;
}

/** 根据分组的展开状态更新批量折叠按钮 */
function updateFold(): void {
	let opened = false;
	for (const key of groups.keys()) if (!folded.has(key)) opened = true;
	const button = get<HTMLButtonElement>("fold");

	// 搜索结果有独立的展开状态，搜索期间禁用批量折叠
	button.disabled = !!search.value.trim() || !groups.size;
	button.title = opened ? "折叠所有目录" : "展开所有目录";
	button.setAttribute("aria-label", button.title);
	button.replaceChildren(icon(opened ? ChevronsDownUp : ChevronsUpDown));
}

/**
 * 创建可折叠的工作目录分组及其会话列表
 * @param path 归一化的分组键，如 `d:\projects\demo`
 * @param rows 当前筛选条件下的子项
 */
function folder(path: string, rows: TSessionRow[]): HTMLElement {
	// 将搜索期间的折叠操作与正常浏览时的状态分开保存
	const state = search.value.trim() ? searchFolded : folded;
	const expanded = !state.has(path);
	const block = el("div", "workspace");
	const heading = el("button", "folder");

	// 窗口按启动时间分组，日期只在显示时格式化，搜索和悬浮提示仍保留原始目录名
	const cwd = rows[0]?.cwd || "未记录工作目录";
	const windows = host && mode === "agents";
	const name = windows ? cwd.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3 $4:$5:$6")
		: cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd;
	heading.title = cwd;
	heading.setAttribute("aria-expanded", String(expanded));
	heading.append(icon(ChevronRight), icon(windows ? CalendarClock : expanded ? FolderOpen : Folder),
		el("span", "folder-name", name), el("span", "folder-total", String(rows.length)));
	block.append(heading);
	if (expanded) for (const row of rows) block.append(session(row));

	/** 切换当前工作目录的展开状态 */
	function toggle(): void {
		if (expanded) state.add(path);
		else state.delete(path);

		// 只重建当前分组，将焦点交还新按钮并保持列表滚动位置
		const replacement = folder(path, rows);
		block.replaceWith(replacement);
		replacement.querySelector("button")?.focus({ preventScroll: true });
		updateFold();
	}
	heading.onclick = toggle;
	return block;
}

/** 根据当前分类和搜索条件重绘会话目录 */
function draw(): void {
	const q = search.value.trim().toLowerCase();
	groups = new Map();
	let total = 0;

	// 先筛选分类和关键词，再按工作目录分组，保留各组在目录中首次出现的顺序
	for (const item of items) {
		if (category(item) !== mode) continue;
		if (q && !(item.name + " " + item.id + " " + item.cwd + " " + clientLabel(item)).toLowerCase().includes(q)) continue;
		const key = pathKey(item);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key)!.push(item);
		total++;
	}

	// 更新匹配数量和分类按钮的选中状态
	get("total").textContent = String(total);
	for (const button of get("categories").querySelectorAll("button")) {
		button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
	}

	// 诊断目录中的窗口按启动时间分组，宿主会话和独立文件追踪沿用工作目录分组
	const fragment = document.createDocumentFragment();
	for (const [path, rows] of groups) fragment.append(folder(path, rows));
	const windows = host && mode === "agents";
	list.setAttribute("aria-label", windows ? "按启动时间分组的窗口日志" : "按工作目录分组的会话");
	const kind = windows ? "窗口日志" : host ? "宿主会话或文件追踪" : "会话";
	if (!total) fragment.append(el("div", "empty", (q ? "未找到匹配的" : "暂无") + kind));
	list.replaceChildren(fragment);
	updateFold();
}

/** 批量展开或折叠当前分类的工作目录 */
function toggleAll(): void {
	// 只要仍有展开的目录就全部折叠，全部折叠时才执行展开
	let open = true;
	for (const key of groups.keys()) if (!folded.has(key)) open = false;
	for (const key of groups.keys()) {
		if (open) folded.delete(key);
		else folded.add(key);
	}
	draw();
}

/**
 * 设置会话侧栏的可见状态
 * @param open 是否显示目录
 */
function show(open: boolean): void {
	document.body.classList.toggle("nav-open", open);
	get("toggleNav").setAttribute("aria-expanded", String(open));

	// 只有窄屏下打开抽屉时才显示覆盖回放区的遮罩
	get("shade").hidden = !small.matches || !open;
}

/** 根据屏幕宽度展开或收起侧栏 */
function adjust(): void { show(!small.matches); }

/** 切换会话侧栏的显示状态 */
function toggleNav(): void { show(!document.body.classList.contains("nav-open")); }

/** 隐藏会话列表 */
function closeNav(): void { show(false); }

/**
 * 在窄屏上打开会话或诊断入口时收起侧栏
 * @param event 会话列表的点击事件
 */
function selectLink(event: MouseEvent): void {
	// 重选同一会话或诊断目录为空时不会触发条目定位，普通点击时直接收起抽屉
	if (small.matches && !event.ctrlKey && !event.metaKey && !event.shiftKey
		&& event.target instanceof Element && event.target.closest("a.session, #uedDiagnostics")) closeNav();
}

/**
 * 在侧栏中标记当前选中的会话
 * @param row 目标会话
 * @param reveal 是否滚入视口
 */
export function mark(row: TSessionRow, reveal: boolean): void {
	active = row.id;
	if (reveal) {
		// 直接定位时清除筛选并展开目标目录，确保链接可滚入视口
		mode = category(row);
		folded.delete(pathKey(row));
		search.value = "";
		draw();
		list.querySelector("[aria-current=page]")?.scrollIntoView({ block: "nearest" });
	} else {
		// 普通选择只更新高亮，保留用户当前的筛选和折叠状态
		for (const link of list.querySelectorAll<HTMLAnchorElement>("a")) {
			link.setAttribute("aria-current", String(link.dataset.id === active ? "page" : "false"));
		}
	}
	if (small.matches) closeNav();
}

/**
 * 用最新目录更新侧栏列表和索引状态提示
 * @param data 最新目录
 */
export function updateDirectory(data: TDirectory): void {
	get("degraded").hidden = !data.degraded;

	// 替换列表节点后恢复原滚动位置，沿用已有的目录折叠状态
	const offset = list.scrollTop;
	items = data.items;
	draw();
	list.scrollTop = offset;
}

/**
 * 切换侧栏显示的会话分类
 * @param event 分类按钮的点击事件
 */
function changeMode(event: Event): void {
	if (!(event.target instanceof Element)) return;
	const value = event.target.closest("button")?.dataset.mode;
	if (value !== "normal" && value !== "archive" && value !== "agents") return;

	// 切换分类后从顶部展示完整列表
	mode = value;
	search.value = "";
	list.scrollTop = 0;
	draw();
}

/**
 * 为侧栏分隔条捕获开始拖动的指针
 * @param event 分隔条上的指针按下事件
 */
function capture(event: PointerEvent): void {
	get("sideGrip").setPointerCapture(event.pointerId);
}

/**
 * 设置侧栏宽度并限制其取值范围
 * @param px 目标宽度，单位为像素
 */
function setWidth(px: number): void {
	// 侧栏宽度限制在 220 到 430 像素之间，尽量为回放双栏预留 790 像素
	document.body.style.setProperty("--library", Math.max(220, Math.min(430, innerWidth - 790, px)) + "px");
}

/**
 * 拖动分隔条时按指针位置调整侧栏宽度
 * @param event 分隔条上的指针移动事件
 */
function drag(event: PointerEvent): void {
	if (get("sideGrip").hasPointerCapture(event.pointerId)) setWidth(event.clientX);
}

/**
 * 处理关闭侧栏和调整宽度的快捷键
 * @param event 键盘按下事件
 */
function keyboard(event: KeyboardEvent): void {
	// Escape 只关闭窄屏上已展开的抽屉
	if (event.key === "Escape" && small.matches && document.body.classList.contains("nav-open")) {
		event.preventDefault();
		closeNav();
	}

	// 聚焦分隔条时，左右方向键每次调整 12 像素
	if (event.target === get("sideGrip") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
		event.preventDefault();
		setWidth(get("explorer").offsetWidth + (event.key === "ArrowLeft" ? -12 : 12));
	}
}

/** 按输入内容筛选会话并展开匹配的目录 */
function find(): void {
	searchFolded.clear();
	draw();
	list.scrollTop = 0;
}

/**
 * 将侧栏切换到指定产品的会话目录
 * @param provider 当前内置来源
 */
export function switchLibrary(provider: TProvider): void {
	const info = providers[provider];
	host = info.role === "host";
	prefix = "#" + info.path + "/";

	// 清除上一个产品的选中项、筛选条件和折叠状态
	active = "";
	items = [];
	search.value = "";
	mode = host ? "agents" : "normal";
	folded.clear();
	searchFolded.clear();

	// 诊断入口始终可用，即使没有原生会话也能检查独立窗口和文件追踪
	diagnostics.setAttribute("aria-current", host ? "page" : "false");
	get("libraryTitle").textContent = host ? info.name : "会话列表";
	get("explorer").setAttribute("aria-label", info.name + (host ? "目录" : " 会话目录"));
	search.placeholder = host ? "搜索名称、目录或 ID" : "名称、来源、目录或 ID";
	search.setAttribute("aria-label", host ? "搜索宿主会话、窗口、目录或 ID" : "搜索会话名称、来源、工作目录或线程 ID");

	// 让窗口日志排在宿主会话之前，切回原生目录时恢复子代理位置和键盘导航顺序
	const categories = get("categories");
	const agents = categories.querySelector<HTMLButtonElement>('[data-mode="agents"]')!;
	categories.setAttribute("aria-label", host ? "诊断类别" : "会话类别");
	categories.querySelector<HTMLButtonElement>('[data-mode="normal"]')!.textContent = host ? "宿主会话" : "会话";
	categories.querySelector<HTMLButtonElement>('[data-mode="archive"]')!.hidden = provider !== "codex";
	agents.textContent = host ? "窗口日志" : "子代理";
	if (host) categories.prepend(agents);
	else categories.append(agents);

	// 切换目录时先移除上一个来源的降级提示
	get("degraded").textContent = host ? "部分宿主来源暂不可用，仅列出可读取的记录" : "索引暂不可用，按本地文件列出";
	get("degraded").hidden = true;
	draw();
}

/** 初始化侧栏控件并绑定导航、搜索和尺寸调整事件 */
export function setupLibrary(): void {
	// 使用普通链接，允许用户直接在新标签页打开诊断首页
	diagnostics.href = "#" + providers.ued.path;
	diagnostics.append(icon(Activity), providers.ued.name, icon(ChevronRight));
	get("toggleNav").append(icon(PanelLeft));
	get("closeNav").append(icon(X));
	get("sideGrip").onpointerdown = capture;
	get("sideGrip").onpointermove = drag;
	get("toggleNav").onclick = toggleNav;
	get("shade").onclick = closeNav;
	get("closeNav").onclick = closeNav;
	get("fold").onclick = toggleAll;
	get("categories").onclick = changeMode;
	get("explorer").onclick = selectLink;
	search.oninput = find;
	small.addEventListener("change", adjust);
	document.addEventListener("keydown", keyboard, true);
	adjust();
}
