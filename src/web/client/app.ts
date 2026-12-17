import { CircleAlert, LoaderCircle, RefreshCw, Inbox } from "lucide";
import { mount, resetReplay, type IReplayReader } from "../../replay/client.js";
import { el, get, icon, clock } from "../../replay/view.js";
import type { TDisplayLine } from "../../shared/replay.js";
import type { IChangeResult, TDirectory, ILoaded, ISearchResult, TSessionRow } from "../protocol.js";
import { mark, setupLibrary, switchLibrary, updateDirectory } from "./library.js";
import { providerFor, type TProvider } from "../../shared/provider.js";
import { providers } from "./providers.js";

/** 页面当前展示的会话分支、快照和初始定位信息 */
interface IViewed {
	/** 当前产品内的会话或窗口 ID，宿主会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3` */
	id: string;

	/** 所选分支的 ID，Codex 取物理 ID，如 `123e4567-e89b-12d3-a456-426614174001`，宿主沿用目录键 */
	branch: string;

	/** 服务端为本次回放签发的快照 ID，如 `123e4567-e89b-42d3-a456-426614174003` */
	snapshot: string;

	/** 链接中 `at` 参数解码后的来源短名、行号和可选块下标，如 `A:12[1]` */
	at?: string;
}

const rows = new Map<string, TSessionRow>();
const nativeLinks = new Map<string, HTMLAnchorElement>();
const branch = get<HTMLSelectElement>("branch");
const refreshButton = get<HTMLButtonElement>("refresh");
const pending = get<HTMLButtonElement>("pending");
const panes = get("panes");
const status = get("panelStatus");
const sources = get<HTMLButtonElement>("sources");
const messages: Record<string, string> = {
	"not-found": "会话或原文件不存在，请刷新目录后重试",
	"invalid-history": "缺少历史来源或分支边界不一致，无法可靠拼接",
	"invalid-source": "文件身份或记录格式校验失败，已隔离该文件",
	"size": "此会话超出解析容量，请选择其他会话",
	"changed": "会话仍在写入，请稍后刷新",
	"expired": "快照已失效，请刷新会话",
	"choose-branch": "找到多个物理分支，请选择其中一个",
	"empty": "这份会话没有可回放的轮次",
};
let viewed: IViewed | undefined;
let loading: AbortController | undefined;
let checking = false;
let directoryRequest: Promise<boolean> | undefined;
let initial = "";
let fingerprint = "";
let routed = false;
let chosen = "";

let provider: TProvider = "codex";
let directoryUrl = "";
let scope = new AbortController();

/** 将地址栏中的哈希路由解析为当前站点的会话地址，路由如 `#/ued/sessions/claude~demo01` */
function routePath(): URL {
	// 固定使用当前来源并去掉多余的前导斜杠，避免片段被解释为外部地址
	return new URL(location.origin + "/" + location.hash.slice(1).replace(/^\/+/, ""));
}

/** 为原生智能体创建顶栏入口，各自保留最近访问的会话地址 */
function setupProviders(): void {
	for (const [key, info] of Object.entries(providers)) {
		if (info.role !== "native") continue;
		const link = el("a", "", info.name);
		link.href = "#" + info.path;
		link.dataset.provider = key;
		link.title = info.name + " · 原生回放";
		nativeLinks.set(key, link);
		get("providers").append(link);
	}
}

/**
 * 请求本地 API 并解析 JSON 响应
 * @param url 内部 API 路径，如 `/api/ued/sessions/claude~demo01`
 * @param signal 用于取消过期查询的信号
 */
async function request<T>(url: string, signal?: AbortSignal): Promise<T> {
	// 限制为同源请求，并携带本地数据接口要求的请求头
	const response = await fetch(url, { cache: "no-store", mode: "same-origin", signal, headers: { "X-Agent-Insights": "1" } });
	const body = await response.json();

	// 将服务端错误码交给调用方选择对应的本地提示
	if (!response.ok) throw new Error(body.error);
	return body;
}

