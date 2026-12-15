import { createElement, type IconNode, Check, Copy, ExternalLink, Files, ArrowUp, ArrowDown, X, ArrowLeft,
	ChevronRight, WrapText, Maximize2, Search, ArrowUpRight } from "lucide";
import { parseLinkLocator } from "../shared/locator.js";
import { isRouteId, matchProvider, providerRoutes } from "../shared/provider.js";
import type { TDisplayEntry, TDisplayOrigin, TDisplayLine } from "../shared/replay.js";

const icons: Record<string, IconNode> = {
	Copy, ExternalLink, Files, ArrowUp, ArrowDown, X, ArrowLeft, ChevronRight, WrapText, Maximize2, Search,
};

/**
 * 获取页面模板中指定 ID 的必需元素
 * @param id 模板元素的唯一 ID
 */
export function get<T extends HTMLElement = HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error("模板缺少 " + id);
	return node as T;
}

/**
 * 创建带样式类和纯文本内容的 HTML 元素
 * @param tag 原生元素标签
 * @param className 样式类
 * @param label 可选的文本
 */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", label = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;

	// 日志和路径可能包含标签字符，按纯文本写入以免被当作 HTML 解析
	node.textContent = label;
	return node;
}

/**
 * 按统一的线宽绘制图标
 * @param shape Lucide 图标定义
 */
export function icon(shape: IconNode): SVGElement {
	return createElement(shape, { "aria-hidden": "true", "stroke-width": 1.8, width: 17, height: 17 });
}

/** 为模板中带图标标记的元素填入对应的 SVG 图标 */
export function setupIcons(): void {
	for (const tag of document.querySelectorAll<HTMLElement>("[data-i]")) {
		const shape = icons[tag.dataset.i ?? ""];
		if (shape) tag.append(icon(shape));
	}
}

/**
 * 将事件时间戳格式化为本地时间
 * @param ms 事件时间戳，单位为毫秒
 * @param date 是否同时展示日期
 * @returns 本地时间，如 `03:04:05`，带日期时如 `1月2日 03:04:05`，时间戳缺失时返回 `—`
 */
export function clock(ms?: number, date = false): string {
	if (ms === undefined) return "—";
	const d = new Date(ms);
	const prefix = date ? (d.getMonth() + 1) + "月" + d.getDate() + "日 " : "";
	return prefix + d.toLocaleTimeString("zh-CN", { hour12: false });
}

/**
 * 将事件耗时格式化为毫秒、秒或分秒组合
 * @param ms 事件耗时，单位为毫秒
 * @returns 格式化耗时，如 `250 ms`、`1.5 s`、`1m 5s`，耗时缺失时返回空字符串
 */
export function duration(ms?: number): string {
	if (ms === undefined) return "";

	// 不足一秒时显示毫秒，满一秒但不足一分钟时秒数保留一位小数
	if (ms < 1000) return ms + " ms";
	if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
	return Math.floor(ms / 60000) + "m " + Math.floor(ms % 60000 / 1000) + "s";
}

let timeout: number;

/** 清除上一次复制提示 */
function hideToast(): void {
	get("toast").hidden = true;
}

/**
 * 将文本复制到剪贴板并显示成功提示
 * @param value 允许展示的文本
 * @param message 成功提示
 */
async function copy(value: string, message: string): Promise<void> {
	const toast = get("toast");
	try {
		await navigator.clipboard.writeText(value);
		toast.replaceChildren(icon(Check), message);
	} catch {
		// 浏览器不允许写入剪贴板时提供手动复制入口
		window.prompt("请手动复制", value);
		return;
	}

	// 连续复制时从最近一次成功操作重新计算提示的停留时间
	window.clearTimeout(timeout);
	toast.hidden = false;
	timeout = window.setTimeout(hideToast, 1800);
}

/**
 * 按行高亮 JSON 文本并定位指定的消息内容块
 * @param text 格式化文本或保留转义的原行
 * @param block 需要定位的 message.content 数组下标，从 0 开始
 */
