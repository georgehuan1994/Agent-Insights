import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { buildSync } from "esbuild";
import source from "../plugins/claude-code/index.js";
import { launchBrowser } from "./browser.js";
import { onCleanup, startCliServer } from "./cli-server.js";
import { claudeReadFiles, claudeTimingFiles } from "./fixtures/m0/claude.js";

/**
 * 给同一来源替换为没有产品含义的第三方 ID，实际构建插件并启动工作台
 * @param t 本次浏览器测试
 * @param files 仅由 M0 夹具生成的相对路径与合成 JSONL
 */
async function workbench(t: TestContext, files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m2-browser-"));
	onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const id = "sample-stream";
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: id, version: source.version, agentInsights: { id, entry: "index.mjs", apiVersion: 2 },
	}));
	buildSync({
		stdin: {
			contents: 'import { createSource } from "./plugins/claude-code/index.ts"; export default { ...createSource("' + id + '"), name: "Sample" };',
			resolveDir: process.cwd(),
		},
		platform: "node", bundle: true, format: "esm", outfile: join(root, "index.mjs"),
	});
	for (const [path, text] of Object.entries(files)) {
		const file = join(root, "fixtures", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text, { flag: "wx" });
	}
	const url = await startCliServer(t, ["plugin", "dev", root], undefined, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1580, height: 960 } });
	page.setDefaultTimeout(8_000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	return {
		page, errors, query: page.locator("#query"), count: page.locator(".match-count"),
		events: page.locator("#events .event"), endpoints: page.getByRole("navigation", { name: "操作证据" }),
		address: page.locator("#detail .proof-address"), proof: page.locator("#detail .proof"),
	};
}

test("M2 G01/G16 逆序的两次读取在非官方来源下可从命中请求跳转到原回执再返回", { timeout: 35_000 }, async t => {
	const { page, errors, query, count, events, endpoints, proof, address } = await workbench(t, claudeReadFiles());
	await query.fill("input:demo.ts output:line12");
	// 同一联合命中在操作清单只占一个分页单位，切到原始时序能独立选中两个载体
	await count.filter({ hasText: /^1$/ }).waitFor();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await count.filter({ hasText: /^2$/ }).waitFor();
	await page.getByRole("button", { name: "操作清单", exact: true }).click();
	await count.filter({ hasText: /^1$/ }).waitFor();
	const request = events.and(page.locator('[data-search="hit"][data-kind="tool"]'));
	const receipt = events.and(page.locator('[data-search="hit"][data-entity$="/4/tool.result/0"]'));
	await request.click();
	await endpoints.locator('[data-endpoint="invocation"][data-hit][aria-current=true]').waitFor();
	assert.equal(await endpoints.locator("button").count(), 3);
	await endpoints.locator('[data-endpoint="receipt"][data-hit]').click();
	await address.filter({ hasText: ".jsonl:4[0]" }).waitFor();
	await proof.filter({ hasText: "line12" }).waitFor();
	assert.equal(await receipt.getAttribute("aria-selected"), "true");
	assert.doesNotMatch(await proof.innerText(), /read-denied/);

	// 同一个载体中回执和实际读取必须分别可选，即便共享同一证据下标
	await endpoints.locator('[data-endpoint="effect"]').click();
	await endpoints.locator('[data-endpoint="effect"][aria-current=true]').waitFor();
	await page.goBack();
	await endpoints.locator('[data-endpoint="receipt"][aria-current=true]').waitFor();
	await endpoints.locator('[data-endpoint="invocation"]').click();
	await address.filter({ hasText: ".jsonl:2[1]" }).waitFor();
	await proof.filter({ hasText: "src/demo.ts" }).waitFor();
	assert.equal(await request.getAttribute("aria-selected"), "true");
	assert.ok((await request.getAttribute("data-entity"))?.endsWith("/2/tool/1"));
	assert.doesNotMatch(await proof.innerText(), /line12|blocked/);
	await query.fill("input:blocked.ts output:line12");
	await count.filter({ hasText: /^0$/ }).waitFor();
	assert.deepEqual(errors, []);
});

test("M2 G13 响应与上报耗时分别筛选并指向各自证据", { timeout: 35_000 }, async t => {
	const { page, query, count, events, endpoints, address, proof, errors } = await workbench(t, claudeTimingFiles());
	const response = page.waitForResponse(res => {
		const url = new URL(res.url());
		return url.pathname === "/api/events" && url.searchParams.get("q") === "duration:>13s";
	});
	await query.fill("duration:>13s");
	await count.filter({ hasText: /^1$/ }).waitFor();
	// HTTP 查询和当前页面复用同一个快照，分别检查操作单位、统计与非法窗口
	const selected = new URL((await response).url());
	const snapshot = selected.searchParams.get("snapshot")!;
	const get = (route: string, params = {}) => page.request.get(new URL("/api/" + route, selected).href,
		{ params: { snapshot, ...params }, headers: { "x-agent-insights": "1" } });
	const results = await (await get("operations", { q: "command:pnpm output:complete", sort: "duration" })).json();
	assert.equal(results.total, 1);
	assert.equal(results.items[0].sortMs, 16198);
	assert.equal(results.items[0].endpoints.length, 2);
	assert.equal((await (await get("operations", { q: "reportedDuration:>13s" })).json()).total, 0);
	const stats = await (await get("statistics", { history: "current", source: "sample-stream" })).json();
	assert.deepEqual([stats.facts.invocation, stats.facts.receipt, stats.facts.execution], [1, 1, 0]);
	assert.equal(stats.requestCoverage.value, 1);
	assert.equal((await get("statistics", { start: "0" })).status(), 400);
	assert.equal((await get("operations", { peer: "missing" })).status(), 404);
	const request = events.locator('[data-column="duration"]').filter({ hasText: /16\.2/ });
	await request.click();
	await endpoints.locator('[data-endpoint="invocation"][data-hit]').filter({ hasText: /响应耗时 16,?198 ms/ }).waitFor();
	await endpoints.locator('[data-endpoint="receipt"]').filter({ hasText: /上报耗时 11,?107 ms/ }).waitFor();
	await query.fill("reportedDuration:>13s");
	await count.filter({ hasText: /^0$/ }).waitFor();
	await query.fill("reportedDuration:11107ms");
	await count.filter({ hasText: /^1$/ }).waitFor();
	await events.and(page.locator('[data-entity$="/3/tool.result/0"]')).click();
	await endpoints.locator('[data-endpoint="receipt"][data-hit][aria-current=true]').click();
	await address.filter({ hasText: ".jsonl:3[0]" }).waitFor();
	await proof.filter({ hasText: "11107" }).waitFor();
	assert.deepEqual(errors, []);
});
