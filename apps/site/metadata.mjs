/** GitHub Pages 的公开根地址，静态页面的分享卡片不能依赖浏览器解析相对路径 */
export const published = "https://georgehuan1994.github.io/Agent-Insights/";

// 不将演示场景、嵌入组件、活动定位或语言参数作为独立索引页
const pages = {
	"": {
		en: {
			title: "Agent Insights · Coding agent timelines and local session replay",
			description: "Replay Codex, Claude Code, and GitHub Copilot sessions locally. Trace tool calls, subagents, and code changes on an interactive timeline."
		},
		"zh-CN": {
			title: "Agent Insights · 在本机复盘编程助手的执行过程",
			description: "用交互式时间轴回放 Codex、Claude Code 和 GitHub Copilot 的本地会话，查看助手读了哪些文件、调用了哪些工具、修改了哪些代码。"
		}
	},
	"demo/": {
		en: {
			title: "Agent Insights demo · Explore 12 coding agent sessions",
			description: "Trace a failing test through context compaction, a one-line fix, and a passing retest. Try 12 simulated sessions in your browser, no installation required."
		},
		"zh-CN": {
			title: "Agent Insights 在线演示 · 体验 12 段编程助手会话",
			description: "从测试失败追踪到上下文压缩、代码修改和复测通过。无需安装，在浏览器中探索 12 段模拟的游戏开发会话。"
		}
	},
	"docs/": {
		en: {
			title: "Agent Insights user guide · Investigate unexpected agent behavior",
			description: "Use interactive examples to check file reads, find a command by its output, and see which instructions survived context compaction."
		},
		"zh-CN": {
			title: "Agent Insights 使用指南 · 排查编程助手的意外行为",
			description: "通过交互示例学习如何核对文件读取范围、从输出反查命令，以及确认上下文压缩后保留了哪些用户指令。"
		}
	}
};

const imageAlt = {
	en: "Agent Insights timeline showing a failed test, context compaction, a shader edit, and a passing retest",
	"zh-CN": "Agent Insights 时间轴显示测试失败、上下文压缩、着色器修改和复测通过"
};

/**
 * 为同一入口的两种语言生成稳定地址，沿用所在目录的脚本、样式和演示数据
 * @param path 页面目录，如 `docs/`
 * @param lang 页面语言
 */
function address(path, lang) {
	return published + path + (lang === "en" ? "" : "zh-CN.html");
}

/**
 * 中文链接直接使用静态中文页，英文链接用显式参数覆盖曾保存的中文偏好
 * @param lang 目标界面的语言
 * @param params 原链接的查询参数，如 `{ scene: "taa-edit" }`
 */
export function entry(lang, params) {
	const query = new URLSearchParams(params);
	if (lang === "zh-CN") {
		query.delete("lang");
		return query.size ? "zh-CN.html?" + query : "zh-CN.html";
	}
	query.set("lang", "en");
	return "?" + query;
}

/**
 * 为不执行脚本的分享平台和搜索引擎直接输出本语言的完整页面信息
 * @param path 相对站点根目录的页面目录
 * @param lang 初始 HTML 的语言
 */
export function metadata(path, lang) {
	const url = address(path, lang);
	const en = address(path, "en");
	const zh = address(path, "zh-CN");
	const image = published + "social-preview.png";
	const { title, description } = pages[path][lang];
	const chinese = lang === "zh-CN";
	const alt = imageAlt[lang];
	return `<title>${title}</title>
	<meta name="description" content="${description}">
	<link rel="canonical" href="${url}">
	<link rel="alternate" hreflang="en" href="${en}">
	<link rel="alternate" hreflang="zh-CN" href="${zh}">
	<link rel="alternate" hreflang="x-default" href="${en}">
	<meta property="og:type" content="website">
	<meta property="og:site_name" content="Agent Insights">
	<meta property="og:locale" content="${chinese ? "zh_CN" : "en_US"}">
	<meta property="og:locale:alternate" content="${chinese ? "en_US" : "zh_CN"}">
	<meta property="og:url" content="${url}">
	<meta property="og:title" content="${title}">
	<meta property="og:description" content="${description}">
	<meta property="og:image" content="${image}">
	<meta property="og:image:type" content="image/png">
	<meta property="og:image:width" content="1280">
	<meta property="og:image:height" content="640">
	<meta property="og:image:alt" content="${alt}">
	<meta name="twitter:card" content="summary_large_image">
	<meta name="twitter:title" content="${title}">
	<meta name="twitter:description" content="${description}">
	<meta name="twitter:image" content="${image}">
	<meta name="twitter:image:alt" content="${alt}">
	<script>
	// 旧版语言参数、保存的偏好和工作台内切换语言都以最终的文档语言为准
	{
		const html = document.documentElement;
		let current = html.lang;
		const copy = ${JSON.stringify(pages[path])};
		const alt = ${JSON.stringify(imageAlt)};
		new MutationObserver(() => {
			const lang = html.lang.startsWith("zh") ? "zh-CN" : "en";
			if (lang === current) return;
			current = lang;
			const { title, description } = copy[lang];
			const url = document.head.querySelector('link[hreflang="' + lang + '"]').href;
			document.title = title;
			document.head.querySelector('link[rel="canonical"]').href = url;
			for (const [key, value] of Object.entries({
				title, description, url, "image:alt": alt[lang],
				locale: lang === "en" ? "en_US" : "zh_CN",
				"locale:alternate": lang === "en" ? "zh_CN" : "en_US"
			})) {
				for (const tag of document.head.querySelectorAll('meta[name="' + key + '"], meta[property="og:' + key + '"], meta[name="twitter:' + key + '"]')) tag.content = value;
			}
		}).observe(html, { attributeFilter: ["lang"] });
	}
	</script>`;
}

/** 只列出独立静态入口，语言互链由各页的 hreflang 声明 */
export function sitemap() {
	const urls = Object.keys(pages).flatMap(path => ["en", "zh-CN"].map(lang => address(path, lang)));
	return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(url => "\t<url><loc>" + url + "</loc></url>").join("\n")}
</urlset>
`;
}