function highlight(text: string, block?: number): void {
	const code = get("code");
	const frag = document.createDocumentFragment();
	const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null/gi;
	let n = 0;
	let inMessage = false;
	let inContent = false;
	let index = -1;
	let focus: HTMLElement | undefined;
	for (const source of text.split("\n")) {
		const line = el("div", "json-line");

		// 两格缩进来自本地 JSON.stringify，按层级区分工具参数内嵌的其它 content 数组
		if (block !== undefined) {
			if (/^  \S/.test(source)) inMessage = source === '  "message": {';
			if (inMessage && /^    \S/.test(source)) inContent = source === '    "content": [';
			if (inContent && /^      [^\s}\]]/.test(source)) index++;
			if (inContent && index === block) {
				line.classList.add("focus-block");
				focus ??= line;
			}
		}
		const value = el("span", "json-value");
		let cursor = 0;

		// 将 JSON 词元和间隔文本分开插入，避免把记录内容解释为 HTML
		for (const match of source.matchAll(tokens)) {
			const token = match[0];
			const end = match.index + token.length;
			const color = token[0] !== '"' ? "literal" : source[end] === ":" ? "key" : "string";
			value.append(source.slice(cursor, match.index), el("span", color, token));
			cursor = end;
		}
		value.append(source.slice(cursor));
		line.append(el("span", "gutter", String(++n)), value);
		frag.append(line);
	}
	code.replaceChildren(frag);
	code.scrollTo(0, 0);

	// 有多个内容块时自动滚动到目标块，并在上方留出少量上下文
	if (focus && index > 0) code.scrollTop = focus.getBoundingClientRect().top - code.getBoundingClientRect().top - 50;
}

/** 是否以缩进格式显示当前记录 */
let pretty = true;

/** 当前已加载的完整展示记录 */
let current: TDisplayLine | undefined;

/** 当前选中的来源记录引用，正文可能还在读取中 */
let chosen: TDisplayLine | undefined;

/** 当前页签对应的来源文件路径 */
let path = "";

/** 当前可见且可复制的 JSON 文本 */
let rendered = "";

/** 当前来源记录读取请求的取消控制器 */
let retrieval: AbortController | undefined;

/**
 * 从当前快照异步读取单条来源记录的函数类型
 * @param file 快照中的来源文件短名，如 `A`、`S1`、`W1`
 * @param line 从 1 开始的行号或快照内记录序号
 * @param signal 取消本次读取的信号
 */
export type TReadRecord = (file: string, line: number, signal: AbortSignal) => Promise<TDisplayLine>;

/** 取消未完成的读取并清空来源记录面板 */
export function clearRecord(): void {
	retrieval?.abort();
	current = undefined;
	chosen = undefined;
	rendered = "";
	path = "";

	// 移除旧条目的关联说明、记录页签和内容，避免切换期间残留上一次选择
	get("relation").hidden = true;
	get("relation").replaceChildren();
	get("code").replaceChildren();
	get("sourceLine").textContent = "";
	get("records").replaceChildren();
	get("recordPicker").replaceChildren();
	get("recordPicker").hidden = true;
	get("inspectorTitle").textContent = "原始记录";
	get("format").textContent = "JSONL";
}

/**
 * 在刷新后的条目中查找上次选中的来源记录
 * @param file 默认来源
 * @param files 快照文件索引
 * @param item 重新渲染后的同一条目
 * @returns 匹配的记录，未曾选中或原记录已不存在时返回 undefined
 */
export function restoreRecord(file: TDisplayOrigin, files: Map<string, TDisplayOrigin>, item: TDisplayEntry): TDisplayLine | undefined {
	if (!chosen) return;

	// 文件短名可能在刷新后改变，需同时核对路径、行号、结构化位置和块号
	for (const record of item.lines) {
		if (files.get(record.source ?? file.label)?.path === path && record.line === chosen.line &&
			record.location === chosen.location && record.block === chosen.block) return record;
	}
}

/** 按选定格式渲染当前 JSON 记录和来源提示 */
function renderJson(): void {
	if (!current) return;
	get("pretty").setAttribute("aria-pressed", String(pretty));
	get("raw").setAttribute("aria-pressed", String(!pretty));

	// 遮盖或投影会改变原始内容，这类记录的未格式化视图标记为单行
	const projected = !!(current.projected || current.location);
	get("raw").textContent = current.masked || projected ? "单行" : "原文";
	const notice = get("notice");
	notice.hidden = !current.masked && !projected;
	notice.textContent = projected ? "当前为结构化投影，仅展示选取的字段" + (current.masked ? "，部分内容已遮盖" : "")
		: "部分字段已遮盖，可在本机原文件核对";

	// 仅在格式化视图中重排 JSON 和定位内容块，单行视图保留已有空白
	rendered = pretty ? JSON.stringify(JSON.parse(current.raw), null, 2) : current.raw;
	highlight(rendered, pretty ? current.block : undefined);
}

/**
 * 打开指定的来源记录页签并显示记录内容
 * @param button 被激活的记录页签
 * @param file 当前页签的实际来源
 * @param record 原始记录
 * @param reader 本机服务的按行读取入口，离线快照不传入
 * @param scroll 刷新后要恢复的垂直滚动位置，单位为像素
 */
