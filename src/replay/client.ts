import { ChevronDown, ChevronRight, FileJson2, GitBranch, Minimize2, Maximize2 } from "lucide";
import type { Entry, Origin, Replay, Round } from "./model.js";
import { group, groups, tile } from "./stream.js";
import { clearRecord, clock, el, get, icon, inspect, setupCode, setupIcons, type ReadRecord } from "./view.js";

interface Selection {
	/** 选中的可见条目 */
	item: Entry;
	/** 事件来源 */
	file: Origin;
	/** 对应的时间线节点 */
	node: HTMLElement;
	/** 根据检索命中的候选行 */
	line?: number;
}

export interface ReplayReader {
	/** 从选定快照获取一条原始记录 */
	record: ReadRecord;
	/** 由解析线程检索正文和工具返回 */
	search(term: string, signal: AbortSignal): Promise<Record<string, number>>;
}

let replay: Replay;
let reader: ReplayReader | undefined;
let lookup: AbortController | undefined;
let hits: Record<string, number> | undefined;
let codeScroll: number | undefined;
const files = new Map<string, Origin>();
const children = new Map<string, Origin>();
const stream = get("stream");
const query = get<HTMLInputElement>("query");
const picker = get<HTMLDialogElement>("picker");
const visible = new Map<string, Selection>();
const mobile = matchMedia("(max-width: 760px)");
let agent = "";
let filter = 0;
let selected = "";
let active: Round[] = [];
let keys: string[] = [];
let searchTimer: number;
let width = stream.clientWidth;
let anchor: HTMLElement | undefined;
let anchorY = 0;

/** 记住视口顶部附近的实际条目，按行而非整页滚动百分比保持阅读位置 */
function rememberView(): void {
	if (!width || width !== stream.clientWidth) return;
	const box = stream.getBoundingClientRect();
	const point = document.elementFromPoint(box.left + box.width / 2, box.top + 80);
	const row = point?.closest<HTMLElement>(".entry");
	anchor = row ?? visible.get(selected)?.node;
	if (anchor) anchorY = anchor.offsetTop - stream.scrollTop;
}

/** 侧栏拖动、窗口缩放或从全屏返回后恢复原行 */
function keepView(): void {
	if (!stream.clientWidth) return;
	width = stream.clientWidth;
	if (anchor && stream.contains(anchor)) stream.scrollTop = anchor.offsetTop - anchorY;
	rememberView();
}
interface ReturnPoint {
	/** 主分支选中的记录 */
	key: string;
	/** 聊天区滚动位置 */
	scroll: number;
	/** 已选的类别 */
	filter: number;
	/** 检索条件 */
	query: string;
}
let previous: ReturnPoint | undefined;

/** 关闭窄屏原始记录面板 */
function dismiss(): void {
	document.body.classList.remove("reading");
}

/**
 * 更新当前选择并保持左右两栏分别滚动
 * @param key 文件与行号组成的键
 * @param scroll 选中条目时是否移动时间线
 * @param open 窄屏下是否立即显示右侧
 */
function select(key: string, scroll = false, open = true): void {
	const selection = visible.get(key);
	if (!selection) return;
	visible.get(selected)?.node.setAttribute("aria-pressed", "false");
	selected = key;
	const { node, item, file, line } = selection;
	node.setAttribute("aria-pressed", "true");
	if (scroll) {
		const frame = stream.getBoundingClientRect();
		const bounds = node.getBoundingClientRect();
		if (bounds.top < frame.top || bounds.bottom > frame.bottom) {
			stream.scrollTop += bounds.top - frame.top - Math.min(frame.height / 4, 110);
		}
	}
	get("position").textContent = (keys.indexOf(key) + 1) + " / " + keys.length;
	get<HTMLButtonElement>("prev").disabled = key === keys[0];
	get<HTMLButtonElement>("next").disabled = key === keys.at(-1);
	inspect(item, file, line, reader?.record, codeScroll);
	codeScroll = undefined;
	if (open && mobile.matches) document.body.classList.add("reading");
}

/**
 * 移动到筛选后的相邻项
 * @param step 向前或向后的偏移
 */
