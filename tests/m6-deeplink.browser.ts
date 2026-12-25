import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";

for (const large of [false, true]) test("M6 深链在刷新后恢复同一实体和证据内的回执" + (large ? "及继承历史末页" : ""), { timeout: 40_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m6-deeplink-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: "segmented", version: "1.0.0", agentInsights: { id: "segmented", entry: "index.mjs", apiVersion: 2 },
	}));
	buildSync({ entryPoints: ["tests/fixtures/m6/" + (large ? "deeplink" : "timeline") + ".ts"],
		platform: "node", bundle: true, format: "esm", outfile: join(root, "index.mjs") });
	mkdirSync(join(root, "fixtures"));
	writeFileSync(join(root, "fixtures", "events.jsonl"), "{}\n".repeat(large ? 2003 : 2));
	const url = await startCliServer(t, ["plugin", "dev", root], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(8000);
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const index = page.locator(".page-nav input");
	if (large) {
		await page.getByRole("button", { name: "分析范围与归组" }).click();
		await page.getByRole("combobox", { name: "历史范围" }).selectOption("inherited");
		await page.keyboard.press("Escape");
		await index.fill("11");
		await index.press("Enter");
	}

	// 同一实体的三个事实共享证据零，不应从原始记录下标推断选中角色
	const row = page.locator('#events .event-operation[data-entity="start"]');
	await row.locator(".fold").click();
	await row.locator('[data-member="start"][data-point="receipt"]').click();
	const active = page.locator('#detail .operation-evidence [aria-current=true][data-endpoint="receipt"]');
	await active.waitFor();
	const hash = new URLSearchParams(new URL(page.url()).hash.slice(1));
	assert.equal(hash.get("entity"), "start");
	assert.equal(hash.get("ref"), "0");
	assert.equal(hash.get("point"), "2");
	assert.equal(hash.get("history"), large ? "inherited" : null);
	assert.equal(hash.has("fact"), false);
	assert.equal([...hash.values()].includes("part"), false);

	// 刷新后必须由深链恢复，不能依赖旧标签页的内存历史
	await page.reload();
	await active.waitFor();
	assert.equal(await row.getAttribute("aria-selected"), "true");
	if (large) assert.equal(await index.inputValue(), "11");

	// 同一实体仍在但事实位置无效时，拒绝静默选到同一证据里的其他端点
	hash.set("point", "99");
	await page.goto(url + "#" + hash);
	await page.getByText(/定位失效/).first().waitFor();
	assert.equal(await active.count(), 0);
});
