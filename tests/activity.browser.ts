import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium } from "playwright-core";
import { executablePath } from "./chromium.js";
import { createActivitySession } from "./fixtures/activity.js";
import { managedServer } from "./managed-server.js";

/**
 * 在隔离实例打开包含逆序回执和失败命令的事件页，验证默认浏览方式
 * @param t 测试上下文，负责关闭服务和浏览器
 * @param messages 临时安装的日语译文，未提供时只使用内置语言
 * @param withMixedResults 是否在同一轮中加入任务变更、长搜索表达式和 JSON 输出
 */
async function openEvents(t: TestContext, messages?: Record<string, string>, withMixedResults = false) {
	assert.ok(executablePath);
	const { url, root, home } = await managedServer(t);
	const sample = createActivitySession(root, true, withMixedResults);

	// 沿用同一套服务与插件，临时实例只增加一份纯数据词典
	if (messages) {
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "languages.json"), JSON.stringify([{ name: "日本語", locale: "ja", version: "1.0.0", messages }]));
	}
	const browser = await chromium.launch({ executablePath });
	t.after(() => browser.close());
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1840, height: 1360 } });
	page.setDefaultTimeout(8000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	t.after(() => assert.deepEqual(errors, []));

	// 管理服务启动后才写入样本，要求工作台重新扫描这一份隔离目录
	assert.ok((await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } })).ok());
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	return { ...sample, page, events: page.locator("#events") };
}

test("事件完整路径跨列换行并保留点击位置，展开命令不改选详情", { timeout: 45_000 }, async t => {
	const { page, events, reference, example, command } = await openEvents(t);
	const paths = events.locator(".event-body .file-path");
	const first = paths.filter({ hasText: reference });
	await first.waitFor();
	await paths.filter({ hasText: example }).waitFor();
	assert.equal(await first.textContent(), reference);
	assert.ok(Math.min(reference.length, example.length) > 256);
	const wide = await first.evaluate(el => el.clientHeight);

	// 首条路径换行并重新测量后，后续事件从该行下边界开始，仍可点击最后一个字符
	await page.setViewportSize({ width: 1060, height: 1160 });
	await page.waitForFunction(({ reference, wide }) => {
		const path = [...document.querySelectorAll("#events .file-path")].find(el => el.textContent === reference);
		const row = path?.closest<HTMLElement>(".event");
		if (!path || !row || path.clientHeight <= wide || path.scrollWidth > path.clientWidth + 1) return false;
		const next = document.querySelector('#events .event[data-index="' + (Number(row.dataset.index) + 1) + '"]');
		const bottom = row.getBoundingClientRect().bottom;
		return next && Math.abs(next.getBoundingClientRect().top - bottom) <= 1 && path.getBoundingClientRect().bottom <= bottom;
	}, { reference, wide });
	const point = await first.evaluate(el => {
		const range = document.createRange();
		range.selectNodeContents(el);
		const last = Array.from(range.getClientRects()).at(-1)!;
		return { x: last.right - 2, y: last.y + last.height / 2 };
	});
	await page.mouse.click(point.x, point.y);
	const selected = events.locator('.event[aria-selected="true"]');
	await selected.filter({ hasText: reference }).waitFor();
	const detail = page.locator("#detail h2").filter({ hasText: "Read" });
	await detail.waitFor();
	const key = await selected.getAttribute("data-entity");
	assert.ok(key);

	// 逐条时序同样显示完整路径，展开命令时保持先前选中的读取事件与定位链接
	await page.setViewportSize({ width: 1840, height: 1160 });
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", pressed: true }).waitFor();
	await selected.filter({ hasText: reference }).waitFor();
	const link = page.url();
	const body = events.locator(".event-body .command-body").filter({ hasText: "check.ps1" });
	const toggle = body.locator(".expand-command");
	await toggle.click();
	await body.locator("code").filter({ hasText: command }).waitFor();
	assert.equal(await toggle.getAttribute("aria-expanded"), "true");
	assert.equal(await selected.getAttribute("data-entity"), key);
	assert.equal(page.url(), link);
	await toggle.click();
	await body.and(page.locator('[data-expanded="false"]')).waitFor();
	assert.equal(await selected.getAttribute("data-entity"), key);
	assert.equal(page.url(), link);
	assert.ok(await detail.isVisible());

	// 路径末段命中时保留两条真实读取，在原文中高亮，不重复展示路径摘录
	await page.locator("#query").fill("verification.md");
	const reads = events.locator('.event[data-search="hit"]').filter({ has: page.locator(".file-path") });
	await reads.nth(1).locator("mark").waitFor();
	assert.deepEqual(await reads.locator(".file-path mark").allTextContents(), ["verification.md", "verification.md"]);
	assert.equal(await reads.locator(".match-excerpt").count(), 0);
});

