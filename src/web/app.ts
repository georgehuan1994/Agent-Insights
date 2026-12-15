import { CircleAlert, LoaderCircle, RefreshCw, Inbox } from "lucide";
import { mount, resetReplay, type IReplayReader } from "../replay/client.js";
import { el, get, icon, clock } from "../replay/view.js";
import type { IRecordLine } from "../replay/model.js";
import type { IChangeResult, IDirectory, ILoaded, ISearchResult, TSessionRow } from "./protocol.js";
import { mark, setupLibrary, switchLibrary, updateDirectory } from "./library.js";
import { providerFor, providers, type TProvider } from "./providers.js";

interface IViewed {
	/** 逻辑线程 ID */
	id: string;
	/** 选定的物理分支 */
	branch: string;
	/** 服务端确认的快照 */
	snapshot: string;
	/** 初次打开时的原始行定位，手动刷新沿用实际阅读位置 */
	at?: string;
}

const rows = new Map<string, TSessionRow>();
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
let directoryRequest: Promise<void> | undefined;
let initial = "";
let fingerprint = "";
let routed = false;
let chosen = "";

let provider: TProvider = "codex";
let directoryUrl = "/api" + providers[provider].path;
let scope = new AbortController();

/** 解析浏览器内的产品和会话路径，避免把地址栏内容当作外部 URL */
function routePath(): URL {
	return new URL(location.origin + "/" + location.hash.slice(1).replace(/^\/+/, ""));
}

/** 按内置目录创建导航，分别保留上一次打开的本机深链 */
function setupProviders(): void {
	for (const [key, info] of Object.entries(providers)) {
		const link = el("a", "", info.name);
		link.href = "#" + info.path;
		link.dataset.provider = key;
		link.dataset.role = info.role;
		link.title = info.role === "host" ? info.name + " · 宿主观察" : info.name + " · 原生回放";
		get("providers").append(link);
	}
}

/** 当前正在查看的产品入口 */
function activeProvider(): HTMLAnchorElement {
	return get("providers").querySelector<HTMLAnchorElement>('[data-provider="' + provider + '"]')!;
}

/**
 * 所有请求均限于同一来源，忽略响应中的非预期错误正文
 * @param url 内部 API 路径
 * @param signal 过期查询取消信号
 */
async function request<T>(url: string, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, { cache: "no-store", mode: "same-origin", signal, headers: { "X-Agent-Insights": "1" } });
	const body = await response.json();
	if (!response.ok) throw new Error(body.error);
	return body;
}

/**
 * 以固定的本地文案报告网络与文件错误
 * @param cause 读取失败或加载状态
 */
function explanation(cause: unknown): string {
	return cause instanceof Error && messages[cause.message] || "暂时无法读取，请检查本机服务或刷新重试";
}

/**
 * 初次读取或切换失败时清空旧的对照内容
 * @param title 状态标题
 * @param detail 状态文字
 * @param busy 正在读取
 */
function panel(title: string, detail: string, busy = false): void {
	panes.hidden = true;
	status.hidden = false;
	sources.disabled = true;
	const box = get("stateContent");
	const glyph = icon(busy ? LoaderCircle : title === "选择会话" ? Inbox : CircleAlert);
	if (busy) glyph.classList.add("spin");
	box.replaceChildren(glyph, el("h2", "", title), el("p", "", detail));
}

/**
 * 变更不会主动替换用户正在比对的行
 * @param text 更新或异常提示
 */
function notify(text = "有新记录，点击更新"): void {
	pending.textContent = text;
	pending.hidden = false;
}

/**
 * 为指定快照创建原文及搜索接口，旧请求不能写入新快照
 * @param target 所选线程的已加载版本
 */
function remote(target: IViewed): IReplayReader {
	const url = directoryUrl + "/" + target.id;
	const token = "snapshot=" + encodeURIComponent(target.snapshot);
	/**
	 * 在淘汰后提示用户主动恢复
	 * @param suffix 行或查询资源
	 * @param signal 本次读取的取消信号
	 */
	async function read<T>(suffix: string, signal: AbortSignal): Promise<T> {
		try {
			return await request<T>(url + suffix, signal);
		} catch (cause) {
			if (!signal.aborted && target === viewed) notify("读取已失效，点击刷新");
			throw cause;
		}
	}
	/**
	 * 按后端提供的来源标记取一条已通过筛选的记录
	 * @param file 当前快照内的文件短名
	 * @param line 原文件行号
	 * @param signal 请求取消信号
	 */
	function record(file: string, line: number, signal: AbortSignal): Promise<IRecordLine> {
		return read("/records/" + file + "/" + line + "?" + token, signal);
	}
	/**
	 * 在当前快照搜索消息、工具与原始记录
	 * @param term 查询词
	 * @param signal 请求取消信号
	 */
	async function search(term: string, signal: AbortSignal): Promise<Record<string, number>> {
		const data = await read<ISearchResult>("/search?" + token + "&q=" + encodeURIComponent(term), signal);
		return data.matches;
	}
	return { record, search };
}

