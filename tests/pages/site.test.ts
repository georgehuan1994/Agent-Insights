import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, test, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { preview, type PreviewServer } from "vite";
import { formatTokens } from "../../apps/workbench/flame/format.js";
import { executablePath } from "../chromium.js";

const { verifyTimeline } = await import(new URL("../../scripts/verify-timeline.mjs", import.meta.url).href);

// 读数和时间来自本次导出的合成快照，演示内容改变时仍校验界面与来源一致
const { readTrace } = await import(new URL("../../apps/site/trace.mjs", import.meta.url).href);
const { renderTrace } = await import(new URL("../../apps/site/timeline.mjs", import.meta.url).href);
const trace = readTrace("apps/site/dist/demo/data");
const { compaction, models, contexts } = trace;

let server: PreviewServer;
let browser: Browser;
let root: string;

before(async () => {
	// 只提供静态文件，不用 SPA 回退替不存在的资源返回首页
	assert.ok(executablePath, "请通过 CHROME_PATH 指定 Chromium 浏览器");
	server = await preview({
		configFile: false, root: "apps/site", base: "/Agent-Insights/", appType: "mpa",
		preview: { host: "127.0.0.1", port: 0, strictPort: true }
	});
	const address = server.httpServer.address();
	assert.ok(address && typeof address === "object");
	root = "http://127.0.0.1:" + address.port + "/Agent-Insights/";
	browser = await chromium.launch({ executablePath, headless: true });
});

after(async () => {
	await browser?.close();
	await server?.close();
});

/**
 * 监视页面、嵌入实例、弹出标签页和查询线程，捕获静态站点误用本机接口的请求
 * @param t 为当前测试管理独立浏览上下文
 */
async function visit(t: TestContext) {
	const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 960 } });
	context.setDefaultTimeout(8000);
	const requests: string[] = [];
	const errors: string[] = [];
	context.on("request", request => {
		const url = request.url();
		if (!url.startsWith(root) || url.includes("/api/") || request.method() !== "GET") errors.push(url);
		requests.push(url);
	});
	context.on("response", response => {
		if (response.status() >= 400) errors.push(response.status() + " " + response.url());
	});
	context.on("weberror", event => errors.push(event.error().message));
	t.after(async () => {
		await context.close();
		assert.deepEqual(errors, []);
	});
	return { page: await context.newPage(), requests };
}

test("禁用脚本时六个中英文入口仍提供正文、分享卡片和对应的站点地图地址", async t => {
	const page = await browser.newPage({ javaScriptEnabled: false });
	t.after(() => page.close());
	const published = "https://georgehuan1994.github.io/Agent-Insights/";
	const image = published + "social-preview.png";
	const urls: string[] = [];

	// 直接访问每种语言的静态路径，避免切换语言的脚本掩盖原始页面缺失的内容
	for (const path of ["", "docs/", "demo/"]) {
		const en = published + path, zh = en + "zh-CN.html";
		for (const [lang, url] of [["en", en], ["zh-CN", zh]] as const) {
			urls.push(url);
			assert.equal((await page.goto(root + url.slice(published.length)))?.status(), 200);
			assert.equal(await page.locator("html").getAttribute("lang"), lang);
			const text = await page.locator(path === "demo/" ? "body noscript" : "main h1").innerText();
			assert.ok(text.trim() && /\p{Script=Han}/u.test(text) === (lang === "zh-CN"), url);

			// 规范地址指向当前语言，未匹配语言的读者使用英文目录入口
			const head = page.locator("head");
			assert.equal(await head.locator('link[rel="canonical"]').getAttribute("href"), url);
			for (const [language, href] of Object.entries({ en, "zh-CN": zh, "x-default": en })) {
				assert.equal(await head.locator(`link[rel="alternate"][hreflang="${language}"]`).getAttribute("href"), href);
			}

			// 两种分享卡片复用当前页的标题、摘要和同一幅产品图
			const title = await page.title();
			const description = await head.locator('meta[name="description"]').getAttribute("content");
			const alt = await head.locator('meta[property="og:image:alt"]').getAttribute("content");
			assert.ok(title.trim() && description?.trim() && alt?.trim(), url);
			const tags = {
				"og:url": url, "og:type": "website", "og:locale": lang === "en" ? "en_US" : "zh_CN",
				"og:title": title, "og:description": description, "og:image": image,
				"og:image:type": "image/png", "og:image:width": "1280", "og:image:height": "640",
				"twitter:card": "summary_large_image", "twitter:title": title, "twitter:description": description,
				"twitter:image": image, "twitter:image:alt": alt
			};
			for (const [key, value] of Object.entries(tags)) {
				const attribute = key.startsWith("og:") ? "property" : "name";
				assert.equal(await head.locator(`meta[${attribute}="${key}"]`).getAttribute("content"), value, url + " " + key);
			}
		}
	}

	// 从预览服务读取实际发布的地图和 PNG，排除重复地址、额外场景链接及图片路径错误
	const sitemap = await page.request.get(root + "sitemap.xml");
	assert.ok(sitemap.ok());
	const locations = await page.evaluate(xml => {
		const doc = new DOMParser().parseFromString(xml, "application/xml");
		if (doc.querySelector("parsererror")) throw new Error("站点地图 XML 格式错误");
		return Array.from(doc.querySelectorAll("urlset > url > loc"), node => node.textContent?.trim());
	}, await sitemap.text());
	assert.deepEqual(locations.sort(), urls.sort());

	// 直接检查 PNG 文件头中的宽高，避免只验证网页声明的尺寸
	const response = await page.request.get(root + "social-preview.png");
	assert.ok(response.ok());
	assert.equal(response.headers()["content-type"], "image/png");
	const png = await response.body();
	assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 640]);
});