test("操作清单按调用合并逆序回执，逐条时序保留真实顺序和选中端", { timeout: 35_000 }, async t => {
	const { page, events, reference, example } = await openEvents(t);

	// 两个并行请求只有末段目录不同，先返回的示例不能抢占第一条读取的结果
	const reads = events.locator(".event").filter({ hasText: "verification.md" });
	const first = reads.first(), second = reads.nth(1);
	await second.locator(".operation-result").waitFor();
	assert.deepEqual(await reads.locator(".file-path").allTextContents(), [reference, example]);
	assert.match(await first.locator(".operation-result").innerText(), /第 1–49 行/);
	assert.match(await second.locator(".operation-result").innerText(), /第 1–37 行/);
	const a = await first.getAttribute("data-entity"), b = await second.getAttribute("data-entity");
	const ra = await first.locator(".operation-result").getAttribute("data-result");
	const rb = await second.locator(".operation-result").getAttribute("data-result");
	assert.ok(a && b && ra && rb && new Set([a, b, ra, rb]).size === 4);

	// 单纯展开不改变阅读目标，两个明细按钮与结果列都可以直接定位原始记录
	const fold = first.locator("button.fold");
	const selected = events.locator('.event[aria-selected="true"]');
	const request = first.getByRole("button", { name: /发起请求/ });
	const receipt = first.getByRole("button", { name: /返回/ }).filter({ hasText: "文件共 49 行" });
	const initial = page.url();
	assert.equal(await fold.getAttribute("aria-expanded"), "false");
	await fold.click();
	await receipt.waitFor();
	assert.equal(page.url(), initial);
	await receipt.click();
	await selected.and(page.locator('[data-entity="' + ra + '"]')).waitFor();
	await request.click();
	await selected.and(page.locator('[data-entity="' + a + '"]')).waitFor();
	await fold.click();
	await first.locator(".operation-result").click();
	await selected.and(page.locator('[data-entity="' + ra + '"]')).waitFor();
	await page.locator("#detail h2").filter({ hasText: "读取文件结果" }).waitFor();

	// 时序按实际发生顺序显示两次请求和两次返回，切回清单时仍选中原始回执
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	const pairs = events.locator(".event").filter({ has: page.locator(".event-pair") });
	await pairs.nth(3).waitFor();
	assert.deepEqual(await pairs.evaluateAll(rows => rows.slice(0, 4).map(row => row.getAttribute("data-entity"))), [a, b, rb, ra]);
	const [firstTag, secondTag, secondReturn, firstReturn] = await pairs.locator(".event-pair").allTextContents();
	assert.ok(firstTag && secondTag && firstTag !== secondTag);
	assert.match(firstTag, /^#\d+ ↗$/);
	assert.equal(secondReturn, secondTag.replace("↗", "↙"));
	assert.equal(firstReturn, firstTag.replace("↗", "↙"));
	assert.equal(await selected.getAttribute("data-entity"), ra);
	await page.getByRole("button", { name: "操作清单", exact: true }).click();
	await selected.filter({ hasText: reference }).waitFor();
	assert.equal(await selected.getAttribute("data-entity"), ra);
	await first.locator(".file-path").click();
	await selected.and(page.locator('[data-entity="' + a + '"]')).waitFor();

	// 折叠辅助组仍可命中内部协议，清除查询后恢复用户主动收起的状态
	const aux = events.locator(".auxiliary-toggle").filter({ hasText: "辅助记录 3 条" });
	const marker = events.locator(".event").filter({ hasText: "atis-latch" });
	assert.equal(await aux.getAttribute("aria-expanded"), "false");
	await aux.click();
	await marker.waitFor();
	await aux.click();
	await marker.waitFor({ state: "detached" });
	await page.locator("#query").fill("atis-latch");
	await marker.and(page.locator('[data-search="hit"]')).waitFor();
	await page.getByRole("button", { name: "清除筛选", exact: true }).click();
	await marker.waitFor({ state: "detached" });
});

test("操作清单以单行结果突出任务现状和搜索行数，原始回执可展开或按时序核对", { timeout: 35_000 }, async t => {
	const { page, events } = await openEvents(t, undefined, true);
	const rows = events.locator(".event-operation");
	const get = rows.filter({ hasText: "查看清单任务" });
	const grep = rows.filter({ hasText: "OnRecallEntryChanged" });
	const update = rows.filter({ hasText: "更新清单任务" });
	const command = rows.filter({ hasText: "workspace-cli status" });

	// 折叠时只保留当前状态，内容搜索以实际返回行数为准，避免旁列重复工具协议名
	await command.waitFor();
	assert.equal(await get.locator(".operation-result").innerText(), "进行中");
	assert.equal(await update.locator(".operation-result").innerText(), "已完成");
	assert.equal(await grep.locator(".operation-result").innerText(), "返回 47 行");
	assert.doesNotMatch((await rows.allInnerTexts()).join("\n"), /TaskGet|TaskUpdate|Grep|Bash|原状态为进行中|workspaceReady/);

	// 直接测量字符边界以发现溢出容器的长表达式，同时核实结果文字只占一行
	assert.ok(await grep.evaluate(row => {
		const range = document.createRange();
		range.selectNodeContents(row.querySelector(".activity-title")!);
		const result = row.querySelector(".operation-result")!;
		if (range.getBoundingClientRect().right > result.getBoundingClientRect().left + 1) return false;
		range.selectNodeContents(result);
		const { top, height } = range.getBoundingClientRect();
		const middle = top + height / 2;
		return height > 0 && Array.from(range.getClientRects()).every(rect => rect.top < middle && rect.bottom > middle);
	}));

	// 成功图标仍可通过无障碍名称找到并选中，展开时展示完整状态变更和原命令输出
	const icon = command.locator(".operation-result").and(command.getByRole("button", { name: /\S/ }));
	assert.equal(await icon.innerText(), "");
	assert.ok(await icon.locator("svg").isVisible());
	const id = await icon.getAttribute("data-result");
	assert.ok(id);
	await icon.click();
	await command.and(page.locator('[aria-selected="true"][data-entity="' + id + '"]')).waitFor();
	await command.locator("button.fold").click();
	await command.locator(".event-evidence").filter({ hasText: "workspaceReady" }).waitFor();
	await update.locator("button.fold").click();
	const change = /任务 1.*原状态为进行中.*已完成.*更新 1 个字段/;
	await update.locator(".event-evidence").filter({ hasText: change }).waitFor();

	// 逐条时序继续提供全量回执，保留当前定位的命令结果标识
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await events.locator('.event[aria-selected="true"][data-entity="' + id + '"]').filter({ hasText: "workspaceReady" }).waitFor();
	await events.locator(".event").filter({ hasText: change }).waitFor();
	await events.locator(".event").filter({ hasText: /0 个文件.*返回 47 行/ }).waitFor();
});

test("独立日语包切换命令、读取和搜索摘要，保留原始路径、命令及失败原因", { timeout: 35_000 }, async t => {
	const { page, events, reference } = await openEvents(t, {
		"web.operationList": "操作一覧", "web.eventSequence": "時系列",
		"web.command.gitDiffStat": "{scope}のファイル統計を表示", "web.command.unstaged": "未ステージの変更",
		"plugin.claude.readFile": "ファイルを読む", "plugin.claude.readRange": "{start}～{end}行目",
		"plugin.claude.fileTotalLines": "全{count}行", "plugin.claude.matchedFiles": "{count}ファイル",
		"plugin.claude.matchedItems": "{count}件一致", "plugin.claude.tokenBalance": "残り{count}トークン"
	});
	const diff = events.locator(".event").filter({ hasText: "git diff --stat" });
	await diff.filter({ hasText: "fatal: not a git repository" }).waitFor();
	await diff.locator(".operation-result").click();
	const selected = events.locator('.event[aria-selected="true"]');
	await selected.filter({ hasText: "git diff --stat" }).waitFor();
	const result = await selected.getAttribute("data-entity");
	assert.ok(result);

	// 切换语言后仍使用同一份快照中的原始回执，不应丢失证据或重载事件
	const requests: string[] = [];
	page.on("request", request => {if (request.url().includes("/api/events?")) requests.push(request.url());});
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByRole("menuitem", { name: "显示语言" }).click();
	await page.getByRole("menuitemradio", { name: "日本語" }).click();
	await page.getByRole("button", { name: "操作一覧", pressed: true }).waitFor();
	await selected.filter({ hasText: "未ステージの変更のファイル統計を表示" }).waitFor();
	assert.equal(await selected.getAttribute("data-entity"), result);
	assert.match(await selected.innerText(), /fatal: not a git repository/);
	assert.equal(await selected.locator("code").innerText(), "git diff --stat");
	const read = events.locator(".event").filter({ hasText: reference });
	await read.filter({ hasText: "ファイルを読む" }).waitFor();
	assert.equal(await read.locator(".file-path").textContent(), reference);
	assert.match(await read.locator(".operation-result").innerText(), /1～49行目/);

	// 逐条时序展示完整回执，对话沿用相同模板，检查搜索结果包含文件数和匹配数
	await page.getByRole("button", { name: "時系列", exact: true }).click();
	await events.locator(".event").filter({ hasText: /1～49行目.*全49行/ }).waitFor();
	await events.locator(".event").filter({ hasText: /4ファイル.*12件一致/ }).waitFor();
	await events.locator(".event").filter({ hasText: "残り14,964,070トークン" }).waitFor();
	await page.keyboard.press("Alt+1");
	await events.locator(".operation-result").filter({ hasText: /1～49行目.*全49行/ }).waitFor();
	await events.locator(".operation-result").filter({ hasText: /4ファイル.*12件一致/ }).waitFor();
	await events.locator(".operation").filter({ hasText: "未ステージの変更のファイル統計を表示" }).waitFor();
	assert.deepEqual(requests, []);
});