/**
 * 以物理 UUID 区分同一逻辑线程的不同落盘历史
 * @param row 会话
 * @param selected 已确认的物理分支
 */
function branches(row: TSessionRow, selected?: string): void {
	branch.replaceChildren();
	branch.hidden = row.branches.length <= 1;
	if (!selected) branch.add(new Option("选择分支", ""));
	for (const [n, id] of row.branches.entries()) {
		const label = id === row.preferred ? "当前分支" : "分支 " + (n + 1);
		const option = new Option(label + " · " + id.slice(-6), id);
		option.title = id;
		branch.add(option);
	}
	branch.value = selected ?? "";
	branch.title = selected || "选择物理分支";
}

/** 只在目录实际变化时替换列表，保留滚动和展开状态 */
async function readDirectory(): Promise<void> {
	const { signal } = scope;
	const result = await request<IDirectory>(directoryUrl, signal);
	if (signal.aborted) return;
	const key = JSON.stringify(result);
	if (fingerprint !== key) {
		fingerprint = key;
		rows.clear();
		let first = "";
		for (const item of result.items) {
			rows.set(item.id, item);
			if (!first && !item.child && !item.archived && item.preferred) first = item.id;
		}
		initial = result.current || first || result.items[0]?.id || "";
		updateDirectory(result);
	}
	get("updated").textContent = "更新于 " + clock(Date.now());
	get("statusText").textContent = "本机只读";
	get("localStatus").classList.remove("down");
}

/**
 * 安装新快照前始终验证任务是否仍是当前选择
 * @param id 请求的逻辑线程
 * @param physical 地址栏中显式选中的物理 ID
 * @param reveal 在列表定位该会话
 * @param at 可选的行定位参数
 */
async function openSession(id: string, physical: string | null, reveal: boolean, at?: string): Promise<void> {
	let item = rows.get(id);
	const host = providers[provider].role === "host";
	// 首次访问时，只有日志的会话可能仍在后台索引，详情接口会等待索引并核验 ID
	const indexing = host && !item && /^(?:claude|codex)~[\w-]{1,140}$/.test(id);
	const tip = physical || item?.preferred || (indexing ? id : undefined);
	const preserve = !!viewed && viewed.id === id && viewed.branch === tip && viewed.at === at;
	loading?.abort();
	const controller = new AbortController();
	loading = controller;
	chosen = id;
	pending.hidden = true;
	refreshButton.classList.add("busy");
	branch.hidden = true;
	if (!preserve) {
		viewed = undefined;
		resetReplay();
		get("name").textContent = item?.name ?? "";
		get("stamp").textContent = "";
		get("nfiles").textContent = "";
		document.title = "Agent Insights · " + activeProvider().textContent;
		panel(host && item?.child ? "正在读取窗口" : "正在读取会话",
			host ? "正在核对宿主记录与关联来源" : "正在核对分支和原始记录", true);
	}
	try {
		if (item) {
			if (!preserve) mark(item, reveal);
			branches(item, tip);
			if (!item.branches.length) throw new Error("not-found");
			if (!tip) throw new Error("choose-branch");
			if (!item.branches.includes(tip)) throw new Error("not-found");
		} else if (!indexing || tip !== id) throw new Error("not-found");
		const response = await request<ILoaded>(directoryUrl + "/" + id + "?branch=" + tip, controller.signal);
		if (controller.signal.aborted) return;
		if (!item) {
			await readDirectory();
			if (controller.signal.aborted) return;
			item = rows.get(id);
			if (!item) throw new Error("not-found");
			activeProvider().hash = location.hash;
			mark(item, true);
		}
		if (!response.replay.rounds.length) throw new Error("empty");
		viewed = { id, branch: tip, snapshot: response.snapshot, at };
		panes.hidden = false;
		status.hidden = true;
		sources.disabled = false;
		await mount(response.replay, item.name, remote(viewed), preserve, at);
	} catch (cause) {
		if (controller.signal.aborted) return;
		if (preserve) notify(explanation(cause));
		else if (host && cause instanceof Error && cause.message === "empty") panel("暂无宿主记录", "没有可核对的宿主记录，请刷新目录后重试");
		else panel(cause instanceof Error && cause.message === "empty" ? "暂无执行记录" : "无法打开会话", explanation(cause));
	} finally {
		if (loading === controller) {
			loading = undefined;
			refreshButton.classList.remove("busy");
		}
	}
}