function move(step: number): void {
	const key = keys[keys.indexOf(selected) + step];
	if (key) select(key, true);
}

/** 上一条可见记录 */
function prev(): void { move(-1); }
/** 下一条可见记录 */
function next(): void { move(1); }

/**
 * 查找用户输入或其它可阅读的轮次起点
 * @param round 目标轮次
 */
function firstMessage(round: Round): Entry | undefined {
	for (const item of round.entries) if (item.kind === "UserMessage") return item;
	return replay.provider === "claude" ? round.entries[0] : round.entries[1] ?? round.entries[0];
}

/**
 * 选取最后一轮完整对话，方便先查看已经落盘的执行结果
 * @param rounds 当前分支的所有轮次
 */
function landing(rounds: Round[]): Round | undefined {
	for (const round of rounds.toReversed()) {
		if (round.entries.at(-1)?.kind === "task_complete") return round;
	}
	return rounds.at(-1);
}

/**
 * 行号优先匹配，普通词同时检索显示文本与关联的原行
 * @param item 时间线条目
 * @param source 当前文件标记
 * @param term 小写查询
 */
function matchLine(item: Entry, source: string, term: string): number | undefined {
	if (reader && term) return hits?.[item.key];
	const locator = /^(?:([a-z]+\d*)\s*[:：]\s*l?|l)(\d+)$/i.exec(term);
	for (const line of item.lines) {
		if (locator) {
			if ((!locator[1] || source.toLowerCase() === locator[1]) && Number(locator[2]) === line.line) return line.line;
		} else if (!term || item.title.toLowerCase().includes(term) || line.raw.toLowerCase().includes(term)) {
			return line.line;
		}
	}
	return undefined;
}

/**
 * 保留真实行号和原始物理次序，重建本次检索命中的时间线
 * @param desired 优先选择的条目
 * @param align 是否把对应轮次的开头移到视口顶部
 */
function render(desired = "", align = false): void {
	const term = query.value.trim().toLowerCase();
	const frag = document.createDocumentFragment();
	const counts = [0, 0, 0, 0];
	const numbers = new Map<string, number>();
	visible.clear();
	active = [];
	for (const round of replay.rounds) {
		const file = files.get(round.source);
		if (!file || (agent ? file.label !== agent : file.agent)) continue;
		active.push(round);
		let divider = replay.provider === "claude";
		for (const item of round.entries) {
			const type = group(item);
			const line = matchLine(item, file.label, term);
			if (line === undefined) continue;
			counts[0]!++;
			counts[type]!++;
			if (filter && filter !== type) continue;
			// Claude Code 的轮次由消息分组得到，分隔线本身没有可供点击的原始行
			if (divider) {
				const header = el("div", "task_started claude-round");
				header.append(el("b", "", "第 " + active.length + " 轮"), el("span", "", "按输入分组"),
					el("time", "", clock(round.entries[0]?.time, true)));
				frag.append(header);
				divider = false;
			}
			const child = item.peer ? children.get(item.peer)?.label : undefined;
			const node = tile(item, round, active.length, child);
			numbers.set(item.key, active.length);
			visible.set(item.key, { item, file, node, line });
			frag.append(node);
		}
	}
	keys = [...visible.keys()];
	get("filters").replaceChildren();
	for (const [value, name] of groups.entries()) {
		const button = el("button", "", name);
		button.append(el("span", "count", String(counts[value])));
		button.setAttribute("aria-pressed", String(value === filter));
		button.dataset.tab = String(value);
		get("filters").append(button);
	}
	get("context").textContent = agent ? files.get(agent)?.agent?.split("/").at(-1) || agent : replay.standaloneAgent ? "子代理回放" : "会话回放";
	get("back").hidden = !agent;
	get("rounds").replaceChildren(active.length + " 轮", icon(ChevronDown));
	get("noRecord").hidden = !!keys.length;
	get("detail").hidden = !keys.length;
	if (!keys.length) {
		clearRecord();
		frag.append(el("div", "empty", "未找到匹配项，试试其他行号或关键词"));
		get("position").textContent = "0 / 0";
		get<HTMLButtonElement>("prev").disabled = get<HTMLButtonElement>("next").disabled = true;
	}
	stream.replaceChildren(frag);
	stream.scrollTop = 0;
	const target = visible.has(desired) ? desired : keys[0];
	if (!target) return;
	// 清空检索时保留当前条目的结果页签，方便回到完整时间线查看相邻行
	const match = visible.get(target);
	if (match && desired === selected && target === desired) {
		const lastLine = Number(get("sourceLine").textContent?.slice(1));
		if (lastLine) match.line = lastLine;
	}
	select(target, false, false);
	if (align) {
		const start = active[(numbers.get(target) ?? 1) - 1]?.entries[0];
		const block = start ? visible.get(start.key) : undefined;
		if (block) {
			const header = block.node.previousElementSibling;
			stream.scrollTop = (header instanceof HTMLElement && header.classList.contains("claude-round")
				? header : block.node).offsetTop - 6;
		}
	} else if (target !== keys[0]) {
		const row = visible.get(target);
		if (row) stream.scrollTop = row.node.offsetTop - 60;
	}
	rememberView();
}

