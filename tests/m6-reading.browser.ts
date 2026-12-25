import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";
import { managedServer } from "./managed-server.js";
import { copilotTerminal } from "./fixtures/m0/copilot.js";

test("M6 通过键盘和点击选择分片回执、内联尝试与终回执，检查器定位原始证据", { timeout: 35_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m6-segmented-"));
	const id = "segmented";
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: id, version: "1.0.0", agentInsights: { id, entry: "index.mjs", apiVersion: 2 },
	}));
	buildSync({
		stdin: { contents: 'export { segmented as default } from "./tests/fixtures/m1/plugins.ts";', resolveDir: process.cwd() },
		platform: "node", bundle: true, format: "esm", outfile: join(root, "index.mjs"),
	});
	mkdirSync(join(root, "fixtures"));
	writeFileSync(join(root, "fixtures", "events.jsonl"), '{"text":"part-one"}\n{"text":"part-two"}\n');
	const url = await startCliServer(t, ["plugin", "dev", root], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 880 } });
	page.setDefaultTimeout(8000);
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const row = page.locator("#events .event-operation");
	await row.locator(".fold").click();
	const evidence = row.locator(".event-evidence");
	assert.equal(await evidence.locator("button").count(), 4);
	assert.equal(await evidence.locator('[data-point="receipt"]').count(), 2);

	// 首个回执与请求共享同一载体，选中后检查器和键盘移动都要保留对应的事实
	await evidence.locator('[data-member="start"][data-point="receipt"]').click();
	const active = page.locator('#detail .operation-evidence [aria-current="true"]');
	await active.and(page.locator('[data-endpoint="receipt"]')).filter({ hasText: "#1" }).waitFor();
	await page.keyboard.press("ArrowLeft");
	await active.and(page.locator('[data-endpoint="execution"]')).waitFor();
	await row.locator(".operation-result").click();
	await active.and(page.locator('[data-endpoint="receipt"]')).filter({ hasText: "#2" }).waitFor();
	await active.click();
	await page.locator("#detail .proof").filter({ hasText: "part-two" }).waitFor();
	assert.equal(await row.getAttribute("data-entity"), "end");

	// 顺序轴框选 [1, 2)，终回执在右边界，只能作为上下文，仍可从操作行和检查器反查
	const canvas = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	await canvas.waitFor();
	const box = await canvas.boundingBox();
	assert.ok(box);
	await page.mouse.move(box.x + box.width * .1, box.y + 35);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .9, box.y + 35, { steps: 10 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await page.getByRole("button", { name: "清除分析区间" }).waitFor();
	await row.locator(".operation-result .window-context").waitFor();
	await active.locator(".window-context").waitFor();
	assert.equal(await evidence.locator(".window-context").count(), 1);
	await page.getByRole("button", { name: "清除分析区间" }).click();
	await row.locator(".window-context").first().waitFor({ state: "detached" });
	await active.locator(".window-context").waitFor({ state: "detached" });
});

test("M6 G08 推断观察可拆开，提议及卡片分母和当前选择保持不变", { timeout: 35_000 }, async t => {
	const { url, root } = await managedServer(t);
	for (const [key, content] of Object.entries(copilotTerminal())) {
		const file = join(root, "vscode", key);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	}
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(8000);
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);

	// 对话默认收拢观察和提议，搜索命中提议时需原地展开并标出它自己的命中
	await page.locator("#query").fill("demo-check");
	const proposal = page.locator('#events .event-evidence [data-point="proposal"][data-search="hit"]');
	await proposal.locator("mark").filter({ hasText: "demo-check" }).first().waitFor();
	await page.locator("#query").fill("");
	await proposal.waitFor({ state: "detached" });
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const operation = page.locator("#events .event-operation").filter({ has: page.locator(".inferred-notice") });
	await operation.locator(".fold").click();
	await operation.locator('[data-point="proposal"]').click();
	const selected = await operation.getAttribute("data-entity");
	const counts = await page.locator(".match-count").innerText();
	const before = await page.locator("#events .event-operation").count();

	// 拆开后单独的提议仍应指向同一份证据，新的可见行不能改变任何计数
	await operation.locator(".inferred-notice").click();
	await operation.waitFor({ state: "detached" });
	assert.equal(await page.locator('#events .event-operation[aria-selected="true"]').getAttribute("data-entity"), selected);
	assert.equal(await page.locator(".match-count").innerText(), counts);
	assert.equal(await page.locator("#events .event-operation").count(), before + 1);
});