test("首页用量默认显示输入与主助手估算，切换柱图不改变回放位置和上下文", async t => {
	const { page, requests } = await visit(t);
	await page.goto(root + "?lang=zh-CN");
	const metric = page.getByRole("combobox", { name: "切换 Token 指标" });
	const selected = page.locator('button[data-tool][aria-pressed="true"]');
	const context = page.locator(".context>span small");
	const bars = page.locator(".reading");
	const after = models.find((model: {
		/** 模型用量采样点相对会话起点的时间，单位为毫秒 */
		start: number;
	}) => model.start >= compaction.end);
	assert.equal(await metric.inputValue(), "input");
	assert.match(await page.locator(".trace-head").innerText(), /模拟会话节选/);
	assert.equal(await bars.first().innerText(), formatTokens(models[0].input));
	assert.equal(await page.locator(".turn span").first().innerText(), String(trace.turns[0].number).padStart(2, "0"));
	assert.ok(trace.window[0] > 0 && contexts[0].start < trace.window[0]);
	assert.equal(await bars.and(page.locator(".child")).count(), 4);
	assert.equal(await context.innerText(), "约 " + formatTokens(after.input));
	const description = await page.locator(".context-plot").getAttribute("aria-label");
	assert.ok(description?.endsWith(["约 " + formatTokens(contexts[0].value), formatTokens(compaction.before),
		formatTokens(compaction.after), "约 " + formatTokens(contexts.at(-1).value)].join(" → ")));
	assert.equal(await page.locator(".context-plot .estimated").count(), 2);
	assert.equal(await page.locator(".context-plot .measured").count(), 1);

	// 第三次用量上报晚于对应的模型活动，柱图和占用曲线都应采用真实读数时刻
	const tooltip = await bars.nth(2).getAttribute("title");
	assert.ok(tooltip?.includes(models[2].start / 1000 + " s") && tooltip.includes("输入 " + models[2].input) &&
		tooltip.includes("输出 " + models[2].output));

	// 原生下拉框的方向键在不同系统上可能仅展开候选，明确选择输出后核对柱图与回放位置
	await metric.selectOption("output");
	assert.equal(await metric.inputValue(), "output");
	assert.equal(await bars.first().innerText(), formatTokens(models[0].output));
	assert.equal(await context.innerText(), "约 " + formatTokens(after.input));
	assert.equal(await selected.getAttribute("data-scene"), "taa-edit");

	// 选择子代理的调用时仍然查看主助手的窗口，窄屏只省略冲突的数字
	await page.locator('button[data-child="true"]').first().click();
	assert.equal(await context.innerText(), "约 " + formatTokens(models[2].input));
	await page.setViewportSize({ width: 390, height: 844 });
	await metric.selectOption("input");
	await page.waitForFunction(() => {
		const labels = Array.from(document.querySelectorAll(".reading .input"))
			.filter(item => getComputedStyle(item).visibility === "visible").map(item => item.getBoundingClientRect());
		return labels.length > 1 && labels.every((box, i) => !i || box.left >= labels[i - 1]!.right);
	});
	assert.equal(await bars.count(), 14);
	assert.equal(requests.some(url => /\/demo\/|\.sqlite|\.wasm/.test(url)), false);
});

test("首页的单点压缩只示意落差，缺少可比实测时保留已有时间和读数", async () => {
	// 改变同一段节选的可用证据，确保展示层也不根据耗时倒推起点
	const browserPage = await browser.newPage();
	try {
		const render = (fields: Record<string, unknown>) => renderTrace({ ...trace, compaction: { ...compaction, ...fields } },
			"zh-CN", (_en: unknown, zh: unknown) => zh);
		const point = render({ start: compaction.end, stage: "checkpoint" });
		assert.doesNotMatch(point, /class="compaction-band"/);
		await browserPage.setContent(point);
		assert.equal(await browserPage.locator(".bridge").evaluate(node => node.getBoundingClientRect().width), 18);
		assert.equal(await browserPage.locator(".compactions button").getAttribute("data-time"), compaction.end / 1000 + " s");

		for (const fields of [{ before: undefined }, { beforeQuality: "estimated" }, { beforeQuality: "response" }]) {
			const partial = render(fields);
			assert.match(partial, /class="compaction-band"/);
			assert.doesNotMatch(partial, /class="bridge"|释放 [\d,]+ Token|自动压缩 · −/);
		}
	} finally {
		await browserPage.close();
	}
});

test("首页的压缩标记按时间参加回放，打开工作台可核对摘要和两条保留消息", async t => {
	const { page, requests } = await visit(t);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(root + "?lang=zh-CN");
	const mark = page.locator('button[data-scene="taa-compaction"]');
	const detail = page.locator("#trace-detail");
	await page.waitForFunction(() => {
		const bounds = document.querySelector(".compactions button")!.getBoundingClientRect();
		return bounds.left >= document.querySelector(".compactions>span")!.getBoundingClientRect().right &&
			bounds.right <= document.querySelector(".scope")!.getBoundingClientRect().right;
	});
	const freed = compaction.before - compaction.after;
	const drop = Math.round(1000 * freed / compaction.before) / 10;
	assert.ok((await mark.innerText()).includes(`自动压缩 · −${drop}% · ${compaction.duration / 1000} s`));
	assert.ok((await mark.getAttribute("title"))?.includes("释放 " + freed.toLocaleString("zh-CN") + " Token"));

	// 色带与斜线使用同一个真实区间，不能把时间戳当成相对节选的宽度
	const plot = (await page.locator(".context-plot").boundingBox())!;
	const band = (await page.locator(".compaction-band").boundingBox())!;
	const bridge = (await page.locator(".bridge").boundingBox())!;
	assert.ok(Math.abs(band.x - plot.x - (compaction.start - trace.window[0]) * plot.width / trace.duration) < 1);
	assert.ok(Math.abs(band.width - compaction.duration * plot.width / trace.duration) < 1);
	assert.ok(Math.abs(bridge.x - band.x) < 1 && Math.abs(bridge.width - band.width) < 1);
	const line = page.locator(".bridge line");
	assert.ok(Number(await line.getAttribute("y1")) < Number(await line.getAttribute("y2")));
	assert.ok(await line.getAttribute("stroke-dasharray"));
	await mark.click();
	assert.equal(await page.locator(".cursor span").innerText(), compaction.end / 1000 + " s");
	assert.equal(await page.locator(".context>span small").innerText(), formatTokens(compaction.after));
	assert.ok((await detail.innerText()).includes(compaction.before.toLocaleString("zh-CN") + " → " + compaction.after.toLocaleString("zh-CN") + " Token"));
	assert.match(await detail.innerText(), /原版测试.*失败.*固定尺寸通过/);
	assert.match(await detail.innerText(), /用户只允许修改坐标换算/);

	// 测试失败后压缩，随后才首次修改
	await mark.press("ArrowLeft");
	assert.equal(await page.locator('.call[aria-pressed="true"]').getAttribute("data-scene"), "taa-failure");
	await page.keyboard.press("ArrowRight");
	assert.equal(await mark.getAttribute("aria-pressed"), "true");
	await page.keyboard.press("ArrowRight");
	assert.equal(await page.locator('.call[aria-pressed="true"]').getAttribute("data-scene"), "taa-edit");
	await page.keyboard.press("ArrowLeft");
	assert.equal(requests.some(url => /\/demo\/|\.sqlite|\.wasm/.test(url)), false);

	// 语言切换后仍选中压缩活动，进入公开快照后按需展开保留消息
	await page.locator(".language").click();
	await page.locator('html[lang="en"]').waitFor({ state: "attached" });
	assert.match(await detail.innerText(), /2 messages kept/);
	assert.equal(await detail.locator("a").getAttribute("href"), "./demo/?scene=taa-compaction&lang=en");
	await page.setViewportSize({ width: 1440, height: 900 });
	await detail.locator("a").click();
	const compression = page.locator("#detail .compaction-details");
	await compression.locator(".compaction-summary pre").filter({ hasText: "尚未修改代码" }).waitFor();
	assert.match(await page.locator("footer").innerText(), /Simulated usage/);
	await compression.locator(".retained-list summary").click();
	const retained = compression.locator(".retained-message pre");
	await retained.nth(1).waitFor();
	assert.equal(await retained.count(), 2);
	assert.match(await retained.first().innerText(), /建议把历史采样换算改用 .*PrevViewSize.*还没改代码。$/);
	assert.match(await retained.last().innerText(), /^只改这处坐标换算/);
});

