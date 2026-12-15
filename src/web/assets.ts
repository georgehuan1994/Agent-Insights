import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";

interface Asset {
	/** 同源资源的 MIME 类型 */
	type: string;
	/** 启动时打包到内存的内容 */
	body: string;
}

/**
 * 只读取代码中的固定模板
 * @param relative 相对于当前模块的文件名
 */
function source(relative: string): string {
	return readFileSync(new URL(relative, import.meta.url), "utf8");
}

/** 复用本地回放的双栏与交互，Web 入口不嵌入会话或内联脚本 */
export function assets(): Map<string, Asset> {
	const result = buildSync({
		entryPoints: [import.meta.dirname + "/app.ts"], platform: "browser",
		bundle: true, minify: true, write: false, target: "es2023", legalComments: "inline",
	});
	const js = result.outputFiles[0]?.text;
	if (!js) throw new Error("构建前端失败");
	const html = source("../replay/index.html")
		.replace(/<meta http-equiv="Content-Security-Policy".*?>/, "")
		.replace("<style>/*THEME*/</style>", '<link rel="stylesheet" href="/app.css">')
		.replace("<body>", '<body class="web">')
		.replace('<span class="vendor">Codex</span>', `<nav id="providers" aria-label="切换产品">
			<a href="#/sessions" data-provider="codex">Codex</a>
			<a href="#/claude/sessions" data-provider="claude">Claude Code</a>
		</nav>`)
		.replace("<!--SIDEBAR_TOGGLE-->", '<button class="icon" id="toggleNav" aria-label="切换会话列表" title="切换会话列表"></button>')
		.replace("<!--WEB_CONTROLS-->", `
			<select id="branch" aria-label="选择物理分支" hidden></select>
			<button id="pending" hidden>有新记录，点击更新</button>
			<button id="refresh" class="outline" title="重新读取会话列表和当前会话" aria-label="刷新"><span>刷新</span></button>`)
		.replace("<!--EXPLORER-->", source("./sidebar.html"))
		.replace(/<script id="snapshot"[\s\S]*?<\/script>\s*<script>\/\*CLIENT\*\/<\/script>/, '<script src="/app.js"></script>');
	return new Map([
		["/", { type: "text/html; charset=utf-8", body: html }],
		["/app.js", { type: "text/javascript; charset=utf-8", body: js }],
		["/app.css", { type: "text/css; charset=utf-8", body: source("../replay/theme.css") + "\n" + source("./app.css") }],
	]);
}
