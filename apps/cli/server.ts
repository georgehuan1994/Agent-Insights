import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ContractError } from "@agent-insights/sdk";
import { type ManagementService, message } from "./management.js";
import { languageLimit } from "./settings.js";
import { localeContext, setLocaleProvider, tr } from "../../packages/i18n/index.js";
import { Workspace } from "../../packages/engine/workspace.js";
import { BuildError } from "../../packages/engine/process.js";
import { operationPage, type IOperationQuery } from "../../packages/engine/operation-query.js";
import { statistics } from "../../packages/engine/statistics.js";
import { workbenchStats } from "../../packages/engine/workbench-stats.js";

const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; ";
const language = new AsyncLocalStorage<ReturnType<typeof localeContext>>();
setLocaleProvider(() => language.getStore());

/**
 * 只返回工作台构建中的固定资源，拒绝任意文件读取
 * @param path 请求路径
 * @param response 工作台 HTTP 响应
 * @param options 当前服务的部署模式
 */
function asset(path: string, response: ServerResponse, options: IServerOptions) {
	const timeline = path === "/flame/index.html" || path === "/flame/frame.js";
	const name = path === "/" ? "index.html" : /^\/assets\/[a-zA-Z0-9_-]+\.(css|js)$/.test(path) || timeline ? path.slice(1) : undefined;
	if (!name) return response.writeHead(404).end();

	// 工作台自身拒绝嵌入，仅允许时间轴文档由本机同源页面加载
	if (path === "/") response.setHeader("Content-Security-Policy", policy + "frame-src 'self'; frame-ancestors 'none'");
	if (path === "/flame/index.html") response.setHeader("Content-Security-Policy", policy + "frame-ancestors 'self'");
	const type = name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : "text/html";
	let body = readFileSync(fileURLToPath(new URL("./web/" + name, import.meta.url)));
	if (path === "/") {
		const attributes = (options.remote ? ' data-server="true"' : "") + (options.service ? ' data-managed="true"' : "")
			+ (options.demo ? ' data-demo="true"' : "");
		body = Buffer.from(body.toString("utf8").replace("<html", "<html" + attributes));
	}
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
 * 对统计与查询使用同一组范围参数，拒绝不完整的窗口和未知的返回单位
 * @param params 当前只读请求的参数，可重复指定来源、流、参与者和历史范围
 */
function operationOptions(params: URLSearchParams): IOperationQuery {
	const unit = params.get("unit") ?? "operation";
	const sort = params.get("sort") ?? undefined;
	const history = params.getAll("history").flatMap(value => value === "all" ? ["current", "inherited", "superseded", "unknown"] : [value]);
	if (unit !== "operation" && unit !== "entity" && unit !== "execution") throw new ContractError("query.unit");
	if (sort !== undefined && sort !== "duration" && sort !== "reportedDuration" && sort !== "executionDuration") throw new ContractError("query.sort");
	if (!history.every(h => h === "current" || h === "inherited" || h === "superseded" || h === "unknown")) throw new ContractError("query.history");
	const list = (name: string) => params.has(name) ? params.getAll(name) : undefined;
	const options: IOperationQuery = {
		unit, sort, history: history.length ? history : undefined, actors: list("actor"), streams: list("stream"), sources: list("source"),
		subtree: params.get("subtree") ?? undefined, q: params.get("q") ?? "", descending: params.get("order") === "desc",
		reportedSource: params.get("reportedSource") ?? undefined, reportedUnit: params.get("reportedUnit") ?? undefined,
		offset: size(params.get("offset"), 0, 1e9),
		limit: size(params.get("limit"), 500, 2000),
	};
	if (params.has("clock") || params.has("start") || params.has("end")) {
		const clock = params.get("clock");
		const start = Number(params.get("start")?.trim() || NaN), end = Number(params.get("end")?.trim() || NaN);
		if (!clock || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ContractError("query.window");
		options.window = { clock, start, end };
	}
	return options;
}

/**
 * 统一处理所有插件的目录、活动、文件、状态与证据查询
 * @param workspace 拥有当前索引的工作区
 * @param url 仅含不透明入口键和对象键的查询
 * @param response 当前响应
 * @param visible 显示语言检索的快照内行号，禁止作为 SQL 文本
 */
async function query(workspace: Workspace, url: URL, response: ServerResponse, visible?: number[]) {
	const params = url.searchParams;
	const route = url.pathname.slice(5);
	if (route === "progress") return workspace.status(params.get("entry") ?? "");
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
		return { error: tr("cli.server.stale", "快照已失效", "Snapshot expired.") };
	}
	const { store } = cached;
	const compact = params.get("compact") === "1";
	const window = {
		ordinal: params.has("ordinal") ? size(params.get("ordinal"), 0, 1e9) : undefined,
		history: params.get("history") ?? undefined, actor: params.get("actor") ?? undefined,
		compact, issues: params.get("issues") === "1", entity: params.get("entity") ?? undefined,
		clock: params.get("clock") ?? undefined, start: params.has("start") ? Number(params.get("start")) : undefined,
		end: params.has("end") ? Number(params.get("end")) : undefined,
	};
	// 原文条件、参与者与历史只筛选身份，不重新建立关系，窗口时点由返回单位决定
	if (cached.snap.v3 && params.get("workbench") === "1" && (route === "events" || route === "statistics")) {
		const request = new AbortController();
		response.once("close", () => request.abort());
		const { signal } = request;
		cached.readers++;
		try {
			const options = operationOptions(params);
			const filter = await store.readingFilter(options.q ?? "", window, visible, signal);
			if (route === "statistics") {
				const { entities, facts } = await store.readingMatches(filter, signal);
				signal.throwIfAborted();
				return workbenchStats(store.projection()!, options, entities, facts, params);
			}
			filter.unit = options.unit!;
			return await store.readingPage(filter, { ...window, scan: params.get("scan") === "1" }, options.offset!, options.limit!,
				signal, params.get("fact") ?? undefined, options.q);
		} finally {
			cached.readers--;
		}
	}
	switch (route) {
		case "changes": return workspace.changes(cached);
		case "summary": return workspace.summary(cached, compact);
		case "timeline": return store.timeline(window, size(params.get("limit"), 1000, 2000));
		case "statistics": case "operations": {
			const peer = params.get("peer");
			const projection = peer === null ? store.projection() : workspace.union(cached, peer);
			if (!projection) return;
			const options = operationOptions(params);
			if (route === "operations") return operationPage(projection, options);
			const { history, actors, sources, streams, window, subtree } = options;
			return statistics(projection, { history, actors, sources, streams, window, subtree });
		}
		case "events": {
			const scan = params.get("scan") === "1";
			const positions = params.get("positions")?.split(",").map(Number);
			const request = new AbortController();
			response.once("close", () => request.abort());
			cached.readers++;
			try {
				return await store.page(params.get("q") ?? "", size(params.get("offset"), 0, 1e9), size(params.get("limit"), 500, 2000),
					request.signal, cached.snap.count > 2000 || compact || window.issues || window.clock || window.entity || scan || positions
						? { ...window, scan, positions } : undefined);
			} finally {
				cached.readers--;
			}
		}
		case "inspect": return workspace.inspect(cached, params.get("entity") ?? "", params.get("side") === "before", compact);
		case "revision": return store.revision(params.get("id") ?? "");
		case "editor": {
			const uri = workspace.editor(cached, params.get("entity") ?? "", Number(params.get("index")));
			if (!uri) response.statusCode = 409;
			return { uri };
		}
	}
}

/** 启动时确定的代理来源和管理能力，演示模式不提供写接口 */
interface IServerOptions {
	/** 是否仅加载随包合成会话 */
	demo?: boolean;

	/** 是否关闭本机编辑器跳转 */
	remote?: boolean;

	/** 显式允许的独立域名或端口根地址 */
	origin?: string;

	/** 当前实例的管理服务 */
	service?: ManagementService;
}

/**
 * 逐块限制管理请求大小，不依赖客户端声明的长度
 * @param req 已核验来源的 HTTP 请求
 * @param route 管理接口，只有两个上传入口允许直接传递原始字节
 */
async function body(req: IncomingMessage, route: string): Promise<unknown> {
	const upload = route === "upload" || route === "language-upload";
	const type = req.headers["content-type"]?.split(";")[0]?.trim();
	if (type !== (upload ? "application/octet-stream" : "application/json")) throw new Error(tr("cli.server.type", "不支持此请求格式", "Unsupported content type."));
	const limit = route === "language-upload" ? languageLimit : upload || route === "positions" ? 16 * 1024 * 1024 : 16 * 1024;
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > limit) throw new Error(tr("cli.server.limit", "请求超过大小限制", "Request too large."));
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks);
	return upload ? bytes : JSON.parse(bytes.toString("utf8"));
}

