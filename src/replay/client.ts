import { ChevronDown, ChevronRight, FileJson2, GitBranch, Minimize2, Maximize2 } from "lucide";
import type { TDisplayEntry, TDisplayOrigin, TDisplayLine, TDisplayReplay, TDisplayRound } from "../shared/replay.js";
import { group, groups, hostGroup, hostGroups, linkedHost, tile } from "./stream.js";
import { clearRecord, clock, el, get, icon, inspect, restoreRecord, setupCode, setupIcons, type TReadRecord } from "./view.js";

/** 可供选择的时间线条目及其展示和定位信息 */
interface ISelection {
	/** 当前筛选结果中的时间线条目 */
	item: TDisplayEntry;

	/** 条目所属分组的默认来源文件 */
	file: TDisplayOrigin;

	/** 对应的时间线节点 */
	node: HTMLElement;

	/** 检索或来源导航指定的记录页签 */
	record?: TDisplayLine;
}

/** 在线回放的快照读取和检索接口 */
export interface IReplayReader {
	/** 按文件短名和行号读取一条来源记录 */
	record: TReadRecord;

	/**
	 * 在当前快照中检索匹配的条目
	 * @param term 关键词或行号定位表达式，如 `L12`、`A:12[1]`
	 * @param signal 取消本次检索的信号
	 * @returns 条目定位键到首个匹配行号的映射，如 `{"A-12-1":12}`
	 */
	search(term: string, signal: AbortSignal): Promise<Record<string, number>>;
}

/** 当前展示的回放快照 */
let replay: TDisplayReplay;

/** 在线快照读取接口，离线查看时省略 */
let reader: IReplayReader | undefined;

/** 当前检索请求的取消控制器 */
let lookup: AbortController | undefined;

/** 在线检索命中的条目定位键及对应行号 */
let hits: Record<string, number> | undefined;

/** 刷新后待恢复的来源面板垂直滚动位置，单位为像素 */
let codeScroll: number | undefined;

/** 按快照内文件短名索引的来源文件 */
const files = new Map<string, TDisplayOrigin>();

/** 按线程 ID 索引的附属子代理文件 */
const children = new Map<string, TDisplayOrigin>();
const stream = get("stream");
const query = get<HTMLInputElement>("query");
const picker = get<HTMLDialogElement>("picker");

/** 按当前展示顺序排列的可选条目 */
const visible = new Map<string, ISelection>();
const mobile = matchMedia("(max-width: 760px)");

/** 当前子代理的文件短名，如 `S1`，空字符串表示主视图 */
let agent = "";

/** 当前筛选分组的下标，0 表示全部 */
let filter = 0;

/** 当前选中的条目定位键 */
let selected = "";

/** 当前分支在筛选前的全部轮次或观察分组 */
let active: TDisplayRound[] = [];

/** 用于前后导航的可见条目定位键列表 */
let keys: string[] = [];

/** 等待输入结束后执行检索的定时器 ID */
let searchTimer: number;

/** 上次记录阅读位置时的时间线宽度，单位为像素 */
let width = stream.clientWidth;

/** 布局变化后用于恢复阅读位置的时间线节点 */
let anchor: HTMLElement | undefined;

/** 定位节点相对时间线视口顶部的垂直偏移，单位为像素 */
let anchorY = 0;

/** 记录时间线顶部附近的条目及其相对视口的位置 */
function rememberView(): void {
	// 宽度已改变时布局可能仍在重排，暂时保留上一次记录的位置
	if (!width || width !== stream.clientWidth) return;
	const box = stream.getBoundingClientRect();
	const point = document.elementFromPoint(box.left + box.width / 2, box.top + 80);
	const row = point?.closest<HTMLElement>(".entry");

	// 视口采样点落在空隙或分隔线上时，改用当前选中条目定位
	anchor = row ?? visible.get(selected)?.node;
	if (anchor) anchorY = anchor.offsetTop - stream.scrollTop;
}

/** 在时间线宽度变化后恢复之前的阅读位置 */
function keepView(): void {
	if (!stream.clientWidth) return;
	width = stream.clientWidth;

	// 依据同一条目的新位置修正滚动距离，抵消文本重新折行的影响
	if (anchor && stream.contains(anchor)) stream.scrollTop = anchor.offsetTop - anchorY;
	rememberView();
}