/**
 * 线上搜索由解析 Worker 查找隐藏在工具返回中的匹配行
 * @param desired 来自更新前的选择
 * @param top 来自更新前的滚动位置
 */
async function showResults(desired = "", top?: number): Promise<void> {
	lookup?.abort();
	const request = new AbortController();
	lookup = request;
	const term = query.value.trim();
	hits = undefined;
	try {
		if (reader && term) {
			const result = await reader.search(term, request.signal);
			if (request.signal.aborted) return;
			hits = result;
		}
		render(desired);
		if (top !== undefined) stream.scrollTop = top;
	} catch {
		if (request.signal.aborted) return;
		keys = [];
		visible.clear();
		clearRecord();
		get<HTMLButtonElement>("prev").disabled = get<HTMLButtonElement>("next").disabled = true;
		get("position").textContent = "0 / 0";
		stream.replaceChildren(el("div", "empty", "无法检索当前快照，请刷新后重试"));
		get("detail").hidden = true;
	}
}

/**
 * 在主分支或子线程间切换，定位到指定轮次
 * @param label 文件标记
 * @param round 目标轮次
 */
function jump(label: string, round?: Round): void {
	window.clearTimeout(searchTimer);
	lookup?.abort();
	if (!agent) previous = { key: selected, scroll: stream.scrollTop, filter, query: query.value };
	const origin = files.get(label);
	agent = origin?.agent ? label : "";
	filter = 0;
	query.value = "";
	dismiss();
	render(round ? firstMessage(round)?.key : "", true);
}

/** 回到进入子线程时的检索条件和阅读位置 */
function back(): void {
	window.clearTimeout(searchTimer);
	agent = "";
	filter = previous?.filter ?? 0;
	query.value = previous?.query ?? "";
	void showResults(previous?.key, previous?.scroll ?? 0);
}

/**
 * 根据时间线中的按钮或条目导航
 * @param event 鼠标或键盘激活事件
 */
function choose(event: Event): void {
	const target = event.target;
	if (!(target instanceof Element)) return;
	const key = target.closest<HTMLElement>("[data-key]")?.dataset.key;
	const child = target.closest<HTMLElement>("[data-child]")?.dataset.child;
	if (child) {
		jump(child);
	} else if (key) select(key);
}

/**
 * 切换可见记录类型
 * @param event 点击的筛选页签
 */
function changeFilter(event: Event): void {
	const target = event.target;
	if (!(target instanceof Element)) return;
	const value = target.closest<HTMLElement>("[data-tab]")?.dataset.tab;
	if (value !== undefined && Number(value) !== filter) {
		filter = Number(value);
		void showResults(selected);
	}
}

/** 应用当前搜索词 */
function applyQuery(): void { void showResults(query.value ? "" : selected); }
/** 避免连续输入时反复渲染长消息 */
function search(): void {
	lookup?.abort();
	window.clearTimeout(searchTimer);
	searchTimer = window.setTimeout(applyQuery, 140);
}

/** 关闭文件和轮次列表 */
function closePicker(): void { picker.close(); }

