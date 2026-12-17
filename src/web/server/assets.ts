import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";

/** 本地服务可直接返回的静态资源 */
interface IAsset {
	/** HTTP 响应中包含字符集的内容类型，如 `text/html; charset=utf-8` */
	type: string;

	/** 资源的文本内容 */
	body: string;
}

/**
 * 读取静态模板或样式文件的文本
 * @param relative 相对于当前模块的资源路径，如 `../client/sidebar.html`
 */
function source(relative: string): string {
	return readFileSync(new URL(relative, import.meta.url), "utf8");
}

/** 构建按请求路径索引的网页、脚本和样式资源 */
export function assets(): Map<string, IAsset> {
	// 启动时把浏览器入口打包到内存，供后续请求复用
	const result = buildSync({
		entryPoints: [join(import.meta.dirname, "../client/app.ts")], platform: "browser",
		bundle: true, minify: true, write: false, target: "es2023", legalComments: "inline",
	});
	const js = result.outputFiles[0]?.text;
	if (!js) throw new Error("构建前端失败");

	// 复用离线回放模板，添加目录控件并将内嵌数据和脚本替换为外部脚本入口
	const html = source("../../replay/index.html")
		.replace(/<meta http-equiv="Content-Security-Policy".*?>/, "")
		.replace("<style>/*THEME*/</style>", '<link rel="stylesheet" href="/app.css">')
		.replace("<body>", '<body class="web">')
		.replace('<span class="vendor">Codex</span>', '<nav id="providers" aria-label="切换智能体"></nav>')
		.replace("<!--SIDEBAR_TOGGLE-->", '<button class="icon" id="toggleNav" aria-label="切换会话列表" title="切换会话列表"></button>')
		.replace("<!--WEB_CONTROLS-->", `
			<select id="branch" aria-label="选择物理分支" hidden></select>
			<button id="pending" hidden>有新记录，点击更新</button>
			<button id="refresh" class="outline" title="重新读取会话列表和当前会话" aria-label="刷新"><span>刷新</span></button>`)
		.replace("<!--EXPLORER-->", source("../client/sidebar.html"))
		.replace(/<script id="snapshot"[\s\S]*?<\/script>\s*<script>\/\*CLIENT\*\/<\/script>/, '<script src="/app.js"></script>');

	// 只向浏览器提供这三个固定路径的资源
	return new Map([
		["/", { type: "text/html; charset=utf-8", body: html }],
		["/app.js", { type: "text/javascript; charset=utf-8", body: js }],
		["/app.css", { type: "text/css; charset=utf-8", body: source("../../replay/theme.css") + "\n" + source("../client/app.css") }],
	]);
}