/**
 * 将加载失败的原因转换为用户可读的提示
 * @param cause 请求或解析过程中捕获的异常
 */
function explanation(cause: unknown): string {
	return cause instanceof Error && messages[cause.message] || "暂时无法读取，请检查本机服务或刷新重试";
}

/**
 * 用状态面板显示加载进度、空目录或错误提示
 * @param title 状态标题
 * @param detail 状态文字
 * @param state 当前处于加载、空目录还是错误状态，默认显示错误提示
 */
function panel(title: string, detail: string, state: "busy" | "empty" | "error" = "error"): void {
	// 状态面板显示期间隐藏回放区并禁用原始来源入口
	panes.hidden = true;
	status.hidden = false;
	sources.disabled = true;
	const box = get("stateContent");
	const glyph = icon(state === "busy" ? LoaderCircle : state === "empty" ? Inbox : CircleAlert);
	if (state === "busy") glyph.classList.add("spin");
	box.replaceChildren(glyph, el("h2", "", title), el("p", "", detail));
}

/**
 * 显示可点击的回放更新提示
 * @param text 更新或异常提示
 */
function notify(text = "有新记录，点击更新"): void {
	pending.textContent = text;
	pending.hidden = false;
}

/**
 * 创建绑定到指定快照的原始记录读取和搜索接口
 * @param target 已加载的会话或窗口及其快照信息
 */
function remote(target: IViewed): IReplayReader {
	// 固定本次查看的会话地址和快照 ID，使后续请求读取相同版本
	const url = directoryUrl + "/" + target.id;
	const token = "snapshot=" + encodeURIComponent(target.snapshot);

	/**
	 * 请求快照中的记录或搜索结果
	 * @param suffix 带快照参数的记录或检索路径，如 `/records/A/12?snapshot=123e4567-e89b-42d3-a456-426614174003`
	 * @param signal 本次读取的取消信号
	 */
	async function read<T>(suffix: string, signal: AbortSignal): Promise<T> {
		try {
			return await request<T>(url + suffix, signal);
		} catch (cause) {
			// 用户可能已切换会话，只提示当前快照上仍有效的请求失败
			if (!signal.aborted && target === viewed) notify("读取已失效，点击刷新");
			throw cause;
		}
	}

	/**
	 * 按来源短名和行号读取快照中的展示记录
	 * @param file 当前快照内的文件短名，如 `A`、`S1`、`W1`
	 * @param line 从 1 开始的物理行号或快照内记录序号
	 * @param signal 请求取消信号
	 */
	function record(file: string, line: number, signal: AbortSignal): Promise<TDisplayLine> {
		return read("/records/" + file + "/" + line + "?" + token, signal);
	}

	/**
	 * 在当前快照中搜索并返回各条目的首个匹配行号
	 * @param term 查询词或行号定位表达式，如 `A:12[1]`
	 * @param signal 请求取消信号
	 */
	async function search(term: string, signal: AbortSignal): Promise<Record<string, number>> {
		const data = await read<ISearchResult>("/search?" + token + "&q=" + encodeURIComponent(term), signal);
		return data.matches;
	}
	return { record, search };
}

/**
 * 更新会话的物理分支选择器
 * @param row 当前会话的目录项
 * @param selected 选中的分支 ID，Codex 物理分支如 `123e4567-e89b-12d3-a456-426614174001`
 */
function branches(row: TSessionRow, selected?: string): void {
	// 多个分支才需要选择，未确定分支时保留空选项
	branch.replaceChildren();
	branch.hidden = row.branches.length <= 1;
	if (!selected) branch.add(new Option("选择分支", ""));

	// 用 ID 尾部区分分支，悬浮提示中保留完整 ID
	for (const [n, id] of row.branches.entries()) {
		const label = id === row.preferred ? "当前分支" : "分支 " + (n + 1);
		const option = new Option(label + " · " + id.slice(-6), id);
		option.title = id;
		branch.add(option);
	}
	branch.value = selected ?? "";
	branch.title = selected || "选择物理分支";
}

