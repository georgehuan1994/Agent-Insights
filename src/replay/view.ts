import { createElement, type IconNode, Check, Copy, ExternalLink, Files, ArrowUp, ArrowDown, X, ArrowLeft,
	ChevronRight, WrapText, Maximize2, Search, ArrowUpRight } from "lucide";
import type { IEntry, IOrigin, IRecordLine } from "./model.js";

const icons: Record<string, IconNode> = {
	Copy, ExternalLink, Files, ArrowUp, ArrowDown, X, ArrowLeft, ChevronRight, WrapText, Maximize2, Search,
};

/**
 * 定位固定模板中的元素
 * @param id 模板元素的唯一 ID
 */
export function get<T extends HTMLElement = HTMLElement>(id: string): T {
	const node = document.getElementById(id);
	if (!node) throw new Error("模板缺少 " + id);
	return node as T;
}

/**
 * 纯文本节点构造器，日志和路径不参与 HTML 解析
 * @param tag 原生元素标签
 * @param className 样式类
 * @param label 可选的文本
 */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", label = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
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

/** 初始化模板图标 */
export function setupIcons(): void {
	for (const tag of document.querySelectorAll<HTMLElement>("[data-i]")) {
		const shape = icons[tag.dataset.i ?? ""];
		if (shape) tag.append(icon(shape));
	}
}

/**
 * 统一显示本地时间
 * @param ms 事件时间戳
 * @param date 是否同时展示日期
 */
export function clock(ms?: number, date = false): string {
	if (ms === undefined) return "—";
	const d = new Date(ms);
	const prefix = date ? (d.getMonth() + 1) + "月" + d.getDate() + "日 " : "";
	return prefix + d.toLocaleTimeString("zh-CN", { hour12: false });
}

/**
 * 保留短运行的毫秒值
 * @param ms 事件耗时
 */