test("主页时间轴可切换工具并直达真实活动，站内目录和指南锚点可直接访问", async t => {
	const { page, requests } = await visit(t);
	const home = root + "?lang=zh-CN";
	await page.goto(home);
	const links = await page.evaluate(() => Array.from(document.links, link => link.href));
	assert.equal(requests.some(url => /\/demo\/|\.sqlite|\.wasm/.test(url)), false);
	assert.equal(readdirSync("dist/web/assets").some(name => /worker|sqlite|\.wasm/.test(name)), false);
	assert.deepEqual(readdirSync("apps/site/dist").sort(), [
		"demo", "docs", "index.html", "mark.svg", "site.css", "site.js", "sitemap.xml", "social-preview.png", "zh-CN.html"
	]);
	assert.deepEqual(readdirSync("apps/site/dist/docs").sort(), ["index.html", "zh-CN.html"]);
	assert.deepEqual(readdirSync("apps/site/dist/demo/flame").sort(), ["frame.js", "index.html"]);
	const version = await page.locator("footer span").innerText();
	assert.match(version, /本地预览|main 预览 · [a-f0-9]{8}/);

	// 所有工具共用一个证据区，逐项点击时只切换已随主页加载的内容
	const tools = page.locator("button[data-tool]");
	const pressed = page.locator('button[data-tool][aria-pressed="true"]');
	const detail = page.locator("#trace-detail");
	const target = detail.locator("a");
	const initial = requests.length;
	const idsOnTrack = new Set<string>();
	assert.equal(await tools.count(), 13);
	assert.equal(await tools.locator("i.has-result").count(), 13);
	assert.equal(await page.locator(".reading").count(), 14);
	assert.match(await page.locator(".turn").first().innerText(), /先查原因，别改代码/);
	assert.equal(await pressed.getAttribute("data-scene"), "taa-edit");
	assert.match(await detail.innerText(), /PrevViewSize/);
	for (const tool of await tools.all()) {
		const id = await tool.getAttribute("data-tool");
		assert.ok(id && !idsOnTrack.has(id));
		idsOnTrack.add(id);
		await tool.click();
		assert.equal(await pressed.getAttribute("data-tool"), id);
		const scene = await tool.getAttribute("data-scene");
		if (scene === "taa-read") {
			// 首页与工作台都从回执提取行号，不能用请求上限 80 行替代
			assert.equal(await detail.locator(".result").innerText(), "第 1–12 行");
			const read = trace.tools.find((step: {
				/** 演示场景标识，未指定时通过活动位置跳转 */
				scene?: string;
			}) => step.scene === scene);
			assert.ok((await tool.getAttribute("aria-label"))?.includes("返回于 " + read.end / 1000 + " s"));
		}
		const href = await target.getAttribute("href");
		if (scene) assert.equal(href, "./demo/zh-CN.html?scene=" + scene);
		else {
			assert.ok(href && href.startsWith("./demo/zh-CN.html#"));
			const params = new URLSearchParams(new URL(href, root).hash.slice(1));
			assert.match(params.get("entry") ?? "", /^[a-f0-9]{32}$/);
			assert.equal(params.get("entity"), id);
			assert.equal(params.get("tab"), "events");
			assert.equal(params.get("inspect"), "details");
		}
	}
	assert.equal(await page.locator('button[data-tool][data-scene]').count(), 4);
	assert.equal(requests.length, initial);

	// 时间轴展示工具请求，不能借用活动搜索场景定位到对应回执
	const python = tools.filter({ hasText: "python3" });
	await python.click();
	assert.equal(await python.getAttribute("data-scene"), null);
	const requestSequence = await detail.locator(".activity span").first().innerText();
	assert.match(requestSequence, /^#\d+$/);
	const requestId = await python.getAttribute("data-tool");
	await target.click();
	await page.locator("#detail .block").filter({ hasText: "python3" }).first().waitFor();
	assert.equal(await page.locator("#detail .identity .mono").first().innerText(), requestSequence);
	assert.equal(await page.locator('.event[aria-selected="true"]').getAttribute("data-entity"), requestId);
	await page.locator("a.brand").click();
	await page.waitForURL(home);

	// 子代理的工具没有独立教学场景，直链须选中该活动而非主助手派发请求
	const child = page.locator('button[data-tool][data-child="true"]').first();
	await child.click();
	const childId = await child.getAttribute("data-tool");
	await target.click();
	await page.locator("#detail .block").filter({ hasText: "historyExtent" }).first().waitFor();
	assert.equal(await page.locator('.event[aria-selected="true"]').getAttribute("data-entity"), childId);
	await page.locator("a.brand").click();
	await page.waitForURL(home);

	// 对照读取、失败、修改和复测的实际回执，避免跳转到同名的另一次调用
	for (const [name, text] of [
		["read", "return prevUV * ViewSize"], ["failure", "***Failed"],
		["edit", "return prevUV * PrevViewSize"], ["success", "TAA.HistoryUV ... Passed"]
	] as const) {
		await page.locator('button[data-tool][data-scene="taa-' + name + '"]').click();
		assert.equal(await target.getAttribute("href"), "./demo/zh-CN.html?scene=taa-" + name);
		await target.click();
		await page.locator("#detail .block").filter({ hasText: text }).first().waitFor();
		if (name === "read") await verifyTimeline(page);
		await page.locator("a.brand").click();
		await page.waitForURL(home);
	}

	// 窄屏下两次测试使用同一条命令，证据和跳转目标都应随选择更新
	await page.setViewportSize({ width: 360, height: 800 });
	let previous = "";
	for (const scene of ["taa-failure", "taa-success"]) {
		await page.locator('button[data-tool][data-scene="' + scene + '"]').click();
		assert.equal(await pressed.getAttribute("data-scene"), scene);
		assert.equal(await target.getAttribute("href"), "./demo/zh-CN.html?scene=" + scene);
		const evidence = await detail.innerText();
		assert.notEqual(evidence, previous);
		previous = evidence;
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
	}
	await page.locator("a.doc-link").click();
	await page.locator("article h1").waitFor();
	assert.equal(page.url(), root + "docs/zh-CN.html");
	assert.equal(await page.locator("article iframe").count(), 2);
	assert.equal(await page.locator("article img").count(), 0);
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
	const guide = await page.evaluate(() => Array.from(document.links, link => link.href));
	const ids = await page.locator("[id]").evaluateAll(nodes => nodes.map(node => node.id));
	for (const link of [...links, ...guide]) {
		if (!link.startsWith(root)) continue;
		const { pathname, hash } = new URL(link);
		assert.match(pathname, /^\/Agent-Insights\/(docs\/|demo\/)?(zh-CN\.html)?$/);
		if (pathname.includes("/docs/") && hash) assert.ok(ids.includes(decodeURIComponent(hash.slice(1))), link);
	}
});

/**
 * 按用户当前看到的位置点击吸顶导航，不触发自动定位控件造成的半屏滚动
 * @param page 已滚动到目标章节的指南页面
 * @param anchor 切换语言前应保持的示例或章节锚点
 */
async function switchGuideLanguage(page: Page, anchor: string) {
	const link = page.locator('.language[href$="' + anchor + '"]');
	await link.waitFor();
	const box = await link.boundingBox();
	assert.ok(box);
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

test("中文浏览器首次访问默认英文，切换语言保留工具选择和章节链接", async t => {
	const { page } = await visit(t);
	await page.goto(root);
	assert.equal(await page.locator("html").getAttribute("lang"), "en");
	assert.match(await page.title(), /Coding agent timelines/);
	assert.equal(await page.locator(".doc-link").innerText(), "User guide");
	assert.equal(await page.locator(".terminal .tok-program").innerText(), "npm");
	await page.locator('button[data-scene="taa-read"]').click();
	assert.equal(await page.locator("#trace-detail .result").innerText(), "Lines 1–12");

	// 用失败命令区别于默认的修改操作，切换后回执与工作台链接都应指向失败记录
	await page.locator('button[data-scene="taa-failure"]').click();
	await page.locator(".language").click();
	await page.locator('html[lang="zh-CN"]').waitFor({ state: "attached" });
	assert.match(await page.locator("#trace-detail").innerText(), /0% tests passed, 1 tests failed/);
	assert.equal(await page.locator("#trace-detail a").getAttribute("href"), "./demo/zh-CN.html?scene=taa-failure");
	await page.locator(".doc-link").click();
	await page.locator("article h1").waitFor();
	assert.match(await page.title(), /使用指南/);

	// 链接没有语言参数，从偏好恢复中文，切回英文时使用跨语言共用的章节标识
	await page.goto(root + "docs/#timing");
	await page.locator('aside a[href="#timing"][aria-current="location"]').waitFor();
	assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
	assert.equal(await page.locator('meta[property="og:locale"]').getAttribute("content"), "zh_CN");
	assert.equal(await page.locator('meta[property="og:title"]').getAttribute("content"), await page.title());
	await switchGuideLanguage(page, "#timing");
	await page.waitForURL(root + "docs/?lang=en#timing");
	assert.equal(await page.locator("#timing h2").innerText(), "Analyze a time range");
	await page.goto(root + "docs/");
	assert.equal(await page.locator("html").getAttribute("lang"), "en");
});

const quickStartCommands = [
	"npm install -g @agent-insights/cli\nainsights",
	"git clone https://github.com/georgehuan1994/Agent-Insights.git\ncd Agent-Insights\npnpm install --frozen-lockfile"
];

test("快速开始从各自的 README 展示单语正文和相同命令，安装说明和开发步骤可直接定位", async t => {
	const { page } = await visit(t);
	for (const lang of ["zh-CN", "en"]) {
		// 两种语言共用安装与开发章节标识
		const url = root + "docs/?lang=" + lang + "#";
		const quick = page.locator("#quick-start");
		for (const id of ["local-sessions", "local-development"]) {
			await page.goto(url + id);
			assert.equal(await quick.locator("#" + id + ":target").count(), 1);
		}
		assert.equal(await quick.locator("h2").innerText(), lang === "en" ? "Quick start" : "快速开始");
		assert.deepEqual(await quick.locator("h3").allInnerTexts(), lang === "en"
			? ["Live demo", "Local installation", "Local development"]
			: ["在线演示", "本地安装", "本地开发"]);

		// 安装依赖后可选择调试或从终端启动，复制安装命令不会提前启动服务
		const development = quick.locator("#local-development ~ p");
		assert.equal(await development.getByText("F5", { exact: true }).count(), 1);
		assert.equal(await development.getByText("pnpm dev", { exact: true }).count(), 1);

		// 快速开始只展示当前语言的内容
		assert.doesNotMatch(await quick.innerText(), lang === "en" ? /\p{Script=Han}/u : /Open the live demo|Local installation|Local development/);

		// 演示首页与压缩详情各有独立入口，两个链接都应沿用正在阅读的语言
		const link = quick.getByRole("link", { name: lang === "en" ? "Open the live demo" : "打开在线演示", exact: true });
		assert.equal(await link.getAttribute("href"), lang === "en" ? "../demo/?lang=en" : "../demo/zh-CN.html");
		const compaction = quick.getByRole("link", { name: lang === "en" ? /compaction summary/ : /压缩摘要/ });
		assert.equal(await compaction.getAttribute("href"), lang === "en" ? "../demo/?scene=taa-compaction&lang=en" : "../demo/zh-CN.html?scene=taa-compaction");
		assert.equal(await quick.locator('a[href$="/plugins.md"]').getAttribute("href"),
			"https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md");
		assert.deepEqual(await quick.locator(".terminal code").allTextContents(), quickStartCommands);
	}
});

test("指南的命令按词高亮并原样复制，章节标题随滚动交接，短末章在页底正确选中", async t => {
	const { page } = await visit(t);
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto(root + "docs/?lang=zh-CN#local-sessions");

	// 只捕获本页复制结果，不访问操作系统的剪贴板
	await page.evaluate(() => {
		navigator.clipboard.writeText = async text => sessionStorage.setItem("copy", text);
	});
	const blocks = page.locator("#quick-start .terminal");
	assert.deepEqual(await blocks.first().locator(".tok-program").allTextContents(), ["npm", "ainsights"]);
	assert.deepEqual(await blocks.last().locator(".tok-flag").allTextContents(), ["--frozen-lockfile"]);
	for (const [index, command] of quickStartCommands.entries()) {
		const block = blocks.nth(index);
		await block.getByRole("button", { name: "复制命令" }).click();
		await block.getByRole("status").filter({ hasText: "已复制" }).waitFor();
		assert.equal(await page.evaluate(() => sessionStorage.getItem("copy")), command);
	}

	// 从子标题跳到章节中段，真实标题应停在导航栏下方，目录跟随章节的自然位置
	const current = page.locator('aside a[aria-current="location"]');
	for (const id of ["quick-start", "examples"]) {
		if (id === "examples") await page.locator('aside a[href="#examples"]').click();
		await page.evaluate(() => window.scrollBy(0, 150));
		await page.locator('aside a[href="#' + id + '"][aria-current="location"]').waitFor();
		const top = await page.locator("#" + id + " h2").evaluate(element => element.getBoundingClientRect().top);
		const header = await page.locator("body>header").evaluate(element => element.getBoundingClientRect().bottom);
		assert.ok(Math.abs(top - header) < 1);
	}
	await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
	await page.locator('aside a[href="#settings"][aria-current="location"]').waitFor();
	assert.equal(await current.innerText(), "快捷设置与设置页");
	await page.locator('aside a[href="#navigation"]').click();
	await page.locator('aside a[href="#navigation"][aria-current="location"]').waitFor();
	assert.equal(await current.innerText(), "导航与布局");
});

test("手机直达示例时正文占满内容区，换行标题不遮挡示例，切换语言后能用折叠目录跳转", async t => {
	const { page } = await visit(t);
	await page.setViewportSize({ width: 320, height: 800 });
	await page.goto(root + "docs/?lang=en#taa-search");
	const example = page.locator("#taa-search");
	assert.ok(await example.evaluate(figure => {
		const heading = figure.closest("section")!.querySelector("h2")!;
		return figure.getBoundingClientRect().top >= heading.getBoundingClientRect().bottom
			&& figure.clientWidth > innerWidth * 0.8 && document.documentElement.scrollWidth <= innerWidth;
	}));
	await switchGuideLanguage(page, "#taa-search");
	await page.waitForURL(root + "docs/zh-CN.html#taa-search");
	assert.ok(await example.evaluate(figure => figure.getBoundingClientRect().top < innerHeight / 3));
	await page.evaluate(() => window.scrollTo(0, 0));
	await page.locator("aside summary").click();
	await page.locator('aside a[href="#settings"]').click();
	await page.locator('aside a[href="#settings"][aria-current="location"]').waitFor({ state: "attached" });
	assert.equal(await page.locator("aside details").getAttribute("open"), null);
	assert.ok(await page.locator("#settings h2").evaluate(heading => heading.getBoundingClientRect().top < innerHeight));
});

test("时间轴按实际发起顺序回放，方向键和手动选中可以暂停并定位相邻工具", async t => {
	const { page } = await visit(t);
	// 跨轨道按时间穿插的调用采用虚拟时钟，避免真实等待整段回放
	await page.clock.install();
	await page.goto(root + "?lang=zh-CN");
	const play = page.locator(".play");
	const pressed = page.locator('button[data-tool][aria-pressed="true"]');
	const detail = page.locator("#trace-detail");
	await play.click();
	assert.match(await detail.innerText(), /Grep/);
	await page.clock.fastForward(2500);
	assert.equal(await pressed.getAttribute("data-scene"), "taa-read");
	await play.click();
	await page.clock.fastForward(5000);
	assert.equal(await pressed.getAttribute("data-scene"), "taa-read");

	// 派发子代理之后主助手仍在工作，两个请求紧随其后
	await play.click();
	assert.match(await detail.innerText(), /Explore/);
	await page.clock.fastForward(2500);
	assert.match(await detail.innerText(), /CaptureProbe/);
	await pressed.press("ArrowRight");
	assert.match(await detail.innerText(), /1842\.json/);
	assert.equal(await play.getAttribute("aria-pressed"), "false");
	await page.getByRole("button", { name: "下一条活动" }).click();
	assert.equal(await pressed.getAttribute("data-child"), "true");
	await page.getByRole("button", { name: "上一条活动" }).click();
	assert.match(await detail.innerText(), /1842\.json/);
});

test("静态工作台按需打开 12 段会话，支持关联往返、刷新、时间轴和文件差异", { timeout: 60_000 }, async t => {
	const { page, requests } = await visit(t);
	await page.goto(root + "demo/");
	const detail = page.locator("#detail");
	const sessions = page.locator("#catalog [data-entry]");
	const selected = page.locator('.process-activity[aria-current="true"]');
	await detail.locator('.inspector-code[data-kind="source"]').filter({ hasText: "HistoryUV" }).waitFor();
	await page.frameLocator("iframe").locator("canvas").first().waitFor();
	assert.equal(await sessions.count(), 12);
	assert.equal(await page.locator("#catalog .folder").count(), 4);
	assert.equal(requests.filter(url => url.endsWith(".sqlite")).length, 1);
	assert.ok(requests.some(url => url.endsWith(".wasm")));

	// 停留时间超过原本的轮询周期，只有点击关联才会加载 UED 数据
	await page.getByRole("tab", { name: "关联", exact: true }).click();
	const peer = detail.locator(".relation").filter({ hasText: "UED" }).filter({ hasText: "TAAHistory.hlsli" });
	await peer.waitFor();
	const origin = page.url();
	await page.waitForTimeout(5200);
	assert.equal(requests.filter(url => url.endsWith(".sqlite")).length, 1);
	await peer.click();
	await detail.filter({ hasText: "观察" }).filter({ hasText: "TAAHistory.hlsli" }).waitFor();
	assert.equal(requests.filter(url => url.endsWith(".sqlite")).length, 2);
	await page.goBack();
	await peer.waitFor();
	assert.equal(page.url(), origin);
	await page.reload();
	await peer.waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 逐项等待正文与选择同步，防止只切换了标题，仍展示上一段的详情
	const cases = new Map([
		["回滚后角色位置跳变", "correction=+100 mm"],
		["关闭关卡预览窗口后崩溃", "PreviewPanel.cpp:104"],
		["粗糙度贴图导入后偏暗", "0.21586"]
	]);
	for (const row of await sessions.all()) {
		const title = (await row.innerText()).split("\n")[0]!;
		await row.click();
		await row.and(page.locator('[aria-current="true"]')).waitFor();
		await selected.waitFor();
		await detail.locator(".inspector-code").first().waitFor();
		const text = cases.get(title);
		if (text) {
			// Codex 的命令返回由独立回执承载，离线快照也必须能从请求定位到它
			if (title === "回滚后角色位置跳变") await detail.locator('[data-endpoint="receipt"]').click();
			await detail.locator(".inspector-code").filter({ hasText: text }).first().waitFor();
			cases.delete(title);
		}
	}
	assert.equal(cases.size, 0);
	assert.equal(new Set(requests.filter(url => url.endsWith(".sqlite"))).size, 13);

	// 连续切换工作区时，迟到的查询不可覆盖最后选择的编辑历史
	await sessions.nth(1).click();
	await sessions.filter({ hasText: "粗糙度贴图导入后偏暗" }).click();
	await detail.locator(".inspector-code").filter({ hasText: "0.21586" }).first().waitFor();
	await page.getByRole("tab", { name: "文件", exact: true }).click();
	// 明确选择写入后的版本，区分 首个基线与后续实际修改
	const versions = page.locator("#events .file-content");
	await versions.getByText("v1", { exact: true }).waitFor();
	await versions.getByText("v2", { exact: true }).click();
	await versions.getByText(/Usage::Roughness/).first().waitFor();
	assert.equal(page.workers().length, 1);
});

test("静态工作台按操作检索，从统计分母、确认影响和当前语言摘要定位同一批事实", async t => {
	const { page, requests } = await visit(t);
	await page.goto(root + "demo/?scene=taa-read&lang=zh-CN");
	await page.locator("#detail").filter({ hasText: "TAAHistory.hlsli" }).waitFor();

	// 默认视窗只限制展示，统计仍包含前史的六个请求和节选中的十三个请求，执行证据缺失仍标为未知
	const tab = (name: string) => page.getByRole("tab", { name, exact: true }).click();
	await tab("统计");
	const stats = page.locator("#events.stats");
	await stats.getByText(/执行次数未知/).waitFor();
	const coverage = stats.locator(".rate-row").filter({ hasText: "请求终回执覆盖率" });
	await coverage.locator("summary").first().filter({ hasText: "19 / 19" }).click();
	const denominator = coverage.locator(".stat-row").filter({ hasText: "分母" });
	await denominator.locator("summary").click();
	const entities = denominator.locator("[data-stat-entity]");
	await entities.first().waitFor();
	assert.equal(await entities.count(), 19);
	const request = await entities.first().getAttribute("data-stat-entity");
	await entities.first().click();
	await page.locator('#detail[data-ready-entity="' + request + '"]').waitFor();

	// 通过操作端的证据语义检索实际文件读取，并由文件视图定位至效果端点
	const query = page.locator("#query");
	await page.getByRole("button", { name: "操作清单", exact: true }).click();
	await query.fill("effect:read file:TAAHistory.hlsli");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await tab("文件");
	const files = page.locator("#events .file-content");
	await files.getByRole("button", { name: /已确认/ }).click();
	await page.locator('[data-endpoint="effect"][aria-current=true]').waitFor();

	// 语言检索触发摘要扫描与统计回查，不把命中行号或搜索原文发送到其他服务
	await query.fill("visible:读取文件");
	await tab("统计");
	await stats.locator(".facts-grid .stat-row summary").filter({ hasText: "工具请求" }).waitFor();
	assert.equal(requests.filter(url => url.endsWith(".sqlite")).length, 1);
});

test("旧版站点清单不得触发旧数据库下载，更新清单后允许原地重试", async t => {
	const { page, requests } = await visit(t);
	await page.route("**/manifest.json", async route => {
		const response = await route.fetch();
		const manifest = await response.json();
		await route.fulfill({ response, json: { ...manifest, schema: manifest.schema - 1 } });
	});
	await page.goto(root + "demo/");
	const retry = page.getByRole("button", { name: "重试" });
	await retry.waitFor();
	assert.equal(requests.some(url => url.endsWith(".sqlite")), false);
	await page.unroute("**/manifest.json");
	await retry.click();
	await page.locator("#detail").filter({ hasText: "HistoryUV" }).waitFor();
});

test("两个原生组件独立搜索、展开、跳转和还原，手机上也可临时查看详情", async t => {
	const { page } = await visit(t);
	await page.goto(root + "docs/?lang=zh-CN#taa-search");
	const search = page.frameLocator("#taa-search iframe");
	const read = page.frameLocator("#taa-read iframe");
	const query = search.locator("#query");
	const hits = search.locator(".event[data-search=hit]");
	const count = search.locator(".match-count");
	const open = search.getByRole("link", { name: "打开完整演示" });
	const inspect = search.getByRole("button", { name: "查看详情" });
	await hits.last().filter({ hasText: "-320" }).waitFor();
	const history = await page.evaluate(() => window.history.length);
	const preferences = await page.evaluate(() => Object.entries(localStorage));
	assert.equal(await query.inputValue(), "command:python3 output:-320");

	// 教学链接默认选中第二个命中端点，逐次切换应能单独查看请求与回执
	assert.equal(await count.innerText(), "1");
	const position = search.locator(".match-endpoint");
	await position.filter({ hasText: /^端点 2 \/ 2$/ }).waitFor();
	assert.deepEqual(await hits.locator(".match-excerpt mark").allTextContents(), ["python3", "-320"]);
	await query.press("Enter");
	await position.filter({ hasText: /^端点 1 \/ 2$/ }).waitFor();
	await query.press("Enter");
	await position.filter({ hasText: /^端点 2 \/ 2$/ }).waitFor();
	await hits.last().and(search.locator("[aria-selected=true]")).waitFor();
	await inspect.click();
	const dialog = search.getByRole("dialog");
	await dialog.locator("#detail").filter({ hasText: /-320,\s*-180/ }).waitFor();
	await page.keyboard.press("Escape");
	await dialog.waitFor({ state: "hidden" });
	assert.deepEqual(await page.evaluate(() => Object.entries(localStorage)), preferences);

	// 先进入完整演示，核对组合命中定位到结果，URL 不带自由输入内容
	const next = page.waitForEvent("popup");
	await open.click();
	const full = await next;
	await full.locator("#detail").filter({ hasText: "tool.result" }).filter({ hasText: "-320" }).waitFor();
	assert.equal(await full.locator('.event[aria-selected="true"]').getAttribute("data-entity"), await hits.last().getAttribute("data-entity"));
	assert.equal(new URL(full.url()).search, "?lang=zh-CN");
	assert.doesNotMatch(full.url(), /embed|python3|-320/);
	await full.close();

	// 快速改词与空结果时，旧查询不能留下可跳转的对象
	await query.fill("command:ctest");
	await count.filter({ hasText: /^2$/ }).waitFor();
	await query.press("Enter");
	await count.filter({ hasText: /^1 \/ 2$/ }).waitFor();
	await query.fill("output:-320");
	await query.fill("command:ctest output:-320");
	await count.filter({ hasText: /^0$/ }).waitFor();
	assert.ok(await inspect.isDisabled());
	assert.match((await open.getAttribute("href"))!, /#entry=[a-f0-9]+$/);

	await page.locator("#taa-read").scrollIntoViewIfNeeded();
	await read.locator("#detail").filter({ hasText: "TAAHistory.hlsli" }).filter({ hasText: /"limit":\s*80/ }).waitFor();
	const readLink = await read.getByRole("link", { name: "打开完整演示" }).getAttribute("href");
	assert.ok(readLink?.startsWith(root + "demo/?lang=zh-CN#"));
	await read.getByRole("tab", { name: "关联", exact: true }).click();
	const related = read.locator("#detail .relation").filter({ hasText: "UED" });
	await related.waitFor();
	await search.getByRole("button", { name: "清除筛选" }).click();
	assert.equal(await query.inputValue(), "");
	await search.getByRole("button", { name: "恢复示例" }).click();
	await hits.last().filter({ hasText: "-320" }).waitFor();
	assert.equal(await query.inputValue(), "command:python3 output:-320");
	assert.ok(await related.isVisible());
	assert.equal(await page.evaluate(() => window.history.length), history);

	// 窄屏使用显式入口，关闭后仍留在原有查询和活动
	await page.setViewportSize({ width: 375, height: 800 });
	await inspect.click();
	await dialog.locator("#detail").filter({ hasText: "-320" }).waitFor();
	await dialog.getByRole("button", { name: "关闭", exact: true }).click();
	await dialog.waitFor({ state: "hidden" });
	assert.equal(await query.inputValue(), "command:python3 output:-320");
	for (const frame of [search, read]) {
		assert.ok(await frame.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth));
	}
});

test("英文指南的搜索和检查器在窄屏可操作，打开工作台或关联记录时保留语言和原始日志", async t => {
	const { page } = await visit(t);
	await page.setViewportSize({ width: 360, height: 800 });
	await page.goto(root + "docs/?lang=en#taa-search");

	// 两个嵌入页都应采用指南指定的英文，打开完整演示时保留活动定位
	for (const id of ["taa-search", "taa-read"]) {
		const section = page.locator("#" + id);
		await section.scrollIntoViewIfNeeded();
		const frame = section.frameLocator("iframe");
		const search = id === "taa-search";
		await frame.locator("html[lang=en]").waitFor();
		if (search) {
			await frame.locator(".event[data-search=hit]").last().filter({ hasText: "-320" }).waitFor();
			assert.ok(await frame.locator("#query").evaluate(input => input.clientWidth >= 180));
			await frame.getByRole("button", { name: "View details" }).click();
			await frame.getByRole("dialog").locator("#detail").filter({ hasText: "-320" }).waitFor();
			await page.keyboard.press("Escape");
			await frame.getByRole("dialog").waitFor({ state: "hidden" });
		} else {
			await frame.locator("#detail").filter({ hasText: "TAAHistory.hlsli" }).waitFor();
		}
		assert.ok(await frame.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth));
		const next = page.waitForEvent("popup");
		await frame.getByRole("link", { name: "Open full demo" }).click();
		const full = await next;
		await full.locator("#detail").filter({ hasText: search ? "tool.result" : "TAAHistory.hlsli" }).waitFor();
		await full.getByRole("tab", { name: "Details", exact: true, selected: true }).waitFor();
		assert.equal(new URL(full.url()).search, "?lang=en");
		assert.match(await full.locator(".crumb").textContent() ?? "", /动态分辨率切换时的 TAA 拖影/);
		await full.close();
	}

	// 跨来源关联通过另一个入口打开 UED，原文档中的检查器应留在关联页签
	const read = page.frameLocator("#taa-read iframe");
	await read.getByRole("tab", { name: "Relations", exact: true }).click();
	const next = page.context().waitForEvent("page");
	await read.locator("#detail .relation").filter({ hasText: "UED" }).click();
	const peer = await next;
	await peer.locator("#detail").filter({ hasText: "Observation" }).filter({ hasText: "TAAHistory.hlsli" }).waitFor();
	assert.equal(new URL(peer.url()).search, "?lang=en");
	await peer.close();
	assert.ok(await read.getByRole("tab", { name: "Relations", selected: true }).isVisible());
});

test("英文场景直达工作台，切换语言保留活动、场景和窄屏搜索输入", async t => {
	const { page } = await visit(t);
	await page.goto(root + "?lang=en");

	// 显式语言覆盖原有偏好，仅打开链接不应改写偏好
	await page.evaluate(() => localStorage.setItem("ai.language", "zh-CN"));
	await page.locator('button[data-tool][data-scene="taa-edit"]').click();
	await page.locator("#trace-detail a").click();
	await page.locator("#detail .block").filter({ hasText: "return prevUV * PrevViewSize" }).first().waitFor();
	await page.getByRole("tab", { name: "Events", exact: true, selected: true }).waitFor();
	assert.equal(new URL(page.url()).search, "?scene=taa-edit&lang=en");
	assert.equal(await page.locator("a.brand").getAttribute("href"), "../?lang=en");
	assert.equal(await page.evaluate(() => localStorage.getItem("ai.language")), "zh-CN");

	// 仅在当前测试页接管剪贴板，分享链接应按原语言定位活动而不再重放教学场景
	await page.evaluate(() => {
		navigator.clipboard.writeText = async text => sessionStorage.setItem("copy", text);
	});
	await page.getByRole("button", { name: "Copy link", exact: true }).click();
	assert.equal(await page.evaluate(() => sessionStorage.getItem("copy")), root + "demo/?lang=en" + new URL(page.url()).hash);

	// 组合命中定位到结果，切换语言前后确认搜索框没有被同一行的操作挤窄
	await page.setViewportSize({ width: 320, height: 800 });
	await page.goto(root + "demo/?scene=taa-search&lang=en");
	const query = page.locator(".browser[data-compact] #query");
	await page.locator(".event[data-search=hit]").last().filter({ hasText: "-320" }).waitFor();
	assert.ok(await query.evaluate(input => input.clientWidth >= 180));
	assert.equal(await query.inputValue(), "command:python3 output:-320");
	await query.fill("command:ctest");
	await page.locator(".match-count").filter({ hasText: /^2$/ }).waitFor();
	await query.press("Enter");
	await page.locator(".match-count").filter({ hasText: /^1 \/ 2$/ }).waitFor();
	const hash = new URL(page.url()).hash;
	assert.match(hash, /entity=/);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("menuitem", { name: "Display language" }).click();
	await page.getByRole("menuitemradio", { name: "简体中文" }).click();
	await page.getByRole("tab", { name: "事件", selected: true }).waitFor();
	assert.equal(new URL(page.url()).pathname, "/Agent-Insights/demo/zh-CN.html");
	assert.equal(await page.locator('meta[property="og:locale"]').getAttribute("content"), "zh_CN");
	assert.equal(new URL(page.url()).search, "?scene=taa-search&lang=zh-CN");
	assert.equal(new URL(page.url()).hash, hash);
	assert.equal(await page.locator("a.brand").getAttribute("href"), "../?lang=zh-CN");
	assert.equal(await query.inputValue(), "command:ctest");
	await page.setViewportSize({ width: 390, height: 800 });
	assert.ok(await query.evaluate(input => input.clientWidth >= 230));
});

test("加载演示目录失败后保留文字说明，用户可在原位重试", async t => {
	const { page } = await visit(t);
	await page.route("**/manifest.json", route => route.abort());
	await page.goto(root + "docs/?lang=zh-CN#taa-search");
	const search = page.frameLocator("#taa-search iframe");
	const retry = search.getByRole("button", { name: "重试" });
	await retry.waitFor();
	assert.ok(await page.locator("article table").filter({ hasText: "command:python3" }).first().isVisible());
	await page.unroute("**/manifest.json");
	await retry.click();
	await search.locator(".event[data-search=hit]").last().filter({ hasText: "-320" }).waitFor();
});

test("静态服务误返 HTML 时拒绝打开错误内容，完整工作台可以重试", async t => {
	const { page } = await visit(t);
	// 模拟代理对不存在的资源回退到首页，即使 HTTP 成功也不能当作 SQLite 打开
	await page.context().route("**/*.sqlite", route => route.fulfill({ status: 200, body: "<html>missing database</html>" }));
	await page.goto(root + "demo/");
	const retry = page.getByRole("button", { name: "重试" });
	await retry.waitFor();
	assert.equal(await page.locator("#detail").count(), 0);
	await page.context().unroute("**/*.sqlite");
	await retry.click();
	await page.locator('#detail .inspector-code[data-kind="source"]').filter({ hasText: "HistoryUV" }).waitFor();
});
