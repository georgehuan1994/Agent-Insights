import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";

test("M6 内联请求、独立执行与中间回执按各自时钟定位，换页签保留原始证据", { timeout: 35_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-timeline-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: "segmented", version: "1.0.0", agentInsights: { id: "segmented", entry: "index.mjs", apiVersion: 2 },
	}));
	buildSync({ entryPoints: ["tests/fixtures/m6/timeline.ts"], platform: "node", bundle: true, format: "esm", outfile: join(root, "index.mjs") });
	mkdirSync(join(root, "fixtures"));
	writeFileSync(join(root, "fixtures", "events.jsonl"), "{}\n{}\n");
	const url = await startCliServer(t, ["plugin", "dev", root], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(7_000);
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const active = page.locator("#detail .operation-evidence [aria-current=true]");

	// 首行三种事实共享证据位置，点击后必须从检查器核对角色，末端再核对第二条记录
	for (const [track, ratio, role, sequence] of [
		["command", 0.2, "invocation", 1], ["execution.command", 0.5, "execution", 1],
		["command", 0.4, "receipt", 1], ["command", 1, "receipt", 2],
	] as const) {
		const lane = frame.locator('aside [data-track="' + track + '"]');
		await lane.waitFor();
		const box = (await canvas.boundingBox())!;
		const strip = (await lane.boundingBox())!;
		await canvas.click({ position: { x: Math.min(box.width - 2, box.width * ratio), y: strip.y + strip.height / 2 - box.y } });
		await active.and(page.locator('[data-endpoint="' + role + '"]')).filter({ hasText: "#" + sequence }).waitFor();
	}
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await active.and(page.locator('[data-endpoint="receipt"]')).filter({ hasText: "#2" }).waitFor();
	assert.ok(await page.locator('#events [data-entity="end"][aria-selected=true]').isVisible());
});