export function duration(ms?: number): string {
	if (ms === undefined) return "";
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
 * 写入剪贴板，受限的本地浏览器可手动复制
 * @param value 允许展示的文本
 * @param message 成功提示
 */
async function copy(value: string, message: string): Promise<void> {
	const toast = get("toast");
	try {
		await navigator.clipboard.writeText(value);
		toast.replaceChildren(icon(Check), message);
	} catch {
		window.prompt("请手动复制", value);
		return;
	}
	window.clearTimeout(timeout);
	toast.hidden = false;
	timeout = window.setTimeout(hideToast, 1800);
}

/**
 * 从已通过解析的 JSON 切分词元，用文本节点隔离可执行内容
 * @param text 格式化文本或保留转义的原行
 * @param block 需要定位的 message.content 数组下标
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
	if (focus && index > 0) code.scrollTop = focus.getBoundingClientRect().top - code.getBoundingClientRect().top - 50;
}

let pretty = true;
let current: IRecordLine | undefined;
let chosen: IRecordLine | undefined;
let path = "";
let rendered = "";
let retrieval: AbortController | undefined;

/** 与当前会话快照绑定的异步原文请求 */
export type TReadRecord = (file: string, line: number, signal: AbortSignal) => Promise<IRecordLine>;

/** 切换会话时清空上一条可能仍在传输中的记录 */
export function clearRecord(): void {
	retrieval?.abort();
	current = undefined;
	chosen = undefined;
	rendered = "";
	path = "";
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
 * 用文件和结构位置恢复上次选择，避免跨文件重号或刷新后文件编号改变时串行
 * @param file 默认来源
 * @param files 快照文件索引
 * @param item 重新渲染后的同一条目
 */
export function restoreRecord(file: IOrigin, files: Map<string, IOrigin>, item: IEntry): IRecordLine | undefined {
	if (!chosen) return;
	for (const record of item.lines) {
		if (files.get(record.source ?? file.label)?.path === path && record.line === chosen.line &&
			record.location === chosen.location && record.block === chosen.block) return record;
	}
}

/** 原文视图保留行内原始空白，格式化视图仅用于阅读 */
function renderJson(): void {
	if (!current) return;
	get("pretty").setAttribute("aria-pressed", String(pretty));
	get("raw").setAttribute("aria-pressed", String(!pretty));
	const projected = !!(current.projected || current.location);
	get("raw").textContent = current.masked || projected ? "单行" : "原文";
	const notice = get("notice");
	notice.hidden = !current.masked && !projected;
	notice.textContent = projected ? "当前为结构化投影，仅展示选取的字段" + (current.masked ? "，部分内容已遮盖" : "")
		: "部分字段已遮盖，可在本机原文件核对";
	rendered = pretty ? JSON.stringify(JSON.parse(current.raw), null, 2) : current.raw;
	highlight(rendered, pretty ? current.block : undefined);
}

/**
 * 通过文件和序号请求证据，结构化来源只展示实际字段位置
 * @param button 被激活的记录页签
 * @param file 当前页签的实际来源
 * @param record 原始记录
 * @param reader 本机服务的按行读取入口，离线快照不传入
 * @param scroll 用户更新当前快照前的阅读位置
 */
async function openRecord(button: HTMLElement, file: IOrigin, record: IRecordLine, reader?: TReadRecord, scroll?: number): Promise<void> {
	retrieval?.abort();
	const request = new AbortController();
	retrieval = request;
	current = undefined;
	chosen = record;
	rendered = "";
	for (const tab of get("records").children) tab.setAttribute("aria-pressed", String(button === tab));
	const tabs = get("records");
	if (button.offsetLeft < tabs.scrollLeft) tabs.scrollLeft = button.offsetLeft;
	else if (button.offsetLeft + button.offsetWidth > tabs.scrollLeft + tabs.clientWidth) {
		tabs.scrollLeft = button.offsetLeft + button.offsetWidth - tabs.clientWidth;
	}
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
	const vscode = get<HTMLAnchorElement>("open");
	vscode.hidden = !!record.location || path.endsWith(".zst");
	if (vscode.hidden) vscode.removeAttribute("href");
	else vscode.href = "vscode://file/" + encodeURI(path.replaceAll("\\", "/").replace(/^\/+/, ""))
		.replaceAll("#", "%23").replaceAll("?", "%3F") + ":" + record.line;
	const meta = get("meta");
	meta.replaceChildren(el("span", "line-no", record.location || "原文件 L" + record.line));
	if (record.block !== undefined) meta.append(el("span", "", "content[" + record.block + "]"));
	if (record.ordinal !== undefined) meta.append(el("span", "", "ordinal " + record.ordinal));
	if (!record.location) meta.append(el("span", "", "偏移 " + record.offset.toLocaleString("zh-CN") + " B"));
	meta.append(el("div", "grow"), el("span", "", "UTF-8"));
	const copyButton = get<HTMLButtonElement>("copy");
	copyButton.disabled = true;
	get("raw").textContent = projected || record.masked ? "单行" : "原文";
	get("notice").hidden = true;
	const code = get("code");
	try {
		let data = record;
		if (reader) {
			code.replaceChildren(el("div", "empty", "正在读取来源记录…"));
			data = await reader(file.label, record.line, request.signal);
			if (request.signal.aborted) return;
		}
		current = { ...data, block: record.block, projected: projected || data.projected };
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
 * 应用内只接受固定目录、会话 ID 和可选的物理定位参数
 * @param href 关联视角入口
 */
function localLink(href: string): boolean {
	const [path, query, extra] = href.split("?");
	if (!path || !/^#\/(?:(?:ued|claude)\/)?sessions\/[\w~-]+$/.test(path) || extra !== undefined) return false;
	for (const [field, value] of new URLSearchParams(query)) {
		if (field === "at" && /^[a-z]+\d*:[1-9]\d*(?:\[\d+\])?$/i.test(value)) continue;
		if (field === "branch" && /^[\w~-]+$/.test(value)) continue;
		return false;
	}
	return true;
}

/**
 * 只允许应用内的会话与行定位链接，日志中的路径、协议和站外地址不可导航
 * @param item 当前条目
 */
function explain(item: IEntry): void {
	const box = get("relation");
	const gap = item.kind === "ued_gap";
	box.classList.toggle("gap", gap);
	box.replaceChildren();
	if (item.note) {
		const description = el("p");
		description.append(el("b", "", gap ? "证据缺口" : "为何关联"), item.note);
		box.append(description);
	}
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
 * 一条观察可以对应多个文件里的证据，按快照内的文件短名切换
 * @param item 左侧条目
 * @param file 当前组的默认来源
 * @param files 允许读取的全部快照来源
 * @param preferred 优先定位的来源记录
 * @param reader 动态获取当前快照原行
 * @param scroll 首次打开时恢复的滚动位置
 */
export function inspect(item: IEntry, file: IOrigin, files: Map<string, IOrigin>, preferred?: IRecordLine, reader?: TReadRecord, scroll?: number): void {
	clearRecord();
	explain(item);
	const tabs = get("records");
	const menu = get<HTMLSelectElement>("recordPicker");
	const many = item.lines.length > 2 || !!item.lines[1] && (item.lines[1].source !== item.lines[0]?.source || !!item.lines[1].location);
	if (many) {
		menu.hidden = false;
		menu.add(new Option("全部 " + item.lines.length + " 条证据", ""));
	}
	let selected: HTMLButtonElement | undefined;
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
		/** 保留左侧选择，只切换右侧对应行 */
		function switchRecord(): void {
			void openRecord(button, origin!, record, reader, scroll);
			scroll = undefined;
		}
		button.onclick = switchRecord;
		tabs.append(button);
		if (record === preferred || !selected) selected = button;
	}
	get("detail").classList.toggle("missing", !selected);
	if (selected) selected.click();
	else {
		get("inspectorTitle").textContent = "来源记录";
		get("format").textContent = "缺口";
		get("code").replaceChildren(el("div", "empty", "没有可核对的来源记录"));
	}
}

/** 长消息可能有数十个分块，允许直接从列表选中远端页签 */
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

/** 查看磁盘行或已标注的遮盖行 */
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

/** 绑定右侧工具栏 */
export function setupCode(): void {
	get("recordPicker").onchange = pickRecord;
	get("pretty").onclick = prettify;
	get("raw").onclick = showRaw;
	get("wrap").onclick = wrap;
	get("copyPath").onclick = copyPath;
	get("copy").onclick = copyJson;
}
