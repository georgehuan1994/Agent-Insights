import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { launchBrowser } from "./browser.js";
import { managedServer } from "./managed-server.js";
import { claudeReadFiles, claudeTimingFiles } from "./fixtures/m0/claude.js";
import { codexRead } from "./fixtures/m0/codex.js";
import { copilotTerminal, copilotV5 } from "./fixtures/m0/copilot.js";

/**
 * 在隔离的正式工作台中只放入一个原生入口，复用数据层测试的同一份合成材料
 * @param t 当前测试上下文
 * @param source 产品实际使用的根目录别名
 * @param files 相对于该根的合成文件
 * @param messages 仅供语言切换对照使用的独立日语资源
 */
async function openSample(t: TestContext, source: "claude" | "codex" | "vscode", files: Record<string, string>, messages?: Record<string, string>) {
	const { url, root, home } = await managedServer(t);
	if (messages) {
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "languages.json"), JSON.stringify([{ locale: "ja", name: "日本語", version: "1.0.0", messages }]));
	}
	for (const [key, text] of Object.entries(files)) {
		const path = join(root, source, key);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}

	// 重新发现刚写入的入口，避免复用服务启动时的空目录
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(8000);
	const response = await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	assert.ok(response.ok());
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	return { page, count: page.locator(".match-count"), events: page.locator("#events .event") };
}

test("M5 A3 G13 · 同一 Bash 显示 16.2 秒且命中大于 13 秒，独立上报不足 13 秒", { timeout: 35_000 }, async t => {
	const { page, count, events } = await openSample(t, "claude", claudeTimingFiles());
	const command = events.filter({ hasText: "pnpm test demo-build" });
	await command.locator('[data-column="duration"]').filter({ hasText: /16\.2/ }).waitFor();
	const id = await command.getAttribute("data-entity");
	assert.ok(id);

	await page.locator("#query").fill("reportedDuration:>13s");
	await count.filter({ hasText: /^0$/ }).waitFor();
	await page.locator("#query").fill("duration:>13s");
	await count.filter({ hasText: /^1$/ }).waitFor();

	// 耗时是结构筛选，筛掉的行会移除，只有正文搜索才附加命中高亮
	assert.equal(await events.getAttribute("data-entity"), id);
});

test("M5 V5 G08 · 提议和卡片分别计数，逐条时序保留原始记录", { timeout: 35_000 }, async t => {
	const { page, count } = await openSample(t, "vscode", copilotV5());

	await count.filter({ hasText: /^19 条提议 · 17 条观察 · 17 对推断关联$/ }).waitFor();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await count.filter({ hasText: /^39$/ }).waitFor();
});

test("M5 Copilot V3 · 同文终端卡片仅在有唯一推断关系时并列提议用途", { timeout: 35_000 }, async t => {
	const { page, events } = await openSample(t, "vscode", copilotTerminal());
	const hint = events.filter({ hasText: "提议用途（推断关联）检查示例" });
	await hint.first().waitFor();
	assert.equal(await hint.count(), 1);

	// 仅有提议端包含用途，观察的原始输入与事实索引不能从提示借值
	await page.locator("#query").fill("role:observation input:检查示例");
	await page.locator(".match-count").filter({ hasText: /^0$/ }).waitFor();
});

test("M5 X1 G15 · 读取意图与同文执行分别命中，静态目标不产生文件效果", { timeout: 35_000 }, async t => {
	const { page, count, events } = await openSample(t, "codex", codexRead);
	const query = page.locator("#query");
	const hits = events.and(page.locator('[data-search="hit"]'));
	await query.fill("input:demo.ts");
	await count.filter({ hasText: /^1$/ }).waitFor();
	const request = await hits.getAttribute("data-entity");
	assert.ok(request);

	// 请求与单独报告的执行都有目标，但原始记录未证明发生文件读取
	await query.fill("file:demo.ts");
	await count.filter({ hasText: /^2$/ }).waitFor();
	await query.fill("effect:read");
	await count.filter({ hasText: /^0$/ }).waitFor();
	await query.fill("command:demo.ts role:execution");
	await count.filter({ hasText: /^1$/ }).waitFor();
	const execution = await hits.getAttribute("data-entity");
	assert.ok(execution);
	assert.notEqual(execution, request);
});

test("M4 A2 G19 · 切换日语保留请求与证据，同步更新子文档标题与可访问名称", { timeout: 35_000 }, async t => {
	const { page, count, events } = await openSample(t, "claude", claudeReadFiles(), {
		"web.operationList": "操作一覧", "plugin.claude.readFile": "読取検証専用",
		"web.executionTracks": "実行トラック", "web.executionTimeline": "実行タイムライン", "web.trackNames": "トラック名",
	});
	const selected = events.filter({ hasText: "src/demo.ts" });
	await selected.locator(".operation-result").click();
	const resultId = await selected.getAttribute("data-entity");
	assert.ok(resultId);

	// 切换期间只允许刷新展示，不应重新打开原生入口或加载事件
	const requests: string[] = [];
	page.on("request", request => {
		const path = new URL(request.url()).pathname;
		if (path === "/api/open" || path === "/api/events") requests.push(path);
	});
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByRole("menuitem", { name: "显示语言" }).click();
	await page.getByRole("menuitemradio", { name: "日本語" }).click();
	await page.getByRole("button", { name: "操作一覧", pressed: true }).waitFor();
	await selected.filter({ hasText: "読取検証専用" }).waitFor();
	assert.equal(await selected.getAttribute("data-entity"), resultId);

	// 无需重新打开会话，子页面同时接收地区和精确译文
	const frame = page.frameLocator('iframe[title="実行トラック"]');
	await frame.locator('html[lang="ja"] #chart canvas').waitFor();
	assert.equal(await frame.locator("title").textContent(), "実行タイムライン");
	assert.equal(await frame.locator("canvas").getAttribute("aria-label"), "実行タイムライン");
	assert.equal(await frame.locator("aside").getAttribute("aria-label"), "トラック名");
	assert.deepEqual(requests, []);

	// 切换后原始全文依然不索引译文
	await page.locator("#query").fill("読取検証専用");
	await count.filter({ hasText: /^0$/ }).waitFor();
});
