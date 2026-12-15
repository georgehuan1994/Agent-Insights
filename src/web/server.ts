import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReadFailure } from "../codex/rollout.js";
import { readCatalog, type ICatalog, type ISessionInfo } from "../codex/catalog.js";
import { readClaudeCatalog } from "../claude/catalog.js";
import { HostDirectory } from "../ued/catalog.js";
import { providerFor, providers } from "./providers.js";
import { ReplayCache } from "./cache.js";
import { assets } from "./assets.js";
import type { IDirectory, TSessionRow } from "./protocol.js";

const host = "127.0.0.1";

/** 可公开的服务错误码及对应的 HTTP 状态码 */
const failures = new Map<string, number>([
	["bad-request", 400], ["forbidden", 403], ["not-found", 404], ["method", 405],
	["changed", 409], ["choose-branch", 409], ["expired", 410], ["size", 413],
	["invalid-history", 422], ["invalid-source", 422], ["aborted", 409], ["worker", 500],
]);

/**
 * 将本机会话元数据转换为浏览器目录项
 * @param item 本地目录记录
 */
function publicRow(item: ISessionInfo): TSessionRow {
	// 列表只暴露分支 ID，保留物理文件路径供服务端核验和读取
	const branches: string[] = [];
	for (const branch of item.branches) branches.push(branch.id);
	return { ...item, branches };
}

/**
 * 向浏览器发送 JSON 格式的错误响应
 * @param response 当前请求的响应对象
 * @param reason 内部错误码，如 `choose-branch`、`expired`
 */
function error(response: ServerResponse, reason: string): void {
	// 未知异常统一映射为内部错误，避免把文件系统和解析细节发给浏览器
	const code = failures.get(reason);
	response.writeHead(code ?? 500, { "Content-Type": "application/json; charset=utf-8" });
	response.end(JSON.stringify({ error: code ? reason : "internal" }));
}

/**
 * 判断请求的主机和来源是否符合本地访问限制
 * @param req 入站请求
 */
function local(req: IncomingMessage): boolean {
	const expected = host + ":" + req.socket.localPort;
	const { origin, "sec-fetch-site": site } = req.headers;

	// 核验主机、端口和来源，跨站导航仅对首页放宽站点检查
	return req.headers.host === expected && (!origin || origin === "http://" + expected)
		&& (!site || site === "none" || site === "same-origin"
			|| (req.headers["sec-fetch-mode"] === "navigate" && req.url === "/"));
}

/**
 * 从会话目录项查找选定分支的文件路径或宿主目录键
 * @param item 本机目录项
 * @param branch 前端显式选择的分支 ID，UED 如 `claude~demo01`，为 `null` 时使用首选分支
 * @returns 经目录核准的本机文件路径，UED 直接返回所选分支的目录键
 */
function selectPath(item: ISessionInfo, branch: string | null): string {
	if (!item.branches.length) throw new ReadFailure("not-found");

	// 未显式选择时只接受目录确认的首选分支，无法确定时要求用户选择
	const id = branch ?? item.preferred;
	if (!id) throw new ReadFailure("choose-branch");

	// 仅返回服务端枚举的来源，避免直接用请求参数读取文件
	for (const file of item.branches) if (file.id === id) return file.path;
	throw new ReadFailure("not-found");
}

/**
 * 创建提供会话目录和回放查询的本地只读服务
 * @param home Codex 数据根目录，如 `D:\.codex`
 * @param claudeHome Claude Code 配置根目录，如 `D:\.claude`，省略时关闭该来源
 * @param uedHome UED 数据根目录，如 `D:\Universe Editor`，省略时关闭宿主来源
 * @returns 尚未监听端口的 HTTP 服务
 */