/**
 * 通过 URL 进入会话，未指定时优先使用启动终端所在的会话
 * @param reveal 是否在侧栏显示选中会话
 */
async function route(reveal: boolean): Promise<void> {
	const url = routePath();
	const prefix = providers[provider].path + "/";
	let id = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).split("/")[0] || "" : "";
	if (!id && initial) {
		id = initial;
		history.replaceState(null, "", "#" + prefix + id);
	}
	routed = true;
	if (!id) {
		panel("选择会话", providers[provider].empty);
		return;
	}
	if (rows.has(id)) activeProvider().hash = location.hash;
	await openSession(id, url.searchParams.get("branch"), reveal, url.searchParams.get("at") ?? undefined);
}

/** 合并同时到达的轮询和手动刷新 */
async function sync(): Promise<void> {
	const { signal } = scope;
	if (!directoryRequest) directoryRequest = readDirectory();
	try {
		await directoryRequest;
	} catch {
		if (signal.aborted) return;
		get("statusText").textContent = "连接中断";
		get("localStatus").classList.add("down");
		if (!rows.size) panel("无法连接本地服务", "检查 pnpm dev 是否正在运行，稍后将自动重试");
	} finally {
		if (!signal.aborted) directoryRequest = undefined;
	}
}

/** 立即更新列表和当前解析，读取期间发生的导航以当前地址为准 */
async function refresh(): Promise<void> {
	const { signal } = scope;
	await sync();
	if (!signal.aborted && fingerprint) await route(!routed);
}

/** 用户选择会话，浏览器后退或前进 */
function navigate(): void {
	const next = providerFor(routePath().pathname);
	if (next !== provider || !get("providers").querySelector("[aria-current=page]")) {
		// 中断上个产品所有请求，即使两个目录中恰有同一 UUID 也不能沿用旧快照
		scope.abort();
		scope = new AbortController();
		directoryRequest = undefined;
		loading?.abort();
		viewed = undefined;
		resetReplay();
		provider = next;
		directoryUrl = "/api" + providers[provider].path;
		fingerprint = initial = chosen = "";
		routed = false;
		rows.clear();
		branch.hidden = pending.hidden = true;
		for (const id of ["name", "stamp", "nfiles", "updated"]) get(id).textContent = "";
		switchLibrary(provider);
		const active = activeProvider();
		for (const link of get("providers").children) link.setAttribute("aria-current", link === active ? "page" : "false");
		document.title = "Agent Insights · " + active.textContent;
		panel("正在读取目录", "正在查找本机 " + active.textContent + " 会话", true);
		void refresh();
		return;
	}
	if (fingerprint) void route(!get("list").querySelector('a[href="' + CSS.escape(location.hash) + '"]'));
}

/** 将物理分支一并写入浏览器历史 */
function chooseBranch(): void {
	if (chosen && branch.value) location.hash = providers[provider].path + "/" + chosen + "?branch=" + branch.value;
}

/** 仅比较当前快照的来源文件状态 */
async function checkChanges(): Promise<void> {
	const target = viewed;
	if (document.hidden || loading || checking || !target || !pending.hidden) return;
	checking = true;
	try {
		const result = await request<IChangeResult>(directoryUrl + "/" + target.id + "/changes?snapshot=" + target.snapshot);
		if (target === viewed && !loading && result.changed) notify();
	} catch {
		if (target === viewed && !loading) notify("快照不可用，点击刷新");
	} finally {
		checking = false;
	}
}

/** 重新发现新增会话，首次连接失败或空库时自动恢复 */
async function discover(): Promise<void> {
	if (document.hidden) return;
	const { signal } = scope;
	await sync();
	if (!signal.aborted && rows.size && !chosen && !loading) await route(true);
}

let discoveryTimer: number;
let changeTimer: number;
/** 页面进入后台时停止两种轮询，返回前台后立即检查 */
function observe(): void {
	window.clearInterval(discoveryTimer);
	window.clearInterval(changeTimer);
	if (document.hidden) return;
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
