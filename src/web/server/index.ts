import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReadFailure } from "../../shared/node/errors.js";
import { matchProvider } from "../../shared/provider.js";
import { HostDirectory } from "../../ued/catalog.js";
import type { ILoaded, TDirectory, TSnapshotResult } from "../protocol.js";
import { assets } from "./assets.js";
import { ReplayCache } from "./cache.js";
import { createCodexApi } from "./codex.js";
import { createClaudeApi } from "./claude.js";
import { createUedApi } from "./ued.js";

const host = "127.0.0.1";

/** 可公开的服务错误码及对应的 HTTP 状态码 */
const failures = new Map<string, number>([
	["bad-request", 400], ["forbidden", 403], ["not-found", 404], ["method", 405],
	["changed", 409], ["choose-branch", 409], ["expired", 410], ["size", 413],
	["invalid-history", 422], ["invalid-source", 422], ["aborted", 409], ["worker", 500],
]);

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
 * 创建提供会话目录和回放查询的本地只读服务
 * @param codexHome Codex 数据根目录，如 `D:\.codex`
 * @param claudeHome Claude Code 配置根目录，如 `D:\.claude`，省略时关闭该来源
 * @param uedHome UED 数据根目录，如 `D:\Universe Editor`，省略时关闭宿主来源
 * @returns 尚未监听端口的 HTTP 服务
 */
export function createApp(codexHome: string, claudeHome?: string, uedHome?: string): Server {
	// 启动时打包页面资源，仅在配置了 UED 时创建宿主索引
	const staticFiles = assets();
	const hostIndex = uedHome ? new HostDirectory(uedHome) : undefined;
	const cache = new ReplayCache(codexHome, claudeHome, hostIndex);

	// 各产品独立维护自己的目录，回放仍共享同一份缓存和宿主索引
	const codexApi = createCodexApi(codexHome, cache, hostIndex?.createdCodexThreads.bind(hostIndex));
	const claudeApi = createClaudeApi(claudeHome, cache);
	const uedApi = createUedApi(hostIndex, cache);

	/**
	 * 将请求交给对应产品的会话接口
	 * @param url 解析后的同源地址，详情路径如 `/api/ued/sessions/claude~demo01`
	 * @param signal 客户端提前断开时触发的取消信号
	 */
	function api(url: URL, signal: AbortSignal): Promise<TDirectory | ILoaded | TSnapshotResult> {
		// 路由表中的路径不含 /api 前缀，未注册的地址不能回退到 Codex
		const route = url.pathname.slice("/api".length);
		switch (matchProvider(route)) {
			case "codex":
				return codexApi(url, signal);
			case "claude":
				return claudeApi(url, signal);
			case "ued":
				return uedApi(url, signal);
			default:
				throw new ReadFailure("not-found");
		}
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