/**
 * 获取当前产品的会话目录并更新侧栏和连接状态
 * @returns 是否仍需等待宿主索引补齐来源
 */
async function readDirectory(): Promise<boolean> {
	const { signal } = scope;

	// 首次进入 Codex 时先展示原生目录，避免大量窗口日志拖慢列表首屏
	const preview = provider === "codex" && !fingerprint;
	let result: TDirectory;
	try {
		result = await request<TDirectory>(directoryUrl + (preview ? "?preview=1" : ""), signal);
	} catch (cause) {
		// 未启用宿主索引的服务对诊断目录返回 404，原生接口仍可正常使用
		if (provider !== "ued" || !(cause instanceof Error) || cause.message !== "not-found") throw cause;
		result = { items: [], degraded: false };
	}

	// 切换产品后丢弃旧目录响应，目录内容相同时跳过列表重绘
	if (signal.aborted) return false;
	const key = JSON.stringify(result);
	if (fingerprint !== key) {
		fingerprint = key;
		rows.clear();

		// 窗口按启动目录倒序排列，同次启动的窗口和所有宿主会话保留原来的活动时间顺序
		if (provider === "ued") {
			result.items.sort((a, b) => (b.child ? b.cwd : "").localeCompare(a.child ? a.cwd : ""));
		}

		// 原生目录优先打开启动终端所在的会话，其次选择有首选分支的未归档主会话
		let first = "";
		for (const item of result.items) {
			rows.set(item.id, item);
			if (!first && !item.child && !item.archived && item.preferred) first = item.id;
		}

		// 诊断目录首项是最新窗口，没有窗口时回退到宿主会话或文件追踪
		const preferred = provider === "ued" ? result.items[0]?.id : result.current || first;
		initial = preferred || result.items[0]?.id || "";
		updateDirectory(result);
	}

	// 即使目录没有变化也要更新最后一次成功连接的时间
	get("updated").textContent = "更新于 " + clock(Date.now());
	get("statusText").textContent = "本机只读";
	get("localStatus").classList.remove("down");
	return preview && "clientsPending" in result && result.clientsPending === true;
}

/**
 * 加载指定会话分支的快照并在页面中展示回放
 * @param id 路由中的会话或窗口 ID，Codex 逻辑线程如 `123e4567-e89b-12d3-a456-426614174000`
 * @param physical 链接中显式指定的分支 ID，如 `123e4567-e89b-12d3-a456-426614174001`，未指定时为 `null`
 * @param reveal 是否在侧栏中展开并定位该会话
 * @param at 从链接中读取的记录定位表达式，如 `A:12[1]`
 */
