import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Marked, Renderer } from "marked";
import { highlightTokens } from "../workbench/inspector-code.tsx";
import { buildWorkbench } from "../../scripts/workbench.mjs";
import { exportDemo } from "../../scripts/export-demo.ts";
import { readTrace } from "./trace.mjs";
import { renderTrace } from "./timeline.mjs";

const source = resolve("apps/site");
const site = join(source, "dist");
const demo = join(site, "demo");
const data = join(demo, "data");
const repository = "https://github.com/georgehuan1994/Agent-Insights";
const published = "https://georgehuan1994.github.io/Agent-Insights/";
const fromWorkbench = createRequire(new URL("../workbench/package.json", import.meta.url));
const { renderToStaticMarkup } = fromWorkbench("react-dom/server");

// 两种文字共用稳定的章节标识，正文改名时已有书签仍可定位
const anchors = [
	"quick-start", "demo-sessions", "local-sessions", "local-development", "review-a-task",
	"examples", "claude-code", "codex", "copilot", "find-an-action", "session-images", "tool-results", "search-context",
	"unexpected-activity", "repeated-searches", "file-reads", "memory", "compare-runs", "timing",
	"codex-context", "navigation", "settings"
];

/** 获取部署提交的短标识，源码压缩包或有未提交改动的本机预览不冒充线上版本 */
function revision() {
	if (/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA ?? "")) return process.env.GITHUB_SHA.slice(0, 8);
	try {
		if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()) return "local";
		return execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { encoding: "utf8" }).trim();
	} catch {
		return "local";
	}
}

/**
 * 读取仓库内的文本，统一换行以免不同平台生成不同的标题锚点
 * @param path 源文件相对仓库根目录的路径
 */
function read(path) {
	return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
}

/**
 * 从指定语言的 README 提取快速开始，保留原始段落、代码块和旧书签
 * @param path 当前语言的 README 路径
 * @param lang 站点语言，决定双语标题中展示的部分
 */
function readQuickStart(path, lang) {
	// 用固定书签划定范围，允许中英文标题分别改名
	const quick = read(path).match(/^<a name="快速开始"><\/a>[\s\S]*?(?=^<a name="复盘一次任务"><\/a>)/m)?.[0];
	if (!quick) throw new Error(path + " 缺少快速开始章节");
	const body = [];
	const commands = [];
	const legacy = [];
	let aliases = [];
	for (const token of new Marked().lexer(quick)) {
		// 合并同一标题前的多个旧书签，渲染时统一放在目标标题内
		const names = token.raw.trimEnd().split("\n").map(line => line.match(/^<a name="([\p{L}\p{N}-]+)"><\/a>$/u)?.[1]);
		if (names.every(Boolean)) {
			aliases.push(...names);
			continue;
		}

		// 单语标题直接沿用，旧版双语标题仍按当前站点语言选取
		if (token.type === "heading") {
			const pair = token.text.split(" · ");
			if (pair.length > 2 || pair.some(text => !text.trim())) throw new Error(path + " 章节标题格式无效 " + token.text);
			if (!aliases.length) throw new Error(path + " 缺少章节书签 " + token.text);
			legacy.push(aliases);
			aliases = [];
			body.push(pair.length === 1 ? token.raw : token.raw.replace(token.text, pair[lang === "en" ? 1 : 0]));
			continue;
		}

		if (token.type === "code") commands.push([token.lang, token.text]);
		body.push(token.raw);
	}

	if (aliases.length || legacy.length !== anchors.indexOf("review-a-task")) throw new Error(path + " 快速开始的章节书签与站点不一致");
	return { markdown: body.join("").trim() + "\n\n", commands, legacy };
}

