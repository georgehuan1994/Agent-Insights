import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ICatalog } from "../packages/engine/protocol.js";
import { openPage } from "./browser.js";
import { claudeReadFiles } from "./fixtures/products/claude.js";
import { managedServer } from "./managed-server.js";

/**
 * 在独立实例中分别以纯内置资源和旧版日语包打开同一份合成的 Claude 会话
 * @param t 负责关闭浏览器和服务的测试上下文
 * @param source 内置场景使用韩语浏览器和日语 CLI，预览包场景从简体中文界面开始
 * @param padding 文件读取前插入的普通发言数，用于跨页验证
 */
async function sample(t: TestContext, source: "builtin" | "preview", padding = 0) {
	const { url, root, cli } = await managedServer(t);
	const preview = source === "preview";

	// 两条路径使用不同的配置目录，确保旧包的译文不能掩盖内置资源缺失
	if (preview) {
		cli("language", "install", "market/ja.json");
		assert.match(cli("--lang", "ja-JP", "--help"), /ローカルでセッション/);
	} else {
		cli("language", "use", "ja");
		assert.match(cli("--help"), /ローカルでセッション/);
		assert.deepEqual(cli("language", "list").trim().split(/\r?\n/).sort(), ["en English", "ja 日本語", "ko 한국어", "zh-CN 简体中文"]);
	}

	// 在文件读取调用前插入同结构发言，保持路径与回执不变，只改变命中所在的页
	const [relative, contents] = Object.entries(claudeReadFiles())[0]!;
	const path = join(root, "claude", relative);
	mkdirSync(dirname(path), { recursive: true });
	const [head, ...tail] = contents.split("\n");
	const prefix = Array.from({ length: padding }, (_, i) => JSON.stringify({ ...JSON.parse(head!), uuid: "row-" + i,
		message: { content: "demo row " + i } }));
	writeFileSync(path, [head, ...prefix, ...tail].join("\n"));
	const page = await openPage(t, { locale: preview ? "zh-CN" : "ko-KR", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(9500);

	// 等待所有并行来源完成初次发现，避免把后台轮询错误算成语言切换触发的请求
	for (let i = 0; ; i++) {
		const response = await page.request.get(url + "api/catalog" + (i ? "" : "?refresh=1"), { headers: { "x-agent-insights": "1" } });
		assert.ok(response.ok());
		const catalog = await response.json() as ICatalog;
		if (!catalog.plugins.some(plugin => plugin.status === "loading")) break;
		assert.ok(i < 100);
		await new Promise(resolve => setTimeout(resolve, 100));
	}

	// 首次打开时应读取浏览器地区，不受启动参数或 CLI 偏好的影响
	await page.goto(url);
	await page.getByRole("tab", { name: preview ? "事件" : "이벤트", exact: true }).click();
	await page.getByRole("button", { name: preview ? "操作清单" : "작업 목록", pressed: true }).waitFor();

	// 只计切换之后的请求，允许大快照按需加载已发布的行
	const reads: URL[] = [];
	const matched: number[][] = [];
	page.on("request", request => {
		const target = new URL(request.url());
		if (target.pathname.startsWith("/api/")) reads.push(target);
		if (target.pathname === "/api/events" && request.method() === "POST") matched.push(request.postDataJSON());
	});

	/**
	 * 通过真实菜单切换语言，等待主页面和时间轴共同更新
	 * @param name 目标语种在菜单中的名称
	 * @param locale 目标文档的语言标签
	 */
	async function language(name: string, locale: string) {
		await page.getByRole("button", { name: /^(设置|設定|Settings|설정)$/ }).click();
		await page.getByRole("menuitem", { name: /^(显示语言|表示言語|Display language|표시 언어)$/ }).click();
		await page.getByRole("menuitemradio", { name, exact: true }).click();
		await page.locator("html[lang='" + locale + "']").waitFor();
		await page.frameLocator("iframe").locator("html[lang='" + locale + "'] canvas").waitFor();
	}
	return { page, cli, language, reads, matched, query: page.locator("#query"), count: page.locator(".match-count"),
		selected: page.locator("#events .event").filter({ hasText: "src/demo.ts" }) };
}

test("未安装语言包时工作台与时间轴可切换四语，浏览器和 CLI 分别保存偏好", { timeout: 45_000 }, async t => {
	const { page, cli, language, reads, query, count, selected } = await sample(t, "builtin");
	const frame = page.frameLocator("iframe");
	await page.locator('html[lang="ko-KR"]').waitFor();
	await frame.locator('html[lang="ko-KR"] canvas[aria-label="실행 타임라인"]').waitFor();
	assert.match(cli("--lang", "en", "--help"), /Explore local sessions/);

	// 先筛选再选中读取 src/demo.ts 的调用，换语言时应保留事件焦点和原始查询
	await query.fill("type:tool");
	await count.filter({ hasText: /2$/ }).waitFor();
	await selected.click();
	// 合成会话没有时间戳，在顺序轴选择覆盖两个工具调用的区间，切换后仍显示原端点
	const box = (await frame.locator("canvas").first().boundingBox())!;
	await page.mouse.move(box.x + box.width * .1, box.y + 38);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .86, box.y + 38, { steps: 5 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	const range = page.locator("button.range");
	const interval = await range.innerText();
	assert.match(interval, /^#/);
	const active = selected.and(page.locator('[aria-selected="true"]'));
	const entity = await active.getAttribute("data-entity");
	assert.ok(entity);
	const hash = new URL(page.url()).hash;

	// 同时核对工作台标签、插件生成的活动标题和独立时间轴的无障碍名称
	for (const [locale, name, tab, read, timeline] of [
		["ja", "日本語", "イベント", "ファイルの読み取り", "実行タイムライン"],
		["en", "English", "Events", "Read file", "Execution timeline"],
		["ko", "한국어", "이벤트", "파일 읽기", "실행 타임라인"],
		["zh-CN", "简体中文", "事件", "读取文件", "执行时间轴"]
	] as const) {
		await language(name, locale);
		await page.getByRole("tab", { name: tab, exact: true, selected: true }).waitFor();
		await frame.locator('canvas[aria-label="' + timeline + '"]').waitFor();
		await active.filter({ hasText: read }).waitFor();
		assert.equal(await range.innerText(), interval);
		assert.equal(await active.getAttribute("data-entity"), entity);
		assert.equal(await query.inputValue(), "type:tool");
		assert.equal(new URL(page.url()).hash, hash);
	}
	assert.deepEqual(reads.filter(item => /\/(open|catalog)$/.test(item.pathname)), []);

	// 刷新后恢复手动选择，再切回浏览器的韩语地区，两次均不能改变 CLI 的日语偏好
	await page.reload();
	await page.getByRole("tab", { name: "事件", exact: true }).waitFor();
	assert.match(cli("--help"), /ローカルでセッション/);
	await language("跟随浏览器", "ko-KR");
	await page.getByRole("tab", { name: "이벤트", exact: true }).waitFor();
	assert.equal(JSON.parse(cli("settings")).locale, "ja");
});

test("日语发行包与原文查询共存，切换四次保留入口、选择和查询", { timeout: 45_000 }, async t => {
	const { language, reads, query, count, selected } = await sample(t, "preview");
	await selected.locator(".operation-result").click();
	await query.fill("type:tool");
	await count.filter({ hasText: /2$/ }).waitFor();

	// 类型过滤将合并展示的回执焦点移回对应调用，以下只比较换语言前后的同一端点
	const entity = await selected.getAttribute("data-entity");
	assert.ok(entity);
	const calls = reads.length;
	await language("日本語", "ja");
	await selected.filter({ hasText: "ファイルの読み取り" }).waitFor();
	await language("English", "en");
	await selected.filter({ hasText: "Read file" }).waitFor();
	await language("简体中文", "zh-CN");
	await selected.filter({ hasText: "读取文件" }).waitFor();
	assert.equal(await query.inputValue(), "type:tool");
	assert.equal(await selected.getAttribute("data-entity"), entity);
	assert.equal(reads.slice(calls).filter(item => item.pathname === "/api/events").length, 0);

	// 普通全文不会随 UI 译文改变，显式可见搜索按相同表达式重新筛选
	await query.fill("visible:ファイルの読み取り");
	await count.filter({ hasText: /^0$/ }).waitFor();
	await language("日本語", "ja");
	await selected.filter({ hasText: "ファイルの読み取り" }).waitFor();
	await count.filter({ hasText: /[1-9]/ }).waitFor();
	await query.fill("ファイルの読み取り");
	await count.filter({ hasText: /^0$/ }).waitFor();
	assert.deepEqual(reads.filter(item => /\/(open|catalog)$/.test(item.pathname)), []);
});

test("从前两千条之外定位可见译文，切换后作废上个地区的结果", { timeout: 50_000 }, async t => {
	const { language, reads, matched, query, count, selected } = await sample(t, "preview", 2030);
	await language("日本語", "ja");
	await query.fill("visible:ファイルの読み取り");
	await selected.filter({ hasText: "ファイルの読み取り" }).waitFor();
	const scans = reads.filter(item => item.searchParams.has("scan"));
	assert.ok(scans.some(item => Number(item.searchParams.get("offset")) >= 2000));
	assert.ok(matched.some(batch => batch.some(n => n >= 2000)));
	assert.ok(reads.every(item => !item.searchParams.has("positions")));
	await language("English", "en");
	await count.filter({ hasText: /^0$/ }).waitFor();
	assert.equal(await query.inputValue(), "visible:ファイルの読み取り");
	assert.deepEqual(reads.filter(item => /\/(open|catalog)$/.test(item.pathname)), []);
	assert.equal(new Set(reads.filter(item => item.pathname === "/api/events").map(item => item.searchParams.get("snapshot"))).size, 1);
});