export function createApp(home: string, claudeHome?: string, uedHome?: string): Server {
	// 同一服务内的请求共享静态资源、宿主索引和快照缓存
	const staticFiles = assets();
	const hostIndex = uedHome ? new HostDirectory(uedHome) : undefined;
	const cache = new ReplayCache(home, claudeHome, hostIndex);
	const catalogs = new Map<string, ICatalog>();

	/**
	 * 按产品和会话路径处理目录、详情及快照查询
	 * @param url 解析后的同源地址，详情路径如 `/api/ued/sessions/claude~demo01`
	 * @param signal 客户端提前断开时触发的取消信号
	 */
	async function api(url: URL, signal: AbortSignal): Promise<unknown> {
		// 核验产品前缀和数据源配置，将各产品的路径统一为会话路由
		const args = url.searchParams;
		const route = url.pathname.slice("/api".length);
		const provider = providerFor(route);
		const prefix = providers[provider].path;
		if (route !== prefix && !route.startsWith(prefix + "/")) throw new ReadFailure("not-found");
		const path = "/sessions" + route.slice(prefix.length);
		if (provider === "claude" && !claudeHome || provider === "ued" && !hostIndex) throw new ReadFailure("not-found");

		// 列表请求刷新目录，后续快照查询可沿用已有目录
		let catalog = catalogs.get(provider);
		if (provider === "ued" && hostIndex && (!catalog || route === prefix || !route.slice(prefix.length + 1).includes("/"))) {
			// 宿主列表允许逐步补全日志条目，打开详情前需等索引确认所属窗口
			if (route !== prefix) await hostIndex.ready();
			catalog = hostIndex.catalog();
			catalogs.set(provider, catalog);
		} else if (!catalog || path === "/sessions") {
			catalog = provider === "claude" && claudeHome ? readClaudeCatalog(claudeHome) : readCatalog(home);
			catalogs.set(provider, catalog);
		}

		// 仅当启动终端的线程确实出现在 Codex 目录中时才标为当前会话
		if (path === "/sessions") {
			const current = provider === "codex" ? process.env.CODEX_THREAD_ID : undefined;
			const items = catalog.items.map(publicRow);
			const directory: IDirectory = { items, degraded: catalog.degraded };
			for (const item of items) if (item.id === current) directory.current = current;
			return directory;
		}

		// 校验会话标识并区分产品，避免相同 UUID 的会话访问彼此的快照
		const parts = ("/api" + path).split("/");
		const thread = parts[3];
		if (!thread || !/^[a-zA-Z0-9_~-]+$/.test(thread)) throw new ReadFailure("not-found");
		const id = provider === "codex" ? thread : provider + ":" + thread;

		// 详情请求只能打开当前目录中已确认的分支
		if (parts.length === 4) {
			/**
			 * 判断目录项是否对应请求的会话
			 * @param row 本机目录行
			 */
			function byId(row: ISessionInfo): boolean {
				return row.id === thread;
			}
			const item = catalog.items.find(byId);
			if (!item) throw new ReadFailure("not-found");
			return cache.load(id, selectPath(item, args.get("branch")), signal);
		}

		// 后续变更检查、搜索和按行读取必须指向已加载的快照
		const snapshot = args.get("snapshot");
		if (!snapshot) throw new ReadFailure("bad-request");
		if (parts.length === 5 && parts[4] === "changes") return { changed: await cache.changes(id, snapshot) };
		if (parts.length === 5 && parts[4] === "search") {
			// 拒绝空白和过长查询，统一按小写文本检索
			const term = args.get("q")?.trim();
			if (!term || term.length > 1024) throw new ReadFailure("bad-request");
			return { matches: await cache.search(id, snapshot, term.toLowerCase()) };
		}

		// 原始记录只能通过快照内的文件标签和正整数行号定位
		if (parts.length === 7 && parts[4] === "records" && parts[5] && /^[A-Z]+[0-9]*$/.test(parts[5])
			&& parts[6] && /^[1-9]\d*$/.test(parts[6]) && Number.isSafeInteger(Number(parts[6]))) {
			return cache.record(id, snapshot, parts[5], Number(parts[6]));
		}
		throw new ReadFailure("not-found");
	}

	/**
	 * 处理本地 HTTP 请求并返回静态资源或 API 数据
	 * @param request HTTP 请求
	 * @param response HTTP 响应
	 */
	async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
		// 禁止缓存会话内容，限制页面只能加载同源脚本、样式和数据
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");

		// 仅接受符合本地访问限制的 GET 请求，拒绝可改变目标主机的路径
		if (!local(request)) return error(response, "forbidden");
		if (request.method !== "GET") return error(response, "method");
		const target = request.url ?? "";
		if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return error(response, "bad-request");

		// 静态资源只从启动时打包的固定路径提供，避免映射工作区目录
		const url = new URL(target, "http://" + host);
		const asset = staticFiles.get(url.pathname);
		if (asset) {
			response.writeHead(200, { "Content-Type": asset.type });
			response.end(asset.body);
			return;
		}

		// 数据接口额外要求自定义请求头，阻止跨站简单请求直接读取数据
		if (!url.pathname.startsWith("/api/")) return error(response, "not-found");
		if (request.headers["x-agent-insights"] !== "1") return error(response, "forbidden");
		const controller = new AbortController();

		/** 在响应提前关闭时取消当前请求的等待 */
		function disconnect(): void {
			if (!response.writableEnded) controller.abort();
		}
		response.on("close", disconnect);
		try {
			const result = await api(url, controller.signal);

			// 客户端可能在等待解析期间离开，序列化结果前先检查连接状态
			if (response.destroyed) return;
			const data = JSON.stringify(result);
			response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
			response.end(data);
		} catch (cause) {
			if (!response.destroyed) error(response, cause instanceof ReadFailure ? cause.message : "internal");
		}
	}

	/** 在服务停止时关闭快照缓存 */
	function shutdown(): void { void cache.close(); }
	const server = createServer(serve);
	server.once("close", shutdown);
	return server;
}

/** 在本地回环地址启动开发服务 */
function start(): void {
	// 优先使用环境变量指定的数据目录，缺省时使用各产品的本机默认位置
	const home = process.env.CODEX_HOME || join(homedir(), ".codex");
	const ued = process.env.UED_HOME || join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Universe Editor");
	const app = createApp(home, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ued);
	const port = 4317;

	/** 输出开发服务的访问地址 */
	function ready(): void { console.log("Agent Insights   http://" + host + ":" + port + "/"); }

	/** 关闭活动连接并触发缓存清理 */
	function stop(): void {
		app.close();
		app.closeAllConnections();
	}

	/**
	 * 报告监听失败并设置进程退出码
	 * @param reason 系统监听错误
	 */
	function fail(reason: NodeJS.ErrnoException): void {
		// 单独提示端口冲突，其余错误只显示通用说明
		console.error(reason.code === "EADDRINUSE" ? "4317 端口已占用，请检查已启动的本地服务" : "无法启动本地服务");
		process.exitCode = 1;
	}

	// 仅监听本机地址，并在进程收到终止信号时回收服务资源
	app.once("error", fail);
	app.listen(port, host, ready);
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