/** 进入子代理前保留的主会话选择、筛选和滚动状态 */
interface IReturnPoint {
	/** 主会话中选定的条目定位键，如 `A-12-1` */
	key: string;

	/** 时间线垂直滚动位置，单位为像素 */
	scroll: number;

	/** 当前筛选分组的下标 */
	filter: number;

	/** 返回时要恢复的关键词或定位表达式，如 `A:12[1]` */
	query: string;
}

/** 从来源文件跳转到时间线时要打开的分组、条目和记录 */
interface IEvidenceTarget {
	/** 首次引用该文件的轮次或观察分组 */
	round: TDisplayRound;

	/** 需要选中的条目 */
	item: TDisplayEntry;

	/** 同一条目中指向该文件的页签 */
	record: TDisplayLine;
}

/** 从子代理返回主会话时要恢复的视图状态 */
let previous: IReturnPoint | undefined;

/** 关闭窄屏原始记录面板 */
function dismiss(): void {
	document.body.classList.remove("reading");
}

/**
 * 选中时间线条目并在来源面板中打开对应记录
 * @param key 时间线条目的定位键，如 `A-12-1`
 * @param scroll 选中条目时是否移动时间线
 * @param open 窄屏下是否立即显示右侧
 */
function select(key: string, scroll = false, open = true): void {
	const selection = visible.get(key);
	if (!selection) return;
	visible.get(selected)?.node.setAttribute("aria-pressed", "false");
	selected = key;
	const { node, item, file, record } = selection;
	node.setAttribute("aria-pressed", "true");

	// 仅在目标超出可见范围且要求跟随选择时移动时间线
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
	if (open && mobile.matches) document.body.classList.add("reading");

	// 将待恢复的滚动位置交给本次查看操作，避免后续选择沿用旧位置
	inspect(item, file, files, record, reader?.record, codeScroll);
	codeScroll = undefined;
}

/**
 * 移动到筛选后的相邻项
 * @param step 向前或向后的偏移
 */
function move(step: number): void {
	const key = keys[keys.indexOf(selected) + step];
	if (key) select(key, true);
}

/** 选中上一条可见记录 */
function prev(): void { move(-1); }

/** 选中下一条可见记录 */
function next(): void { move(1); }

/**
 * 选取打开轮次时优先展示的消息或事件
 * @param round 目标轮次
 */
function firstMessage(round: TDisplayRound): TDisplayEntry | undefined {
	for (const item of round.entries) if (item.kind === "UserMessage") return item;

	// 没有用户消息时，Codex 尽量跳过开头的轮次标记，其他来源从首项开始
	return replay.provider === "claude" || replay.provider === "ued" ? round.entries[0] : round.entries[1] ?? round.entries[0];
}

/**
 * 选择打开会话时默认定位的轮次或观察分组
 * @param rounds 当前分支的所有轮次
 * @returns 最近的 UED 输入请求或已完成轮次，均未找到时取最后一组
 */
function landing(rounds: TDisplayRound[]): TDisplayRound | undefined {
	for (const round of rounds.toReversed()) {
		if (replay.provider === "ued" && round.kind === "prompt") return round;
		if (round.entries.at(-1)?.kind === "task_complete") return round;
	}
	return rounds.at(-1);
}

/**
 * 查找条目中与当前检索条件匹配的首条来源记录
 * @param item 时间线条目
 * @param source 当前分组的默认文件短名，如 `A`
 * @param term 已转为小写的查询词或行号表达式，如 `a:12[1]`
 */
function matchLine(item: TDisplayEntry, source: string, term: string): TDisplayLine | undefined {
	// 在线检索已由服务端筛选条目，未命中时无需再扫描关联行
	if (!term || (reader && !hits?.[item.key])) return;

	// 优先解析来源、行号和可选的内容块下标，避免把定位表达式当作普通文本
	const locator = /^(?:([a-z]+\d*)\s*[:：]\s*l?|l)(\d+)(?:\[(\d+)\])?$/i.exec(term);

	// 检索普通关键词时，在线版核对服务端返回的行号，离线版直接匹配标题或内嵌原文
	for (const line of item.lines) {
		if (locator) {
			if (locator[1] && (line.source ?? source).toLowerCase() !== locator[1]) continue;
			if (locator[3] && line.block !== Number(locator[3])) continue;
			if (Number(locator[2]) === line.line) return line;
		} else if (reader ? hits?.[item.key] === line.line : item.title.toLowerCase().includes(term) || line.raw.toLowerCase().includes(term)) {
			return line;
		}
	}
	return undefined;
}

