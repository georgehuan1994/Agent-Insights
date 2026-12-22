import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Workspace } from "../../packages/engine/workspace.js";

const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; ";
let flameAssets: Set<string> | undefined;

/**
 * 只放行火焰图入口与构建时逐项校验的离线资源
 * @param path 同源静态路径，如 `/flame/frame.js`
 */
function flameAsset(path: string) {
	if (!path.startsWith("/flame/")) return false;
	if (!flameAssets) {
		const manifest = JSON.parse(readFileSync(new URL("./web/flame/manifest.json", import.meta.url), "utf8"));
		flameAssets = new Set(["/flame/index.html", "/flame/frame.js",
			...Object.keys(manifest.sha256).map(name => "/flame/upstream/" + name)]);
	}
	return flameAssets.has(path);
}

/**
 * 只返回工作台构建中的固定资源，拒绝任意文件读取
 * @param path 请求路径
 * @param response 本机 HTTP 响应
 */
function asset(path: string, response: ServerResponse) {
	const name = path === "/" ? "index.html" : /^\/assets\/[a-zA-Z0-9_-]+\.(css|js)$/.test(path) || flameAsset(path) ? path.slice(1) : undefined;
	if (!name) return response.writeHead(404).end();

	// 工作台自身拒绝嵌入，仅允许火焰图文档由本机同源页面加载
	if (path === "/") response.setHeader("Content-Security-Policy", policy + "frame-src 'self'; frame-ancestors 'none'");
	if (path === "/flame/index.html") response.setHeader("Content-Security-Policy", policy + "frame-ancestors 'self'");
	const type = name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : name.endsWith(".json") ? "application/json" : "text/html";
	const body = readFileSync(fileURLToPath(new URL("./web/" + name, import.meta.url)));
	response.writeHead(200, { "Content-Type": type + "; charset=utf-8" }).end(body);
}

/**
 * 限制查询的行窗口，不接受负数和非整数
 * @param raw 查询参数
 * @param fallback 参数缺省值
 * @param max 上限
 */
function size(raw: string | null, fallback: number, max: number) {
	const value = Number(raw ?? fallback);
	return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

/**
 * 统一处理所有插件的目录、活动、文件、状态与证据查询
 * @param workspace 拥有当前索引的工作区
 * @param url 仅含不透明入口键和对象键的查询
 * @param response 当前响应
 */
async function query(workspace: Workspace, url: URL, response: ServerResponse) {
	const params = url.searchParams;
	const route = url.pathname.slice(5);
	if (route === "catalog") {
		if (params.get("refresh") === "1") workspace.refresh();
		return workspace.list();
	}
	if (route === "open") {
		const request = new AbortController();
		response.once("close", () => request.abort());
		return workspace.open(params.get("entry") ?? "", request.signal);
	}
	const cached = workspace.get(params.get("snapshot") ?? "");
	if (!cached) {
		response.statusCode = 410;
		return { error: "快照已失效" };
	}
	const { store } = cached;
	switch (route) {
		case "changes": return workspace.changes(cached);
		case "summary": return workspace.summary(cached);
		case "events": {
			const request = new AbortController();
			response.once("close", () => request.abort());
			cached.readers++;
			try {
				return await store.page(params.get("q") ?? "", size(params.get("offset"), 0, 1e9), size(params.get("limit"), 500, 2000), request.signal);
			} finally {
				cached.readers--;
			}
		}
		case "inspect": return workspace.inspect(cached, params.get("entity") ?? "", params.get("side") === "before");
		case "revision": return store.revision(params.get("id") ?? "");
		case "editor": {
			const uri = workspace.editor(cached, params.get("entity") ?? "", Number(params.get("index")));
			if (!uri) response.statusCode = 409;
			return { uri };
		}
	}
}

/**
 * 创建回环服务，限制浏览器来源、方法、资源路径和跨域读取
 * @param workspace 当前进程的会话工作区
 */
export function server(workspace: Workspace) {
	return createServer(async (req, res) => {
		res.setHeader("Content-Security-Policy", policy + "frame-ancestors 'none'");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		res.setHeader("Cache-Control", "no-store");
		const host = "127.0.0.1:" + req.socket.localPort;
		const origin = "http://" + host;
		const site = req.headers["sec-fetch-site"];
		if (req.method !== "GET" || req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)
			|| (site && site !== "none" && site !== "same-origin")) {
			res.writeHead(403).end();
			return;
		}
		try {
			const url = new URL(req.url ?? "/", origin);
			if (url.origin !== origin) {
				res.writeHead(403).end();
				return;
			}
			if (!url.pathname.startsWith("/api/")) {
				asset(url.pathname, res);
				return;
			}
			if (req.headers["x-agent-insights"] !== "1") {
				res.writeHead(403).end();
				return;
			}
			res.setHeader("Content-Type", "application/json; charset=utf-8");
			const data = await query(workspace, url, res);
			if (data === undefined) res.statusCode = 404;
			res.end(JSON.stringify(data ?? { error: "未知对象" }));
		} catch {
			if (!res.headersSent) res.writeHead(400);
			res.end(JSON.stringify({ error: "无法完成读取，请检查入口或刷新目录" }));
		}
	});
}
