import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";

test("M6 大入口区分操作、原始记录和执行页，同载体的多次尝试可以独立选中", { timeout: 50_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m6-units-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: "segmented", version: "1.0.0", agentInsights: { id: "segmented", entry: "index.mjs", apiVersion: 2 },
	}));
	buildSync({ entryPoints: ["tests/fixtures/m6/attempts.ts"], platform: "node", bundle: true, format: "esm", outfile: join(root, "index.mjs") });
	mkdirSync(join(root, "fixtures"));
	writeFileSync(join(root, "fixtures", "events.jsonl"), "{}\n".repeat(2002));
	const url = await startCliServer(t, ["plugin", "dev", root], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(8000);
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const index = page.getByRole("spinbutton", { name: "跳转页码" });
	const count = page.locator(".match-count");
	const query = page.locator("#query");
	const mode = (name: string) => page.getByRole("button", { name, exact: true }).click();

	// 200 个操作占用 400 份原始记录，其中首个请求的回执在原始时序第 6 页
	await index.and(page.locator('[max="6"]')).waitFor();
	await query.fill("input:batch-1000 output:answer-1000");
	await count.filter({ hasText: /^1$/ }).waitFor();
	await mode("逐条时序");
	await count.filter({ hasText: /^2$/ }).waitFor();

	// 使用真实的关联结果跨页查看请求和回执，保留独立的行位置
	await query.fill("input:batch- output:answer-");
	await count.filter({ hasText: /2,?002/ }).waitFor();
	await page.locator('#events [data-entity="start-0"]').waitFor();
	await index.fill("6");
	await index.press("Enter");
	await page.locator('#events [data-entity="end-0"]').waitFor();

	// 请求与第一次尝试共享同一实体，保持一个时序命中并允许独立切换端点
	await query.fill("input:batch-1000 input:first");
	await count.filter({ hasText: /^1$/ }).waitFor();
	await query.press("Enter");
	await page.locator(".match-endpoint").filter({ hasText: "1 / 2" }).waitFor();
	await query.press("Enter");
	await page.locator(".match-endpoint").filter({ hasText: "2 / 2" }).waitFor();
	assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("point"), "1");
	await query.press("Shift+Enter");
	await page.locator(".match-endpoint").filter({ hasText: "1 / 2" }).waitFor();
	await query.clear();
	await index.and(page.locator('[max="11"]')).waitFor();

	// 每个请求有两次执行，原始记录和证据下标完全相同，按键仍能切换选中角色
	await mode("平铺执行");
	await query.fill("input:batch-1000");
	await count.filter({ hasText: /^2$/ }).waitFor();
	const rows = page.locator("#events [data-execution]");
	await rows.nth(1).waitFor();
	assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-execution"))),
		["attempt-1000-0", "attempt-1000-1"]);
	await query.press("Enter");
	await rows.first().and(page.locator("[aria-selected=true]")).waitFor();
	await query.press("Enter");
	await rows.last().and(page.locator("[aria-selected=true]")).waitFor();
	assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("point"), "2");

	// 清空查询仍定位到先前命中的尝试，缩小为互斥条件不允许跨尝试拼接
	await query.clear();
	await rows.last().and(page.locator('[aria-selected=true][data-execution="attempt-1000-1"]')).waitFor();
	assert.equal(await index.inputValue(), "11");
	await query.fill("input:second executionStatus:failed");
	await count.filter({ hasText: /^0$/ }).waitFor();
});