/**
 * 创建 UED 宿主事件分组的标题和时间标记
 * @param round 宿主分组
 */
function hostHeader(round: TDisplayRound): HTMLElement {
	// 使用宿主请求或文件分组的实际名称，避免将历史加载等记录编号为对话轮次
	const names = { load: "历史加载", resume: "恢复会话", prompt: "输入请求", session: "会话信息", files: "文件追踪", window: "窗口活动" };
	const title = round.title || (round.kind ? names[round.kind] : "宿主记录");
	const header = el("div", "task_started host-round");
	header.dataset.kind = round.kind ?? "session";
	header.append(el("b", "", title));
	if (round.kind === "load") header.append(el("span", "", "仅回放"));
	const first = round.entries[0];
	if (first?.clock || first?.time != null) header.append(el("time", "", first.clock ?? clock(first.time, true)));
	return header;
}

/**
 * 判断指定轮次是否属于当前分支且含有 UED 关联
 * @param round 被检查的原生轮次
 */
function hasLink(round: TDisplayRound): boolean {
	const file = files.get(round.source);
	if (!file || (agent ? file.label !== agent : file.agent)) return false;
	return round.entries.some(linkedHost);
}

/**
 * 按当前分支、搜索词和筛选条件重建时间线并恢复选择
 * @param desired 优先选中的条目定位键
 * @param align 是否把对应轮次的开头移到视口顶部
 * @param preferred 来源文件菜单选定的证据
 */
function render(desired = "", align = false, preferred?: TDisplayLine): void {
	const term = query.value.trim().toLowerCase();
	const frag = document.createDocumentFragment();
	const host = replay.provider === "ued";

	// 仅当在线原生分支有关联记录时，才增加 UED 关联筛选项
	const related = !host && !!reader && replay.rounds.some(hasLink);
	const labels = host ? hostGroups : related ? [...groups, "UED 关联"] : groups;
	if (filter >= labels.length) filter = 0;
	const counts = new Array<number>(labels.length).fill(0);
	const numbers = new Map<string, number>();
	visible.clear();
	active = [];

	// 先按分支收集轮次，再筛选条目，确保搜索后轮次编号不变
	for (const round of replay.rounds) {
		const file = files.get(round.source);
		if (!file || (!host && (agent ? file.label !== agent : file.agent))) continue;
		active.push(round);
		let divider = host || replay.provider === "claude";
		for (const item of round.entries) {
			const type = host ? hostGroup(item, round) : group(item);
			const record = matchLine(item, file.label, term);
			if (term && !record) continue;

			// 先统计搜索结果在各分类中的数量，再按当前页签过滤可见条目
			counts[0]!++;
			counts[type]!++;
			const linked = related && linkedHost(item);
			if (linked) counts[groups.length]!++;
			if (filter && filter !== type && !(linked && filter === groups.length)) continue;

			// 仅在第一条可见记录前插入分隔线，Claude Code 按输入分组的标题没有独立来源行
			if (divider && host) {
				frag.append(hostHeader(round));
				divider = false;
			} else if (divider) {
				const header = el("div", "task_started claude-round");
				header.append(el("b", "", "第 " + active.length + " 轮"), el("span", "", "按输入分组"),
					el("time", "", clock(round.entries[0]?.time, true)));
				frag.append(header);
				divider = false;
			}
			const child = item.peer ? children.get(item.peer)?.label : undefined;
			const node = tile(item, round, active.length, child);
			numbers.set(item.key, active.length);
			visible.set(item.key, { item, file, node, record });
			frag.append(node);
		}
	}

	// 根据可见条目的顺序重建导航列表，并同步更新分类计数
	keys = [...visible.keys()];
	get("filters").replaceChildren();
	get("filters").classList.toggle("related", related);
	for (const [value, name] of labels.entries()) {
		const button = el("button", "", name);
		if (host && value === 4) button.title = "仅列出交互区间中的工具观察，实际执行状态需核对原生记录";
		button.append(el("span", "count", String(counts[value])));
		button.setAttribute("aria-pressed", String(value === filter));
		button.dataset.tab = String(value);
		get("filters").append(button);
	}
	get("context").textContent = host ? "宿主观察" : agent ? files.get(agent)?.agent?.split("/").at(-1) || agent : replay.standaloneAgent ? "子代理回放" : "会话回放";
	get("back").hidden = !agent;
	get("rounds").replaceChildren(active.length + (host ? " 组" : " 轮"), icon(ChevronDown));
	get("noRecord").hidden = !!keys.length;
	get("detail").hidden = !keys.length;

	// 空结果时清除上次的来源内容并停用前后导航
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
	if (match && target === desired) {
		if (preferred) match.record = preferred;
		else if (desired === selected) match.record = restoreRecord(match.file, files, match.item) ?? match.record;
	}
	select(target, false, false);

	// 跳转到轮次时尽量显示整组标题，指定来源记录时优先定位实际条目
	if (align && !preferred) {
		const start = active[(numbers.get(target) ?? 1) - 1]?.entries[0];
		const block = start ? visible.get(start.key) : undefined;
		if (block) {
			const header = block.node.previousElementSibling;
			stream.scrollTop = (header instanceof HTMLElement && header.matches(".claude-round,.host-round")
				? header : block.node).offsetTop - 6;
		}
	} else if (target !== keys[0]) {
		const row = visible.get(target);
		if (row) stream.scrollTop = row.node.offsetTop - 60;
	}
	rememberView();
}