/**
 * 根据实际监听地址和明确配置的代理域名核验请求，不从转发头推断外部来源
 * @param req 收到的 HTTP 请求
 * @param external 部署者声明的公开根地址
 */
function allowedOrigin(req: IncomingMessage, external?: string) {
	const ip = req.socket.localAddress?.replace(/^::ffff:(?=\d+\.)/, "") ?? "";
	const direct = new URL("http://" + (ip.includes(":") ? "[" + ip + "]" : ip) + ":" + req.socket.localPort);
	const origin = external && new URL(external).host === req.headers.host ? external
		: req.headers.host === direct.host ? direct.origin : undefined;
	const site = req.headers["sec-fetch-site"];
	if (!origin || site && !["none", "same-origin"].includes(site)) return;
	if ((req.method === "POST" || req.headers.origin !== undefined) && req.headers.origin !== origin) return;
	return origin;
}

/**
 * 分离会话查询和管理接口，所有写操作要求同源请求及显式工作台请求头
 * @param workspace 当前进程的会话工作区
 * @param options 代理及个人服务器选项
 */
export function server(workspace: Workspace, options: IServerOptions = {}) {
	const { service } = options;
	const app = createServer((req, res) => {
		const selected = req.headers["x-agent-insights-language"];
		if (typeof selected === "string" && selected.length <= 64) return language.run(localeContext(selected), handle, req, res);
		return handle(req, res);
	});

	/**
	 * 在当前浏览器的语言环境中响应，其他客户端与后台任务保持独立
	 * @param req 原始浏览器请求
	 * @param res 当前连接的响应
	 */
	async function handle(req: IncomingMessage, res: ServerResponse) {
		res.setHeader("Content-Security-Policy", policy + "frame-ancestors 'none'");
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		res.setHeader("Cache-Control", "no-store");
		const write = req.method === "POST";
		try {
			const origin = allowedOrigin(req, options.origin);
			if (!origin || req.method !== "GET" && !write) return res.writeHead(403).end();
			const url = new URL(req.url ?? "/", origin);
			if (url.origin !== origin) return res.writeHead(403).end();
			if (!write && !url.pathname.startsWith("/api/")) return asset(url.pathname, res, options);
			if (req.headers["x-agent-insights"] !== "1") return res.writeHead(403).end();
			res.setHeader("Content-Type", "application/json; charset=utf-8");
			const route = url.pathname.slice(5);
			let data: unknown;
			if (write && (route === "statistics" || route === "events") && url.searchParams.get("workbench") === "1") {
				// 大量行号通过同源请求体传输，只允许严格递增的非负位置，不在服务端持久化
				const positions = await body(req, "positions");
				if (!Array.isArray(positions) || positions.some((n, i) => !Number.isSafeInteger(n) || n < 0 || i && n <= positions[i - 1])) {
					throw new ContractError("query.range");
				}
				data = await query(workspace, url, res, positions);
			} else if (write) {
				if (!service || !/^\/api\/(visible|plugin|upload|language|language-upload|settings|update)$/.test(url.pathname)) return res.writeHead(403).end();
				const input = await body(req, route);
				if (route === "visible") data = service.pulse();
				else {
					await service.execute(route, input);
					data = service.status();
				}
			} else if (route === "languages") data = service?.languages() ?? [];
			else if (route === "management") data = service?.status();
			else if (route === "market") data = await service?.market();
			else if (route === "editor" && options.remote) return res.writeHead(403).end();
			else {
				if (route === "catalog") service?.sync();
				if (!["catalog", "changes"].includes(route) || url.searchParams.get("refresh") === "1") service?.touch();
				data = await query(workspace, url, res);
			}
			if (data === undefined) res.statusCode = 404;
			res.end(JSON.stringify(data ?? { error: tr("cli.server.unknown", "未知对象", "Unknown object.") }));
		} catch (error) {
			if (res.destroyed) return;
			const diagnostic = error instanceof BuildError ? error.status : error instanceof ContractError ? { code: error.code, args: error.args } : undefined;
			const code = diagnostic?.code;
			const status = code === "resource.timeout" ? 504 : code === "resource.memory" || code === "resource.limit" ? 507
				: code === "source.changed" ? 409 : code === "worker.unknown" ? 500 : code === "source.format" ? 422
				: code === "worker.cancelled" ? 499 : 400;
			if (!res.headersSent) res.writeHead(status);
			res.end(JSON.stringify({ ...diagnostic,
				error: write ? message(error) : tr("cli.server.read", "无法完成读取，请检查入口或刷新目录", "Read failed. Check the entry or refresh the catalog.") }));
		}
	}
	app.once("close", () => service?.close());
	return app;
}