async function openSession(id: string, physical: string | null, reveal: boolean, at?: string): Promise<void> {
	let item = rows.get(id);
	const host = providers[provider].role === "host";

	// 仅含日志的宿主会话可能仍在后台索引，详情接口会等待索引完成并核验 ID
	const indexing = host && !item && /^(?:claude|codex)~[\w-]{1,140}$/.test(id);
	const tip = physical || item?.preferred || (indexing ? id : undefined);

	// 会话、分支和链接定位都未改变时，刷新后沿用当前阅读位置
	const preserve = !!viewed && viewed.id === id && viewed.branch === tip && viewed.at === at;

	// 取消上一次加载，让后续界面更新只受当前请求控制
	loading?.abort();
	const controller = new AbortController();
	loading = controller;
	chosen = id;
	pending.hidden = true;
	refreshButton.classList.add("busy");
	branch.hidden = true;

	// 切换目标时清空旧内容，避免把旧快照误认为新会话
	if (!preserve) {
		viewed = undefined;
		resetReplay();
		get("name").textContent = item?.name ?? "";
		get("stamp").textContent = "";
		get("nfiles").textContent = "";
		document.title = "Agent Insights · " + providers[provider].name;
		panel(host && item?.child ? "正在读取窗口" : "正在读取会话",
			host ? "正在核对宿主记录与关联来源" : "正在核对分支和原始记录", "busy");
	}
	try {
		// 只请求目录已有的分支，尚在索引的宿主记录仅允许按自身 ID 打开
		if (item) {
			if (!preserve || reveal) mark(item, reveal);
			branches(item, tip);
			if (!item.branches.length) throw new Error("not-found");
			if (!tip) throw new Error("choose-branch");
			if (!item.branches.some(branch => branch === tip)) throw new Error("not-found");
		} else if (!indexing || tip !== id) throw new Error("not-found");

		// 读取期间若用户已切换目标，丢弃迟到的响应
		const response = await request<ILoaded>(directoryUrl + "/" + id + "?branch=" + tip, controller.signal);
		if (controller.signal.aborted) return;

		// 直接打开窗口或仅见于日志的会话时，等待详情接口完成索引后补齐标题及同窗会话
		if (!item || (host && item.child && reveal)) {
			const missing = !item;
			await readDirectory();
			if (controller.signal.aborted) return;
			item = rows.get(id);
			if (!item) throw new Error("not-found");
			if (missing) mark(item, true);
		}

		// 确认有可回放的轮次后，绑定新快照的原始记录和搜索接口
		if (!response.replay.rounds.length) throw new Error("empty");
		viewed = { id, branch: tip, snapshot: response.snapshot, at };
		panes.hidden = false;
		status.hidden = true;
		sources.disabled = false;
		await mount(response.replay, item.name, remote(viewed), preserve, at);
	} catch (cause) {
		if (controller.signal.aborted) return;

		// 原地刷新失败时保留旧回放，首次打开失败时改用状态面板说明原因
		if (preserve) notify(explanation(cause));
		else if (host && cause instanceof Error && cause.message === "empty") panel("暂无 UED 诊断记录", "当前条目没有可查看的记录，请刷新目录后重试。", "empty");
		else panel(cause instanceof Error && cause.message === "empty" ? "暂无执行记录" : "无法打开会话", explanation(cause));
	} finally {
		// 旧请求结束时不能清除新请求的加载状态
		if (loading === controller) {
			loading = undefined;
			refreshButton.classList.remove("busy");
		}
	}
}

/**
 * 按当前地址打开会话或显示空目录提示
 * @param reveal 是否在侧栏显示选中会话
 */
async function route(reveal: boolean): Promise<void> {
	const url = routePath();
	const prefix = providers[provider].path + "/";
	let id = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).split("/")[0] || "" : "";

	// 未指定会话时将默认会话写回当前历史记录，避免额外增加后退步骤
	if (!id && initial) {
		id = initial;
		history.replaceState(null, "", "#" + prefix + id);
	}
	routed = true;
	if (!id) {
		panel(provider === "ued" ? "暂无 UED 诊断记录" : "选择会话", providers[provider].empty, "empty");
		return;
	}

	// 只更新当前智能体的有效会话地址，诊断入口始终指向目录首页
	const link = nativeLinks.get(provider);
	if (link && rows.has(id)) link.hash = location.hash;
	await openSession(id, url.searchParams.get("branch"), reveal, url.searchParams.get("at") ?? undefined);
}

/** 同步当前产品的会话目录并处理连接失败 */
async function sync(): Promise<void> {
	const { signal } = scope;

	// 同时到达的轮询和手动刷新共享一次目录请求
	const first = !directoryRequest;
	directoryRequest ??= readDirectory();
	try {
		const clientsPending = await directoryRequest;

		// 只由首个等待者安排后续查询，索引完成时刷新侧栏，保持正在阅读的会话不变
		if (first && clientsPending) {
			requestAnimationFrame(() => {
				if (!signal.aborted) void sync();
			});
		}
	} catch {
		// 切换产品引起的取消无需报错，连接失败时尽量保留已有目录
		if (signal.aborted) return;
		get("statusText").textContent = "连接中断";
		get("localStatus").classList.add("down");
		if (!rows.size) panel("无法连接本地服务", "检查 pnpm dev 是否正在运行，稍后将自动重试");
	} finally {
		// 产品切换后共享变量可能已指向新目录的请求
		if (!signal.aborted) directoryRequest = undefined;
	}
}