/**
 * 生成带有来源摘要的跳转按钮
 * @param label 本地导航标记
 * @param title 路径或会话摘要
 * @param subtitle 范围和时间
 * @param file 目标文件
 * @param round 目标轮次
 */
function option(label: string, title: string, subtitle: string, file: Origin, round?: Round): void {
	const button = el("button", "option");
	const details = el("div");
	details.append(el("strong", "", title), el("small", "", subtitle));
	button.append(el("span", "filetag", label), details, icon(ChevronRight));
	button.disabled = !round;
	/** 按来源定位轮次 */
	function follow(): void {
		closePicker();
		jump(file.label, round);
	}
	button.onclick = follow;
	get("choices").append(button);
}

/** 列出当前分支的所有轮次，可跨筛选跳转 */
function showRounds(): void {
	get("pickerTitle").textContent = "跳转轮次";
	get("choices").replaceChildren();
	for (const [n, round] of active.entries()) {
		const file = files.get(round.source);
		if (!file) continue;
		const first = firstMessage(round);
		const title = first?.text.replace(/\[https?:\/\/.*?\]\(https?:\/\/.*?\)/g, "").trim() || first?.title || "执行记录";
		option(String(n + 1).padStart(2, "0"), title.slice(0, 130),
			clock(round.entries[0]?.time, true) + " · 文件 " + file.label + " · " + round.entries.length + " 项", file, round);
	}
	picker.showModal();
}

/** 浏览实际物理路径，标明主分支和子代理使用的范围 */
function showSources(): void {
	get("pickerTitle").textContent = "来源文件 · " + (replay.provider === "claude" ? "Claude Code " : "Codex ") + replay.version;
	const choices = get("choices");
	choices.replaceChildren();
	for (const child of [false, true]) {
		if (child && !children.size) continue;
		const subagent = child || replay.standaloneAgent;
		const header = el("h3", "", subagent ? "子代理" : "主会话");
		header.prepend(icon(subagent ? GitBranch : FileJson2));
		choices.append(header);
		for (const file of replay.files) {
			if (Boolean(file.agent) !== child) continue;
			const scope = (file.agent || (replay.standaloneAgent ? "独立查看" : "主分支")) + " · L" + file.first + "–" + file.last;
			let first: Round | undefined;
			for (const round of replay.rounds) if (round.source === file.label) { first = round; break; }
			option(file.label, file.path, scope, file, first);
		}
	}
	picker.showModal();
}

/** 桌面宽屏查看长参数或输出 */
function expand(): void {
	const wide = document.body.classList.toggle("wide");
	get("expand").replaceChildren(icon(wide ? Minimize2 : Maximize2));
}

/**
 * 将分栏限制在两侧均可阅读的范围
 * @param ratio 左栏宽度百分比
 */
function resize(ratio: number): void {
	const min = Math.min(48, 37500 / get("panes").clientWidth);
	document.body.style.setProperty("--split", Math.min(100 - min, Math.max(min, ratio)) + "%");
}

/**
 * 捕获手柄上的拖动
 * @param event 指针按下事件
 */
function beginResize(event: PointerEvent): void {
	get("resize").setPointerCapture(event.pointerId);
}

/**
 * 只有捕获拖动时才改变宽度
 * @param event 移动位置
 */
function drag(event: PointerEvent): void {
	const main = get("panes").getBoundingClientRect();
	if (get("resize").hasPointerCapture(event.pointerId)) resize((event.clientX - main.left) * 100 / main.width);
}

/**
 * 在保留输入框和原生按钮行为的同时支持连续查阅
 * @param event 键盘操作
 */
function shortcuts(event: KeyboardEvent): void {
	if (event.ctrlKey || event.metaKey || event.altKey || picker.open || get("panes").hidden || event.defaultPrevented) return;
	if (event.target === query) {
		if (event.key === "Escape") {
			query.value = "";
			query.blur();
			search();
		}
		return;
	}
	if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
	if (event.key === "Escape") {
		if (document.body.classList.contains("wide")) expand();
		else dismiss();
	} else if (event.key === "/") {
		event.preventDefault();
		dismiss();
		if (document.body.classList.contains("wide")) expand();
		query.focus();
	} else if (event.target === get("resize") && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
		resize(get("conversation").clientWidth * 100 / get("panes").clientWidth + (event.key === "ArrowLeft" ? -3 : 3));
	} else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
		event.preventDefault();
		move(event.key === "ArrowUp" ? -1 : 1);
	} else if (event.target instanceof HTMLElement && event.target.dataset.key && ["Enter", " "].includes(event.key)) {
		event.preventDefault();
		choose(event);
	}
}

