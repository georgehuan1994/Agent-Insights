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
const failures = new Map<string, number>([
	["bad-request", 400], ["forbidden", 403], ["not-found", 404], ["method", 405],
	["changed", 409], ["choose-branch", 409], ["expired", 410], ["size", 413],
	["invalid-history", 422], ["invalid-source", 422], ["aborted", 409], ["worker", 500],
]);

/**
 * 只公开目录读取器已验证的标识，拒绝将任意请求参数当作磁盘路径
 * @param item 本地目录记录
 */
function publicRow(item: ISessionInfo): TSessionRow {
	const branches: string[] = [];
	for (const branch of item.branches) branches.push(branch.id);
	return { ...item, branches };
}

/**
 * 仅返回固定错误码，不将文件系统或解析异常带入浏览器
 * @param response 本次请求
 * @param reason 内部分类
 */
function error(response: ServerResponse, reason: string): void {
	const code = failures.get(reason);
	response.writeHead(code ?? 500, { "Content-Type": "application/json; charset=utf-8" });
	response.end(JSON.stringify({ error: code ? reason : "internal" }));
}

/**
 * 以主机和浏览器的请求来源限制本地服务，API 还要求不可跨站简单请求的自定义头
 * @param req 入站请求
 */
function local(req: IncomingMessage): boolean {
	const expected = host + ":" + req.socket.localPort;
	const { origin, "sec-fetch-site": site } = req.headers;
	return req.headers.host === expected && (!origin || origin === "http://" + expected)
		&& (!site || site === "none" || site === "same-origin"
			|| (req.headers["sec-fetch-mode"] === "navigate" && req.url === "/"));
}

/**
 * 从已枚举的分支中选择唯一来源，绝不回退到最新修改的文件
 * @param item 本机目录项
 * @param branch 前端显式选择的分支 ID
 */
function selectPath(item: ISessionInfo, branch: string | null): string {
	if (!item.branches.length) throw new ReadFailure("not-found");
	const id = branch ?? item.preferred;
	if (!id) throw new ReadFailure("choose-branch");
	for (const file of item.branches) if (file.id === id) return file.path;
	throw new ReadFailure("not-found");
}

/**
 * 创建只读本地应用，只有启动入口负责绑定地址
 * @param home Codex 数据根目录
 * @param claudeHome Claude Code 配置根目录，合成用例未指定时不读取真实用户目录
 * @param uedHome 启用宿主插件时显式传入的 UED 数据目录
 */