/** 校对两种语言的章节层次，并记录既有中文标题链接，兼容原来的外部分享地址 */
function readGuide() {
	// 两份 README 独立维护，安装步骤和已分享的链接应在切换语言后保持一致
	const quickZh = readQuickStart("README.zh-CN.md", "zh-CN");
	const quickEn = readQuickStart("README.md", "en");
	if (!isDeepStrictEqual(quickZh.commands, quickEn.commands)) throw new Error("请同步更新两份 README 快速开始的命令");
	if (!isDeepStrictEqual(quickZh.legacy, quickEn.legacy)) throw new Error("请同步更新两份 README 快速开始的书签");

	const chinese = quickZh.markdown + read("docs/workbench.md").replace(/^# 工作台使用指南\s+\[返回首页\]\(\.\.\/README\.zh-CN\.md\)\s+/, "## 如何复盘一次任务\n\n");
	const english = quickEn.markdown + read(join(source, "guide.en.md"));
	const headings = markdown => new Marked().lexer(markdown).filter(token => token.type === "heading");
	const zh = headings(chinese);
	const en = headings(english);
	if (zh.length !== anchors.length || en.length !== anchors.length || zh.some((item, i) => item.depth !== en[i].depth)) {
		throw new Error("请同步更新中英文指南及其章节锚点");
	}
	const legacy = zh.map((item, i) => quickZh.legacy[i] ?? [item.text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replaceAll(" ", "-")]);
	const ids = anchors.concat(legacy.flat());
	if (new Set(ids).size !== ids.length) throw new Error("章节锚点重复");
	return { en: english, "zh-CN": chinese, legacy };
}

/**
 * 复用工作台的命令词法规则生成静态高亮，原始命令保留在 code 的文本节点中
 * @param text 供读者复制的命令，多行命令保留原有换行
 * @param t 按当前页面语言选取标签
 */
function terminal(text, t) {
	const label = t("Copy command", "复制命令");
	return `<div class="terminal">
		<pre><code class="language-sh">${renderToStaticMarkup(highlightTokens(text, "command"))}</code></pre>
		<button type="button" aria-label="${label}" title="${label}">
			<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M4 16H3V3h12v1"/></svg>
		</button>
		<span role="status"></span>
	</div>`;
}

/**
 * 为每章生成独立的吸顶范围、目录和教学组件
 * @param content 两种语言的正文和原始中文标题锚点
 * @param preview 构建版本
 * @param lang 当前页面的语言
 * @param t 按当前页面语言选取标签
 */
function guide(content, preview, lang, t) {
	const renderer = new Renderer();
	const toc = [];
	let index = 0;
	const scenes = new Map([
		["taa-search", t("Activity search", "活动搜索")],
		["taa-read", t("Tool call details", "工具调用详情")],
	]);

	// 目录始终定位章节的自然起点，避免已吸顶的标题影响锚点和滚动判断
	renderer.heading = function({ tokens, depth }) {
		const alias = content.legacy[index].map(name => `<span id="${name}" class="alias" aria-hidden="true"></span>`).join("");
		const id = anchors[index++];
		const label = this.parser.parseInline(tokens);
		const link = `<a href="#${id}">${label}</a>`;
		if (depth === 3) return `<h3 id="${id}">${alias}${link}</h3>\n`;
		const end = toc.length ? "</section>" : "";
		toc.push(link);
		return `${end}<section class="chapter" id="${id}">${alias}<h2>${link}</h2>\n`;
	};

	// 同页链接使用稳定锚点，GitHub 文档保持原始章节名
	renderer.link = function(token) {
		let href = token.href;
		if (href.startsWith("docs/workbench.md#")) href = href.slice(href.indexOf("#"));
		if (href.startsWith("#")) {
			const name = decodeURIComponent(href.slice(1));
			const anchor = anchors[content.legacy.findIndex(aliases => aliases.includes(name))];
			if (!anchor) throw new Error("找不到指南中的章节 " + href);
			href = "#" + anchor;
		} else if (href.startsWith(published + "demo/")) {
			const query = new URL(href).searchParams;
			query.set("lang", lang);
			href = "../demo/?" + query;
		} else if (href.endsWith(".md") || href.includes(".md#")) {
			// README 中的文档链接从仓库根目录出发，指南正文则以 docs 目录为起点
			href = repository + "/blob/main/docs/" + href.replace(/^docs\//, "");
		}
		return Renderer.prototype.link.call(this, { ...token, href });
	};
	renderer.code = function(token) {
		return /^(sh|bash|shell|powershell)$/.test(token.lang) ? terminal(token.text, t) : Renderer.prototype.code.call(this, token);
	};

	// 只替换独占段落的教学链接，保留普通段落中的演示跳转
	renderer.paragraph = function(token) {
		const link = token.tokens.length === 1 ? token.tokens[0] : undefined;
		const prefix = published + "demo/?scene=";
		if (link?.type !== "link" || !link.href.startsWith(prefix)) return Renderer.prototype.paragraph.call(this, token);
		const scene = link.href.slice(prefix.length);
		const title = scenes.get(scene);
		if (!title) throw new Error("未知或重复的文档示例 " + scene);
		scenes.delete(scene);
		return `<figure id="${scene}">
			<figcaption><span>${t("Try it", "动手试试")}</span>${title}</figcaption>
			<iframe loading="lazy" src="../demo/?embed=${scene}&amp;lang=${lang}" title="${title}"></iframe>
			<noscript><a href="../demo/?scene=${scene}&amp;lang=${lang}">${link.text}</a></noscript>
		</figure>`;
	};
	const article = new Marked({ renderer }).parse(content[lang]);
	if (scenes.size) throw new Error("使用指南缺少交互示例");

	return `<main class="guide wrap" id="main">
		<aside><details open><summary>${t("On this page", "本页目录")}</summary><nav aria-label="${t("Chapters", "章节")}">${toc.join("")}</nav></details>
			<a class="run" href="../demo/?lang=${lang}">${t("Try the demo", "在线试用")} <span>↗</span></a></aside>
		<article><div class="kicker">${t("Documentation", "使用文档")}　/　${preview}</div>
			<h1>${t("Agent Insights user guide", "Agent Insights 使用指南")}</h1>
			<nav class="practice" aria-label="${t("Interactive exercises", "交互练习")}">
				<a href="#taa-read"><small>${t("01 · Tool call details", "练习 01 · 工具调用详情")}</small>${t("How many of the 80 lines did it read?", "请求读取 80 行，实际读了几行？")}<span>↓</span></a>
				<a href="#taa-search"><small>${t("02 · Activity search", "练习 02 · 活动搜索")}</small>${t("Which command returned −320?", "从输出 −320 找到对应的命令")}<span>↓</span></a>
			</nav>
			${article}</section>
		</article>
	</main>`;
}

/**
 * 保留两种语言共用的主页排版，注入本次构建的时间轴和安装命令
 * @param trace 已核对的 TAA 会话时间轴
 * @param lang 当前页面的语言
 * @param t 按当前页面语言选取标签
 */
function home(trace, lang, t) {
	const labels = {
		lang, timeline: renderTrace(trace, lang, t),
		heading: t("Coding agent timelines", "编程助手的执行时间线"),
		description: t("Follow local Codex, Claude Code, and GitHub Copilot conversations. See which files the agent read, what it ran, and what changed.", "在本机复盘 Codex、Claude Code 和 GitHub Copilot 的对话，查看助手读了哪些文件、运行了哪些命令、改了哪些代码。"),
		demo: t("Open demo", "打开在线演示"), examples: t("12 sample sessions, no install", "12 段示例会话，无需安装"),
		guide: t("Interactive guide", "交互指南"), search: t("Activity search", "活动搜索"),
		operations: t("Operations", "操作清单"), compare: t("Check which request finished first", "核对并行请求的返回顺序"),
		findCommand: t("Find the command that returned −320", "找到输出 −320 的那条命令"),
		details: t("Tool call details", "工具详情"), readLines: t("How many lines did the tool actually read?", "请求读取 80 行，实际返回了多少？"),
		timing: t("Timing", "耗时分析"), parallel: t("See when two agents worked in parallel", "核对主助手与子代理的并行时间"),
		local: t("Run locally", "在本机使用"),
		installation: t("After installation, run <code>ainsights</code> to open your sessions in the browser. Your logs stay on your machine.", "安装后运行 <code>ainsights</code>，即可在浏览器里查看本机会话。日志无需上传。"),
		command: terminal("npm install -g @agent-insights/cli", t), instructions: t("Installation guide", "安装说明")
	};
	return read(join(source, "home.html")).replace(/\{\{(\w+)\}\}/g, (_, key) => {
		if (!Object.hasOwn(labels, key)) throw new Error("缺少主页文案 " + key);
		return labels[key];
	});
}

/**
 * 为主页和指南生成同一语言的导航、正文、按钮与版本信息
 * @param docs 是否生成指南，决定资源相对层级
 * @param version 当前预览对应的提交标识
 * @param content 指南的双语正文或主页时间轴
 * @param lang 当前页面的语言
 */
function layout(docs, version, content, lang) {
	const root = docs ? "../" : "./";
	const t = (english, chinese) => lang === "en" ? english : chinese;
	const other = t("zh-CN", "en");
	const preview = version === "local" ? t("Local preview", "本地预览") : t("Preview of main", "main 预览") + " · " + version;
	const title = docs ? t("User guide · Agent Insights", "使用指南 · Agent Insights") :
		t("Agent Insights · Coding agent timelines", "Agent Insights · 编程助手的执行时间线");
	const description = t("Explore Codex, Claude Code, and GitHub Copilot sessions. Inspect tool calls, subagents, code changes, and tests in your browser.",
		"在浏览器中复盘 Codex、Claude Code 和 GitHub Copilot 的会话，查看工具调用、子代理、代码改动与测试结果。");
	const body = docs ? guide(content, preview, lang, t) : home(content, lang, t);
	const install = t("Install", "本机安装");
	const html = `<a class="skip" href="#main">${t("Skip to content", "跳至正文")}</a>
<header><nav class="wrap" aria-label="${t("Main", "主导航")}">
	<a class="brand" href="${root}?lang=${lang}"><img src="${root}mark.svg" width="32" height="32" alt="">Agent Insights</a>
	<a class="doc-link" href="${root}docs/?lang=${lang}"${docs ? ' aria-current="page"' : ""}>${t("User guide", "使用指南")}</a>
	<a class="github" href="${repository}" aria-label="${t("GitHub repository", "GitHub 仓库")}">
		<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor" aria-hidden="true"><path d="M12 .6a11.7 11.7 0 0 0-3.7 22.8c.6.1.8-.25.8-.56v-2.2c-3.25.7-3.94-1.39-3.94-1.39-.52-1.36-1.3-1.72-1.3-1.72-1.06-.73.09-.72.09-.72 1.17.08 1.8 1.2 1.8 1.2 1.05 1.8 2.75 1.28 3.42.98.11-.76.41-1.28.74-1.57-2.6-.3-5.34-1.3-5.34-5.8 0-1.29.47-2.34 1.22-3.16-.12-.3-.53-1.5.12-3.12 0 0 .99-.32 3.23 1.2a11.3 11.3 0 0 1 5.88 0c2.24-1.52 3.22-1.2 3.22-1.2.65 1.62.24 2.82.12 3.12.76.82 1.22 1.87 1.22 3.16 0 4.51-2.75 5.5-5.36 5.8.42.36.79 1.08.79 2.18v3.24c0 .32.21.67.81.56A11.7 11.7 0 0 0 12 .6Z"/></svg><span>GitHub</span>
	</a>
	<a class="language" href="?lang=${other}" lang="${other}" hreflang="${other}" aria-label="${t("切换为简体中文", "Switch to English")}">
		<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
			<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4.2" ry="9.5"/><path d="M2.5 12h19"/>
		</svg>${t("简体中文", "English")}
	</a>
	${docs ? `<a class="launch" href="../demo/?lang=${lang}">${t("Try demo", "在线试用")} <span>↗</span></a>` :
		`<a class="install" href="#install">${install} ↓</a>`}
</nav></header>
${body}
<footer class="wrap"><span>Agent Insights　/　${preview}</span>
	<a href="${repository}/blob/main/LICENSE">${t("MIT license", "MIT 许可")}</a>
	<a href="${root}docs/?lang=${lang}#local-sessions">${install}</a>
	<a href="${repository}/issues">${t("Report an issue", "反馈问题")} ↗</a>
</footer>`;
	return { title, description, html };
}

/**
 * 默认输出英文页面，中文保存在惰性模板内，首次排版前只挂载读者选择的语言
 * @param docs 是否生成使用指南
 * @param version 预览版本标识
 * @param content 已校对的双语正文或时间轴
 */
function page(docs, version, content) {
	const root = docs ? "../" : "./";
	const en = layout(docs, version, content, "en");
	const zh = layout(docs, version, content, "zh-CN");
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta name="description" content="${en.description}">
	<title>${en.title}</title>
	<link rel="icon" href="${root}mark.svg">
	<link rel="stylesheet" href="${root}site.css">
	<script type="module" src="${root}site.js"></script>
</head>
<body class="${docs ? "manual" : "home"}">
${en.html}
<template id="zh-CN" data-title="${zh.title}" data-description="${zh.description}">${zh.html}</template>
<script>
	// 链接指定的语言优先，禁用存储时也可通过链接切换
	const requested = new URLSearchParams(location.search).get("lang");
	let language = requested === "zh-CN" ? "zh-CN" : "en";
	try {
		const key = "agent-insights.site.language";
		if (requested === "en" || requested === "zh-CN") localStorage.setItem(key, language);
		else if (localStorage.getItem(key) === "zh-CN") language = "zh-CN";
	} catch {}
	const chinese = document.getElementById("zh-CN");
	if (language === "zh-CN") {
		document.documentElement.lang = language;
		document.title = chinese.dataset.title;
		document.querySelector('meta[name="description"]').content = chinese.dataset.description;
		document.body.replaceChildren(chinese.content);
	} else chinese.remove();
</script>
</body></html>\n`;
}

/**
 * 从已导出的同一批演示会话生成产品主页和文档，排版调整时可复用已有快照
 * @param version 当前站点的提交短标识
 */
export function writePages(version) {
	mkdirSync(join(site, "docs"), { recursive: true });
	writeFileSync(join(site, "index.html"), page(false, version, readTrace(data)));
	writeFileSync(join(site, "docs/index.html"), page(true, version, readGuide()));
	for (const name of ["site.css", "mark.svg"]) cpSync(join(source, name), join(site, name));
	cpSync(join(source, "site.mjs"), join(site, "site.js"));
}

if (import.meta.main) {
	// 复用 CLI 构建的时间轴子页面，单独保留浏览器运行库的第三方许可
	const version = revision();
	await buildWorkbench(demo, version);
	cpSync("dist/web/flame", join(demo, "flame"), { recursive: true });
	const sqlite = dirname(fromWorkbench.resolve("@sqlite.org/sqlite-wasm/package.json"));
	cpSync(join(sqlite, "LICENSE.md"), join(demo, "SQLITE-WASM-LICENSE.md"));

	// 主页只摘取已经过公开校验的活动，初次访问无需下载 SQLite 或启动工作台
	await exportDemo(data);
	writePages(version);
}
