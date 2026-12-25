import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { launchBrowser } from "./browser.js";
import { managedServer } from "./managed-server.js";
import { claudeReadFiles } from "./fixtures/m0/claude.js";

test("M6 统计按分母惰性下钻，文件区分请求意图、已确认影响与拒绝", { timeout: 35_000 }, async t => {
	const { root, url } = await managedServer(t);
	for (const [path, body] of Object.entries(claudeReadFiles())) {
		const file = join(root, "claude", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, body);
	}
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1200, height: 860 } });
	page.setDefaultTimeout(8000);
	const requests: URL[] = [];
	page.on("request", req => requests.push(new URL(req.url())));
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	await page.getByRole("tab", { name: "统计", exact: true }).click();
	const rate = page.locator(".rate-row").filter({ hasText: "请求成功率" });
	await rate.locator("summary").first().filter({ hasText: "1 / 1" }).click();
	assert.equal(requests.filter(request => request.searchParams.get("part") === "facts").length, 0);

	// 参与者小计的同一分项只能返回这个分项声明的成员数
	const actors = page.locator(".stat-breakdown").filter({ hasText: "参与者小计" });
	await actors.locator("summary").first().click();
	await actors.locator(".rate-row > summary").first().click();
	const subtotal = actors.locator(".stat-row").first();
	await subtotal.locator("summary").click();
	await subtotal.locator("[data-stat-entity]").first().waitFor();
	assert.equal(await subtotal.locator("[data-stat-entity]").count(), Number(await subtotal.locator("summary b").innerText()));
	await actors.locator("summary").first().click();

	// 只有成功请求进入分母。拒绝仍有自己的原始实体，不改变成功率
	const excluded = rate.locator(".stat-row").filter({ hasText: "排除 · 拒绝" });
	await excluded.locator("summary").press("Enter");
	const member = excluded.locator("[data-stat-entity]");
	const row = await member.getAttribute("data-stat-entity");
	assert.ok(row?.endsWith("/2/tool/2"));
	await member.click();
	await page.locator('#detail[data-ready-entity="' + row + '"]').waitFor();
	await page.getByRole("tab", { name: "文件", exact: true }).click();
	const files = page.locator(".filelist");
	await files.getByRole("button").filter({ hasText: "blocked.ts" }).click();
	await page.locator(".file-content .history").filter({ hasText: "被拒绝" }).waitFor();
	await files.getByRole("button").filter({ hasText: "已确认" }).click();
	await page.locator(".file-content .history").getByRole("button", { name: /已确认/ }).click();
	await page.locator('[data-endpoint="effect"][aria-current=true]').waitFor();
	assert.ok(requests.some(request => request.searchParams.get("portion") === "denied"));
});