export function createApp(home: string, claudeHome?: string, uedHome?: string): Server {
	const staticFiles = assets();
	const hostIndex = uedHome ? new HostDirectory(uedHome) : undefined;
	const cache = new ReplayCache(home, claudeHome, hostIndex);
	const catalogs = new Map<string, ICatalog>();

	/**
	 * 列表请求重新读取轻量索引，其他操作按不可变快照查找
	 * @param url 解析后的同源地址
	 * @param signal 浏览器已取消本次请求
	 */
	async function api(url: URL, signal: AbortSignal): Promise<unknown> {
		const args = url.searchParams;
		const route = url.pathname.slice("/api".length);
		const provider = providerFor(route);
		const prefix = providers[provider].path;
		if (route !== prefix && !route.startsWith(prefix + "/")) throw new ReadFailure("not-found");
		const path = "/sessions" + route.slice(prefix.length);
		if (provider === "claude" && !claudeHome || provider === "ued" && !hostIndex) throw new ReadFailure("not-found");
		let catalog = catalogs.get(provider);
		if (provider === "ued" && hostIndex && (!catalog || route === prefix || !route.slice(prefix.length + 1).includes("/"))) {
			// 列表可渐进出现日志条目，首次打开深链时需先确认所属窗口
			if (route !== prefix) await hostIndex.ready();
			catalog = hostIndex.catalog();
			catalogs.set(provider, catalog);
		} else if (!catalog || path === "/sessions") {
			catalog = provider === "claude" && claudeHome ? readClaudeCatalog(claudeHome) : readCatalog(home);
			catalogs.set(provider, catalog);
		}
		if (path === "/sessions") {
			const current = provider === "codex" ? process.env.CODEX_THREAD_ID : undefined;
			const items = catalog.items.map(publicRow);
			const directory: IDirectory = { items, degraded: catalog.degraded };
			for (const item of items) if (item.id === current) directory.current = current;
			return directory;
		}
		const parts = ("/api" + path).split("/");
		const thread = parts[3];
		if (!thread || !/^[a-zA-Z0-9_~-]+$/.test(thread)) throw new ReadFailure("not-found");
		// 不同产品即使碰巧使用同一 UUID，也不能访问彼此的快照
		const id = provider === "codex" ? thread : provider + ":" + thread;
		if (parts.length === 4) {
			/**
			 * 目录 ID 是唯一允许的会话入口
			 * @param row 本机目录行
			 */
			function byId(row: ISessionInfo): boolean {
				return row.id === thread;
			}
			const item = catalog.items.find(byId);
			if (!item) throw new ReadFailure("not-found");
			return cache.load(id, selectPath(item, args.get("branch")), signal);
		}
		const snapshot = args.get("snapshot");
		if (!snapshot) throw new ReadFailure("bad-request");
		if (parts.length === 5 && parts[4] === "changes") return { changed: await cache.changes(id, snapshot) };
		if (parts.length === 5 && parts[4] === "search") {
			const term = args.get("q")?.trim();
			if (!term || term.length > 1024) throw new ReadFailure("bad-request");
			return { matches: await cache.search(id, snapshot, term.toLowerCase()) };
		}
		if (parts.length === 7 && parts[4] === "records" && parts[5] && /^[A-Z]+[0-9]*$/.test(parts[5])
			&& parts[6] && /^[1-9]\d*$/.test(parts[6]) && Number.isSafeInteger(Number(parts[6]))) {
			return cache.record(id, snapshot, parts[5], Number(parts[6]));
		}
		throw new ReadFailure("not-found");
	}

	/**
	 * 资源只从打包后的固定白名单提供，不映射工作区目录
	 * @param request HTTP 请求
	 * @param response HTTP 响应
	 */
	async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
		if (!local(request)) return error(response, "forbidden");
		if (request.method !== "GET") return error(response, "method");
		const target = request.url ?? "";
		if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return error(response, "bad-request");
		const url = new URL(target, "http://" + host);
		const asset = staticFiles.get(url.pathname);
		if (asset) {
			response.writeHead(200, { "Content-Type": asset.type });
			response.end(asset.body);
			return;
		}
		if (!url.pathname.startsWith("/api/")) return error(response, "not-found");
		if (request.headers["x-agent-insights"] !== "1") return error(response, "forbidden");
		const controller = new AbortController();
		/** 浏览器切换会话时终止已经失去消费者的解析任务 */
		function disconnect(): void {
			if (!response.writableEnded) controller.abort();
		}
		response.on("close", disconnect);
		try {
			const result = await api(url, controller.signal);
			if (response.destroyed) return;
			const data = JSON.stringify(result);
			response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
			response.end(data);
		} catch (cause) {
			if (!response.destroyed) error(response, cause instanceof ReadFailure ? cause.message : "internal");
		}
	}

	/** 服务停止时回收快照 */
	function shutdown(): void { void cache.close(); }
	const server = createServer(serve);
	server.once("close", shutdown);
	return server;
}

/** 在本地回环地址启动开发服务 */
function start(): void {
	const home = process.env.CODEX_HOME || join(homedir(), ".codex");
	const ued = process.env.UED_HOME || join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Universe Editor");
	const app = createApp(home, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ued);
	const port = 4317;
	/** 输出可复制的本机地址 */
	function ready(): void { console.log("Agent Insights   http://" + host + ":" + port + "/"); }
	/** 关闭活动连接并触发缓存清理 */
	function stop(): void {
		app.close();
		app.closeAllConnections();
	}
	/**
	 * 启动错误不输出原始会话数据
	 * @param reason 系统监听错误
	 */
	function fail(reason: NodeJS.ErrnoException): void {
		console.error(reason.code === "EADDRINUSE" ? "4317 端口已占用，请检查已启动的本地服务" : "无法启动本地服务");
		process.exitCode = 1;
	}
	app.once("error", fail);
	app.listen(port, host, ready);
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