/** 刷新会话目录并重新打开当前地址对应的会话 */
async function refresh(): Promise<void> {
	const { signal } = scope;
	await sync();

	// 等待目录期间可能发生导航，按最新地址打开仍属于当前产品的会话
	if (!signal.aborted && fingerprint) await route(!routed);
}

/** 根据地址栏变化切换产品或打开会话 */
function navigate(): void {
	const next = providerFor(routePath().pathname);
	if (!directoryUrl || next !== provider) {
		// 中断旧目录和会话加载，即使两个产品使用同一 UUID 也要清除旧快照
		scope.abort();
		scope = new AbortController();
		directoryRequest = undefined;
		loading?.abort();
		viewed = undefined;
		resetReplay();

		// 重置目录和选择状态，等待新产品的列表返回
		provider = next;
		directoryUrl = "/api" + providers[provider].path;
		fingerprint = initial = chosen = "";
		routed = false;
		rows.clear();
		branch.hidden = pending.hidden = true;
		for (const id of ["name", "stamp", "nfiles", "updated"]) get(id).textContent = "";
		switchLibrary(provider);

		// 诊断页由侧栏指示当前位置，两个原生入口均保留可返回的地址
		for (const [key, link] of nativeLinks) link.setAttribute("aria-current", key === provider ? "page" : "false");
		const info = providers[provider];
		document.title = "Agent Insights · " + info.name;
		panel("正在读取目录", info.role === "host" ? "正在查找窗口日志和宿主记录" : "正在查找本机 " + info.name + " 会话", "busy");
		void refresh();
		return;
	}

	// 同一产品内导航时，仅在侧栏找不到对应链接时重新定位
	if (fingerprint) void route(!get("list").querySelector('a[href="' + CSS.escape(location.hash) + '"]'));
}

/** 将用户选择的物理分支写入会话链接 */
function chooseBranch(): void {
	if (chosen && branch.value) location.hash = providers[provider].path + "/" + chosen + "?branch=" + branch.value;
}

/** 检查当前快照是否有更新并提示用户刷新 */
async function checkChanges(): Promise<void> {
	// 页面不可见、已有检查或加载任务、更新提示已显示时跳过轮询
	const target = viewed;
	if (document.hidden || loading || checking || !target || !pending.hidden) return;
	checking = true;
	try {
		const result = await request<IChangeResult>(directoryUrl + "/" + target.id + "/changes?snapshot=" + target.snapshot);

		// 仅提示仍在阅读的快照发生变化，等待用户主动更新
		if (target === viewed && !loading && result.changed) notify();
	} catch {
		if (target === viewed && !loading) notify("快照不可用，点击刷新");
	} finally {
		checking = false;
	}
}

/** 轮询会话目录并在有可用会话时恢复首次导航 */
async function discover(): Promise<void> {
	if (document.hidden) return;
	const { signal } = scope;
	await sync();

	// 首次连接失败或目录为空后出现新会话时，自动打开当前地址
	if (!signal.aborted && rows.size && !chosen && !loading) await route(true);
}

let discoveryTimer: number;
let changeTimer: number;

/** 根据页面可见性管理目录和快照变更轮询 */
function observe(): void {
	// 先清除旧定时器，后台页面暂停轮询
	window.clearInterval(discoveryTimer);
	window.clearInterval(changeTimer);
	if (document.hidden) return;

	// 返回前台时立即检查一次，之后以更短的间隔检查当前快照
	void discover();
	void checkChanges();
	discoveryTimer = window.setInterval(discover, 15000);
	changeTimer = window.setInterval(checkChanges, 3000);
}

setupProviders();
setupLibrary();
refreshButton.prepend(icon(RefreshCw));
refreshButton.onclick = refresh;
pending.onclick = refresh;
branch.onchange = chooseBranch;
window.onhashchange = navigate;
navigate();
document.addEventListener("visibilitychange", observe);
observe();