async function openRecord(button: HTMLElement, file: TDisplayOrigin, record: TDisplayLine, reader?: TReadRecord, scroll?: number): Promise<void> {
	// 先取消旧请求，避免迟到的响应覆盖新页签
	retrieval?.abort();
	const request = new AbortController();
	retrieval = request;
	current = undefined;
	chosen = record;
	rendered = "";
	for (const tab of get("records").children) tab.setAttribute("aria-pressed", String(button === tab));

	// 只在页签超出可见范围时横向滚动
	const tabs = get("records");
	if (button.offsetLeft < tabs.scrollLeft) tabs.scrollLeft = button.offsetLeft;
	else if (button.offsetLeft + button.offsetWidth > tabs.scrollLeft + tabs.clientWidth) {
		tabs.scrollLeft = button.offsetLeft + button.offsetWidth - tabs.clientWidth;
	}

	// 同时兼容两种路径分隔符，分开展示目录和文件名
	path = file.path;
	const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
	get("directory").textContent = path.slice(0, split);
	get("filename").textContent = path.slice(split);
	get("filelabel").textContent = file.label;
	get("location").title = path;
	get("sourceLine").textContent = record.location || "L" + record.line;
	const projected = !!(record.projected || record.location);
	get("format").textContent = projected ? "投影" : "JSONL";
	get("inspectorTitle").textContent = projected ? "来源记录" : "原始记录";

	// 结构化位置和压缩文件无法按物理行在编辑器中直接打开
	const vscode = get<HTMLAnchorElement>("open");
	vscode.hidden = !!record.location || path.endsWith(".zst");
	if (vscode.hidden) vscode.removeAttribute("href");
	else vscode.href = "vscode://file/" + encodeURI(path.replaceAll("\\", "/").replace(/^\/+/, ""))
		.replaceAll("#", "%23").replaceAll("?", "%3F") + ":" + record.line;

	// 结构化记录使用字段位置，只有物理行才显示字节偏移
	const meta = get("meta");
	meta.replaceChildren(el("span", "line-no", record.location || "原文件 L" + record.line));
	if (record.block !== undefined) meta.append(el("span", "", "content[" + record.block + "]"));
	if (record.ordinal !== undefined) meta.append(el("span", "", "ordinal " + record.ordinal));
	if (!record.location) meta.append(el("span", "", "偏移 " + record.offset.toLocaleString("zh-CN") + " B"));
	meta.append(el("div", "grow"), el("span", "", "UTF-8"));

	// 读取期间禁用复制，避免将上一条记录的内容复制到剪贴板
	const copyButton = get<HTMLButtonElement>("copy");
	copyButton.disabled = true;
	get("raw").textContent = projected || record.masked ? "单行" : "原文";
	get("notice").hidden = true;
	const code = get("code");
	try {
		let data = record;

		// 离线快照已包含正文，在线查看时再按需读取对应的行
		if (reader) {
			code.replaceChildren(el("div", "empty", "正在读取来源记录…"));
			data = await reader(file.label, record.line, request.signal);
			if (request.signal.aborted) return;
		}

		// 同一行的多个条目共用正文，需沿用当前条目选中的块号
		current = data.projected ? data : { ...record, raw: data.raw, masked: data.masked };
		renderJson();
		if (scroll !== undefined) code.scrollTop = scroll;
		copyButton.disabled = false;
	} catch {
		if (request.signal.aborted) return;
		current = undefined;
		code.replaceChildren(el("div", "empty", "无法读取此记录，请刷新当前会话"));
	}
}

/**
 * 判断链接是否指向允许访问的应用内会话位置
 * @param href 待校验的应用内会话链接，如 `#/ued/sessions/claude~demo01?at=W1%3A12`
 */
function localLink(href: string): boolean {
	const [path, query, extra] = href.split("?");
	if (!path?.startsWith("#") || extra !== undefined) return false;

	// 只接受已注册的目录和单个会话标识，排除目录首页及更深的 API 路径
	const route = path.slice(1);
	const provider = matchProvider(route);
	if (!provider || !isRouteId(route.slice(providerRoutes[provider].path.length + 1))) return false;

	// 仅允许指定记录位置和物理分支，不接受其他参数
	for (const [field, value] of new URLSearchParams(query)) {
		if (field === "at" && parseLinkLocator(value)) continue;
		if (field === "branch" && isRouteId(value)) continue;
		return false;
	}
	return true;
}

/**
 * 展示当前条目的关联依据、证据缺口和跳转入口
 * @param item 当前条目
 */
