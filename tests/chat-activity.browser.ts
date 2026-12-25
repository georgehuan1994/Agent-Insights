import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { executablePath } from "./chromium.js";
import { createActivitySession } from "./fixtures/activity.js";
import { managedServer } from "./managed-server.js";

test("对话合并逆序回执，按原始 ID 跳转并按需展开辅助记录和命令", { timeout: 45_000 }, async t => {
	assert.ok(executablePath);
	const { url, root } = await managedServer(t);
	const { reference, example, command } = createActivitySession(root);
	const browser = await chromium.launch({ executablePath });
	t.after(() => browser.close());
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1840, height: 1280 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	const chat = page.locator("#events");
	await chat.locator(".process-toggle").filter({ hasText: "verification.md" }).click();

	// 同一目录前缀超过属性截断长度，回执先后顺序与两个调用相反
	const reads = chat.locator(".operation").filter({ hasText: "读取文件" });
	await reads.nth(1).waitFor();
	assert.deepEqual(await reads.locator(".file-path").allTextContents(), [reference, example]);
	assert.match(await reads.first().locator(".operation-result").innerText(), /第 1–49 行/);
	assert.match(await reads.last().locator(".operation-result").innerText(), /第 1–37 行/);
	const first = reads.first();
	const request = await first.locator(".operation-title").getAttribute("data-request");
	const result = await first.locator(".operation-result").getAttribute("data-result");
	assert.ok(request && result && request !== result);
	await first.locator(".operation-result").click();
	await page.locator("#detail h2").filter({ hasText: "读取文件结果" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), result);
	await page.keyboard.press("Alt+2");
	await page.locator('.event[aria-selected=true][data-entity="' + result + '"]').waitFor();
	await page.keyboard.press("Alt+1");
	await first.locator(".operation-title").click();
	await page.locator("#detail h2").filter({ hasText: "读取文件" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), request);

	// 左右键切换同一行的查看目标，回车不能被原先有焦点的标题按钮抢走
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Enter");
	await page.locator("#detail h2").filter({ hasText: "读取文件结果" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), result);
	await page.keyboard.press("ArrowLeft");
	await first.and(page.locator('[data-entity="' + request + '"]')).waitFor();

	// 统计来自提醒本身，折叠不影响检索，定位命中后仍可核对源记录
	const group = chat.locator(".auxiliary-toggle").filter({ hasText: "辅助记录 3 条" });
	await group.filter({ hasText: "14,964,070" }).waitFor();
	assert.equal(await group.getAttribute("aria-expanded"), "false");
	await group.click();
	const marker = chat.locator(".process-activity").filter({ hasText: "atis-latch" });
	await marker.waitFor();
	await group.click();
	await marker.waitFor({ state: "detached" });
	const query = page.locator("#query");
	await query.fill("atis-latch");
	await marker.and(page.locator('[data-search="hit"]')).waitFor();
	await page.getByRole("button", { name: "清除筛选", exact: true }).click();
	await marker.waitFor({ state: "detached" });

	// 长脚本通过独立按钮获取完整原文，过程中保留原始选择和链接
	const script = chat.locator(".operation").filter({ hasText: "Agent 说明 · 核对回顾任务的配置引用" });
	const toggle = script.locator(".expand-command");
	await toggle.waitFor();
	const link = page.url();
	const code = script.locator("code");
	assert.notEqual(await code.textContent(), command);
	await toggle.click();
	await code.filter({ hasText: command }).waitFor();
	assert.equal(page.url(), link);
	await toggle.click();
	assert.equal(await toggle.getAttribute("aria-expanded"), "false");
	assert.equal(await first.getAttribute("data-entity"), request);
	await query.fill("verification.md");
	await reads.last().locator(".file-path mark").waitFor();
	assert.deepEqual(await reads.locator(".file-path mark").allTextContents(), ["verification.md", "verification.md"]);
	assert.equal(await reads.locator('.operation-result[data-search="hit"]').count(), 2);
	assert.equal(await reads.locator(".match-excerpt").count(), 0);
	assert.deepEqual(errors, []);
});