/**
 * 检索当前快照并显示匹配的时间线条目
 * @param desired 检索后优先保留的条目定位键
 * @param top 待恢复的时间线垂直滚动位置，单位为像素
 */
async function showResults(desired = "", top?: number): Promise<void> {
	lookup?.abort();
	const request = new AbortController();
	lookup = request;
	const term = query.value.trim();
	hits = undefined;
	try {
		// 在线时由解析线程检索包含工具返回在内的完整记录，忽略已取消的结果
		if (reader && term) {
			const result = await reader.search(term, request.signal);
			if (request.signal.aborted) return;
			hits = result;
		}
		render(desired);
		if (top !== undefined) stream.scrollTop = top;
	} catch {
		if (request.signal.aborted) return;

		// 检索失败后清除旧的导航目标，避免继续展示上次查询的记录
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
 * 切换主会话或子代理并定位到指定轮次或关联记录
 * @param label 跳转目标的文件短名，如 `S1`
 * @param round 目标轮次
 * @param target 跳转到附加证据的实际所在条目
 */
function jump(label: string, round?: TDisplayRound, target?: IEvidenceTarget): void {
	window.clearTimeout(searchTimer);
	lookup?.abort();

	// 仅在主视图保存返回位置，子代理之间的跳转不覆盖它
	if (!agent) previous = { key: selected, scroll: stream.scrollTop, filter, query: query.value };
	const origin = files.get(label);
	agent = origin?.agent ? label : "";

	// 清除可能隐藏目标的筛选条件，优先选中明确指定的来源记录
	filter = 0;
	query.value = "";
	dismiss();
	render(target?.item.key ?? (round ? firstMessage(round)?.key : ""), true, target?.record);
}

/** 返回主会话并恢复之前的检索条件、选中条目和阅读位置 */
function back(): void {
	window.clearTimeout(searchTimer);
	agent = "";
	filter = previous?.filter ?? 0;
	query.value = previous?.query ?? "";
	void showResults(previous?.key, previous?.scroll ?? 0);
}

/**
 * 根据激活的时间线元素进入子代理或选中条目
 * @param event 鼠标或键盘激活事件
 */
function choose(event: Event): void {
	const target = event.target;
	if (!(target instanceof Element)) return;
	const key = target.closest<HTMLElement>("[data-key]")?.dataset.key;
	const child = target.closest<HTMLElement>("[data-child]")?.dataset.child;

	// 子代理按钮位于条目内部，优先处理进入子代理的操作
	if (child) {
		jump(child);
	} else if (key) select(key);
}

/**
 * 切换可见记录类型
 * @param event 筛选页签的点击事件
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

/** 应用当前搜索词，清空搜索时保留原选择 */
function applyQuery(): void { void showResults(query.value ? "" : selected); }

/** 延迟执行检索并取消上一次未完成的查询 */
function search(): void {
	lookup?.abort();
	window.clearTimeout(searchTimer);

	// 合并连续输入，避免反复渲染长消息
	searchTimer = window.setTimeout(applyQuery, 140);
}

/** 关闭文件和轮次列表 */
function closePicker(): void { picker.close(); }

/**
 * 在跳转菜单中添加带来源摘要的导航按钮
 * @param label 菜单左侧的标记，轮次序号如 `01`，文件短名如 `S1`
 * @param title 路径或会话摘要
 * @param subtitle 范围和时间
 * @param file 目标文件
 * @param round 目标轮次
 * @param target 附加证据在时间线中的位置
 */
function option(label: string, title: string, subtitle: string, file: TDisplayOrigin, round?: TDisplayRound, target?: IEvidenceTarget): void {
	const button = el("button", "option");
	const details = el("div");
	details.append(el("strong", "", title), el("small", "", subtitle));
	button.append(el("span", "filetag", label), details, icon(ChevronRight));

	// 缺少轮次和关联记录时保留文件信息，禁用跳转按钮
	button.disabled = !round && !target;

	/** 关闭菜单并跳转到所选轮次或关联记录 */
	function follow(): void {
		closePicker();
		jump(target?.round.source ?? file.label, round, target);
	}
	button.onclick = follow;
	get("choices").append(button);
}

/** 打开当前分支的轮次或观察分组选择器 */
function showRounds(): void {
	get("pickerTitle").textContent = replay.provider === "ued" ? "跳转观察分组" : "跳转轮次";
	get("choices").replaceChildren();

	// 列出分支中的所有轮次，允许跳转到当前筛选条件隐藏的内容
	for (const [n, round] of active.entries()) {
		const file = files.get(round.source);
		if (!file) continue;
		const first = firstMessage(round);
		const title = round.title || first?.text.replace(/\[https?:\/\/.*?\]\(https?:\/\/.*?\)/g, "").trim() || first?.title || "执行记录";
		const time = round.entries[0]?.clock ?? clock(round.entries[0]?.time, true);
		option(String(n + 1).padStart(2, "0"), title.slice(0, 130),
			time + " · 文件 " + file.label + " · " + round.entries.length + " 项", file, round);
	}
	picker.showModal();
}

/** 按来源类别列出快照文件及其可定位的记录范围 */
function showSources(): void {
	const host = replay.provider === "ued";
	const name = host ? "UED" : replay.provider === "claude" ? "Claude Code" : "Codex";
	get("pickerTitle").textContent = "来源文件 · " + name + " " + replay.version;
	const choices = get("choices");
	choices.replaceChildren();

	// 分别记录文件的首个轮次和首次被引用的位置，兼容只作为关联证据出现的文件
	const targets = new Map<string, IEvidenceTarget>();
	const first = new Map<string, TDisplayRound>();
	for (const round of replay.rounds) {
		if (!first.has(round.source)) first.set(round.source, round);
		for (const item of round.entries) {
			for (const record of item.lines) {
				const source = record.source ?? round.source;
				if (!targets.has(source)) targets.set(source, { round, item, record });
			}
		}
	}

	// 区分主会话、子代理和仅提供关联记录的来源，宿主视图统一列出所有来源
	const sections = new Map<string, TDisplayOrigin[]>();
	for (const file of replay.files) {
		const section = host ? "宿主与关联来源" : !first.has(file.label) && targets.has(file.label) ? "关联来源" :
			file.agent || replay.standaloneAgent ? "子代理" : "主会话";
		if (!sections.has(section)) sections.set(section, []);
		sections.get(section)!.push(file);
	}
	for (const [title, origins] of sections) {
		const header = el("h3", "", title);
		header.prepend(icon(title === "子代理" ? GitBranch : FileJson2));
		choices.append(header);
		for (const file of origins) {
			const round = first.get(file.label);
			const target = targets.get(file.label);

			// 宿主和附加来源优先显示具体记录位置，原生分支显示本次采纳的行号范围
			if (host || (!round && target)) {
				const ref = target?.record;
				const scope = ref ? ref.label + " · " + (ref.location || "L" + ref.line) : "没有可定位的条目";
				option(file.label, file.path, scope, file, round, target);
			} else {
				const scope = (file.agent || (replay.standaloneAgent ? "独立查看" : "主分支")) + " · L" + file.first + "–" + file.last;
				option(file.label, file.path, scope, file, round);
			}
		}
	}
	picker.showModal();
}

/** 切换来源面板的宽屏显示状态 */
function expand(): void {
	const wide = document.body.classList.toggle("wide");
	get("expand").replaceChildren(icon(wide ? Minimize2 : Maximize2));
}

/**
 * 设置时间线在左右分栏中占用的宽度比例
 * @param ratio 左栏宽度百分比
 */
function resize(ratio: number): void {
	// 尽量为两侧各保留 375 像素，窄屏下每侧的最小占比最高为 48%
	const min = Math.min(48, 37500 / get("panes").clientWidth);
	document.body.style.setProperty("--split", Math.min(100 - min, Math.max(min, ratio)) + "%");
}

/**
 * 捕获分栏手柄的指针以开始拖动
 * @param event 指针按下事件
 */
function beginResize(event: PointerEvent): void {
	get("resize").setPointerCapture(event.pointerId);
}

/**
 * 根据拖动位置调整左右分栏的宽度
 * @param event 指针移动事件
 */
function drag(event: PointerEvent): void {
	const main = get("panes").getBoundingClientRect();

	// 仅响应当前手柄已捕获的指针，避免普通移动误调宽度
	if (get("resize").hasPointerCapture(event.pointerId)) resize((event.clientX - main.left) * 100 / main.width);
}

/**
 * 处理回放页面的检索、导航和分栏快捷键
 * @param event 键盘操作
 */
function shortcuts(event: KeyboardEvent): void {
	// 组合键、弹窗和已处理的事件交由浏览器或对应控件接管
	if (event.ctrlKey || event.metaKey || event.altKey || picker.open || get("panes").hidden || event.defaultPrevented) return;

	// 搜索框内只处理 Escape，保留正常的文本输入
	if (event.target === query) {
		if (event.key === "Escape") {
			query.value = "";
			query.blur();
			search();
		}
		return;
	}
	if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;

	// 根据当前焦点和面板状态选择退出、搜索、调整分栏或移动条目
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

/** 重置回放面板的检索、选择和导航状态 */
export function resetReplay(): void {
	// 先取消延迟检索、正在进行的查询和原文读取，防止旧响应覆盖新会话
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
 * 加载在线或离线回放快照并定位初始视图
 * @param data 当前分支的时间线
 * @param name 会话名称
 * @param remote 在线版的原文和检索入口
 * @param preserve 是否保留同一分支的选择和阅读位置
 * @param locator 首次打开在线回放时从链接读取的来源、行号和可选块下标，如 `A:12[1]`
 */
export async function mount(data: TDisplayReplay, name: string, remote?: IReplayReader, preserve = false, locator?: string): Promise<void> {
	// 重建来源索引前先记住当前子代理的线程 ID
	const peer = files.get(agent)?.thread;
	if (!preserve) resetReplay();
	window.clearTimeout(searchTimer);
	lookup?.abort();
	files.clear();
	children.clear();
	reader = remote;
	replay = data;
	const host = data.provider === "ued";
	get("panes").classList.toggle("host", host);
	get("conversation").setAttribute("aria-label", host ? "宿主观察" : "会话回放");
	get("inspector").setAttribute("aria-label", "记录来源");

	// 建立文件短名与子代理线程的两套索引，分别用于读取记录和进入子代理
	for (const origin of replay.files) {
		files.set(origin.label, origin);
		if (origin.agent) children.set(origin.thread, origin);
	}
	document.title = name + " · Agent Insights";
	get("name").textContent = name;
	query.placeholder = host ? "内容、ID 或 W1:10" : "搜索内容、行号";
	query.setAttribute("aria-label", "搜索内容、ID 或 " + (host ? "W1:10" : data.provider === "claude" ? "A:10" : "C:10") + " 这样的行号");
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

	// 刷新同一分支时，时间线和来源面板各自恢复滚动位置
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

	// 普通打开时只在主视图的轮次中选择默认阅读位置
	const main: TDisplayRound[] = [];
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

// 离线页面直接读取模板内嵌的快照，在线页面由会话目录调用 mount
const offline = document.getElementById("snapshot");
if (offline?.textContent) {
	const data: TDisplayReplay & {
		/** 写入离线页面的会话显示名称 */
		name: string
	} = JSON.parse(offline.textContent);
	void mount(data, data.name);
}