function explain(item: TDisplayEntry): void {
	const box = get("relation");
	const gap = item.kind === "ued_gap";
	box.classList.toggle("gap", gap);
	box.replaceChildren();
	if (item.note) {
		const description = el("p");
		description.append(el("b", "", gap ? "证据缺口" : "为何关联"), item.note);
		box.append(description);
	}

	// 只为通过会话路由校验的地址创建链接，避免日志内容引导用户跳转到站外
	for (const link of item.links ?? []) {
		if (!localLink(link.href)) continue;
		const target = el("a", "", link.label);
		target.href = link.href;
		target.append(icon(ArrowUpRight));
		box.append(target);
	}
	box.hidden = !box.childElementCount;
}

/**
 * 为时间线条目创建来源记录页签并打开首选记录
 * @param item 左侧条目
 * @param file 当前组的默认来源
 * @param files 允许读取的全部快照来源
 * @param preferred 优先定位的来源记录
 * @param reader 动态获取当前快照原行
 * @param scroll 首次打开时恢复的滚动位置
 */
export function inspect(item: TDisplayEntry, file: TDisplayOrigin, files: Map<string, TDisplayOrigin>, preferred?: TDisplayLine, reader?: TReadRecord, scroll?: number): void {
	clearRecord();
	explain(item);
	const tabs = get("records");
	const menu = get<HTMLSelectElement>("recordPicker");

	// 证据较多、跨来源或涉及结构化位置时，额外提供下拉选择器
	const many = item.lines.length > 2 || !!item.lines[1] && (item.lines[1].source !== item.lines[0]?.source || !!item.lines[1].location);
	if (many) {
		menu.hidden = false;
		menu.add(new Option("全部 " + item.lines.length + " 条证据", ""));
	}
	let selected: HTMLButtonElement | undefined;

	// 按记录指定的来源解析文件，跳过当前快照中不存在的来源
	for (const record of item.lines) {
		const origin = files.get(record.source ?? file.label);
		if (!origin) continue;
		const button = el("button");
		const suffix = record.block === undefined ? "" : "[" + record.block + "]";
		const address = record.location || "L" + record.line + suffix;
		button.dataset.source = origin.label;
		button.append(record.label, el("span", "line-chip", (record.source ? origin.label + " · " : "") + address));
		button.title = origin.path + " · " + address + (suffix ? " · message.content" + suffix : "");
		if (many) menu.add(new Option(origin.label + " · " + address + "  " + record.label, String(tabs.childElementCount)));

		/** 打开当前页签对应的记录并保留时间线选择 */
		function switchRecord(): void {
			void openRecord(button, origin!, record, reader, scroll);

			// 刷新前的滚动位置只恢复一次，后续切换页签重新定位
			scroll = undefined;
		}
		button.onclick = switchRecord;
		tabs.append(button);
		if (record === preferred || !selected) selected = button;
	}

	// 没有可读取的来源时显示缺口说明
	get("detail").classList.toggle("missing", !selected);
	if (selected) selected.click();
	else {
		get("inspectorTitle").textContent = "来源记录";
		get("format").textContent = "缺口";
		get("code").replaceChildren(el("div", "empty", "没有可核对的来源记录"));
	}
}

/** 打开下拉列表所选的来源记录页签 */
function pickRecord(): void {
	const menu = get<HTMLSelectElement>("recordPicker");
	if (!menu.value) return;
	const button = get("records").children[Number(menu.value)];
	if (button instanceof HTMLButtonElement) button.click();
	menu.selectedIndex = 0;
}

/** 显示缩进后的可读视图 */
function prettify(): void {
	pretty = true;
	renderJson();
}

/** 切换到单行视图，展示原文、遮盖后的文本或结构化投影 */
function showRaw(): void {
	pretty = false;
	renderJson();
}

/** 切换长字符串的自动折行 */
function wrap(): void {
	get("wrap").setAttribute("aria-pressed", String(get("code").classList.toggle("wrapped")));
}

/** 复制完整的物理文件路径 */
function copyPath(): void {
	void copy(path, "已复制文件路径");
}

/** 复制当前页签和格式对应的 JSON */
function copyJson(): void {
	void copy(rendered, "已复制 JSON");
}

/** 绑定来源记录面板的页签选择、格式切换和复制操作 */
export function setupCode(): void {
	get("recordPicker").onchange = pickRecord;
	get("pretty").onclick = prettify;
	get("raw").onclick = showRaw;
	get("wrap").onclick = wrap;
	get("copyPath").onclick = copyPath;
	get("copy").onclick = copyJson;
}
