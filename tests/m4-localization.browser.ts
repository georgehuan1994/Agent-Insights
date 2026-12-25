import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ICatalog } from "../packages/engine/protocol.js";
import { launchBrowser } from "./browser.js";
import { claudeReadFiles } from "./fixtures/m0/claude.js";
import { managedServer } from "./managed-server.js";

/**
 * 通过实际安装命令导入仓库发行的日语包，并在独立实例中打开合成的 Claude 会话
 * @param t 负责关闭浏览器和服务的测试上下文
 * @param padding 文件读取前插入的普通发言数，用于跨页验证
 */
async function sample(t: TestContext, padding = 0) {
	const { url, root, cli } = await managedServer(t);
	cli("language", "install", "market/ja.json");
	assert.match(cli("--lang", "ja-JP", "--help"), /ローカルでセッション/);
	const [relative, contents] = Object.entries(claudeReadFiles())[0]!;
	const path = join(root, "claude", relative);
	mkdirSync(dirname(path), { recursive: true });
	const [head, ...tail] = contents.split("\n");
	const prefix = Array.from({ length: padding }, (_, i) => JSON.stringify({ ...JSON.parse(head!), uuid: "row-" + i,
		message: { content: "demo row " + i } }));
	writeFileSync(path, [head, ...prefix, ...tail].join("\n"));
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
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
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();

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
		await page.getByRole("button", { name: /^(设置|設定|Settings)$/ }).click();
		await page.getByRole("menuitem", { name: /^(显示语言|表示言語|Display language)$/ }).click();
		await page.getByRole("menuitemradio", { name }).click();
		await page.locator("html[lang='" + locale + "']").waitFor();
		await page.frameLocator("iframe").locator("html[lang='" + locale + "'] canvas").waitFor();
	}
	return { language, reads, matched, query: page.locator("#query"), count: page.locator(".match-count"),
		selected: page.locator("#events .event").filter({ hasText: "src/demo.ts" }) };
}

test("M4 G19 · 日语发行包与原文查询共存，切换四次保留入口、选择和查询", { timeout: 45_000 }, async t => {
	const { language, reads, query, count, selected } = await sample(t);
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

test("M4 G19 · 从前两千条之外定位可见译文，切换后作废上个地区的结果", { timeout: 50_000 }, async t => {
	const { language, reads, matched, query, count, selected } = await sample(t, 2030);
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