/** 释放原文、检索和旧条目的引用，防止上一会话的网络响应覆盖新会话 */
export function resetReplay(): void {
	window.clearTimeout(searchTimer);
	lookup?.abort();
	clearRecord();
	dismiss();
	if (document.body.classList.contains("wide")) expand();
	if (picker.open) closePicker();
	previous = undefined;
	active = [];
	keys = [];
	anchor = undefined;
	reader = undefined;
	agent = "";
	filter = 0;
	selected = "";
	query.value = "";
	hits = undefined;
	codeScroll = undefined;
	visible.clear();
	stream.replaceChildren();
}

/**
 * 由离线入口或在线目录安装同一个回放模型
 * @param data 当前分支的时间线
 * @param name 会话名称
 * @param remote 在线版的原文和检索入口
 * @param preserve 更新同一分支时保留选择和阅读位置
 * @param locator 从本机链接第一次打开的文件行号和可选块号
 */
export async function mount(data: Replay, name: string, remote?: ReplayReader, preserve = false, locator?: string): Promise<void> {
	const peer = files.get(agent)?.thread;
	if (!preserve) resetReplay();
	window.clearTimeout(searchTimer);
	lookup?.abort();
	files.clear();
	children.clear();
	reader = remote;
	replay = data;
	for (const origin of replay.files) {
		files.set(origin.label, origin);
		if (origin.agent) children.set(origin.thread, origin);
	}
	document.title = name + " · Agent Insights";
	get("name").textContent = name;
	query.setAttribute("aria-label", "搜索内容、ID 或 " + (data.provider === "claude" ? "A:10" : "C:10") + " 这样的行号");
	get("stamp").textContent = (remote ? "读取于 " : "本机快照 · ") + clock(replay.created, true).slice(0, -3);
	get("nfiles").textContent = String(replay.files.length);
	// 新增的子文件可能改变 S 编号，按线程身份恢复，避免跳到同编号的其他子代理
	if (preserve && peer && children.get(peer)?.label !== agent) {
		const label = children.get(peer)?.label;
		if (label) {
			selected = selected.replace(agent + "-", label + "-");
			agent = label;
		} else {
			back();
			return;
		}
	}
	if (preserve) {
		codeScroll = get("code").scrollTop;
		await showResults(selected, stream.scrollTop);
		return;
	}
	agent = "";
	// 只接受行号定位表达式，不把任意地址栏内容写进检索请求
	const label = /^([a-z]+\d*):[1-9]\d*(?:\[\d+\])?$/i.exec(locator ?? "")?.[1]?.toUpperCase();
	if (remote && locator && label && locator.length <= 64) {
		if (files.get(label)?.agent) agent = label;
		query.value = locator;
		await showResults();
		return;
	}
	const main: Round[] = [];
	for (const round of replay.rounds) if (!files.get(round.source)?.agent) main.push(round);
	const initial = landing(main);
	render(initial && firstMessage(initial)?.key, true);
}

setupIcons();
setupCode();
get("filters").onclick = changeFilter;
get("prev").onclick = prev;
get("next").onclick = next;
get("sources").onclick = showSources;
get("rounds").onclick = showRounds;
get("close").onclick = closePicker;
get("close-mobile").onclick = dismiss;
get("back").onclick = back;
get("expand").onclick = expand;
get("resize").onpointerdown = beginResize;
get("resize").onpointermove = drag;
stream.onclick = choose;
stream.onscroll = rememberView;
new ResizeObserver(keepView).observe(stream);
query.oninput = search;
document.onkeydown = shortcuts;

const offline = document.getElementById("snapshot");
if (offline?.textContent) {
	const data: Replay & { name: string } = JSON.parse(offline.textContent);
	void mount(data, data.name);
}
