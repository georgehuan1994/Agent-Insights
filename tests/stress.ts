import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Page, Response } from "playwright-core";
import type { IDetail, IPage, ISnapshot, ITimelinePage } from "../packages/engine/protocol.js";
import { launchBrowser } from "./browser.js";
import { onCleanup, startCliServer } from "./cli-server.js";
import { assertStressEvidence, stressFixture } from "./fixtures/load/stress.js";

// 正式构建后单独运行 node --import tsx --test tests/stress.ts，单轮仅用于调试
const trials = Number(process.env.STRESS_TRIALS ?? 3);
assert.ok(trials === 3 || trials === 1, "STRESS_TRIALS 仅支持 3 或 1");
const viewport = { width: 1580, height: 960 };

/**
 * 记录导航开始至首行可见的时间，以及首屏摘要与轨道均就绪前的传输量
 * @param page 本轮独立的浏览器页面
 * @param url 正式 CLI 监听的本地地址
 */
async function coldOpen(page: Page, url: string) {
	const initial: Response[] = [];
	const collect = (response: Response) => initial.push(response);
	page.on("response", collect);
	const open = page.waitForResponse("**/api/open?*", { timeout: 135_000 });
	await page.goto(url);
	const response = await open;
	if (!response.ok()) assert.fail("冷开失败 " + await response.text());
	const snap: ISnapshot = await response.json();

	// 纯操作夹具没有对话，工作台应自动展示事件并选择第一行
	const first = await page.waitForFunction(() => {
		const row = document.querySelector("#events .event[data-entity]");
		return row?.getClientRects().length && performance.now();
	});
	const firstRowMs = await first.jsonValue();
	await page.locator("#detail[data-compact] h2").waitFor();
	await page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first().waitFor();
	if (!initial.some(r => r.url().includes("/api/timeline?"))) await page.waitForResponse("**/api/timeline?*");
	page.off("response", collect);

	// 校验浏览器真实收到的分页响应，阻止先拉取全量再在浏览器截断的回归
	const events = initial.filter(r => r.url().includes("/api/events?"));
	assert.equal(events.length, 1);
	const list: IPage = await events[0]!.json();
	// 每个操作含请求、尝试起止和回执四个载体，当前范围排除 100 个继承操作
	assert.equal(new URL(events[0]!.url()).searchParams.get("unit"), "operation");
	assert.equal(list.total, 24_900);
	assert.equal(list.items.length, 800);
	assert.equal(new Set(list.items.flatMap(row => row.endpoints?.map(p => p.operation) ?? [])).size, 200);
	const timeline: ITimelinePage = await initial.find(r => r.url().includes("/api/timeline?"))!.json();
	assert.ok(timeline.items.length > 0 && timeline.items.length <= 1000);
	const inspections = initial.filter(r => r.url().includes("/api/inspect?"));
	assert.ok(inspections.length && inspections.every(r => new URL(r.url()).searchParams.get("compact") === "1"));
	const detail: IDetail = await inspections.at(-1)!.json();
	assert.ok(detail.truncated && !detail.entity.evidence?.some(ref => ref.raw));

	// 浏览器的 transferSize 包含估算的响应头，另列实际编码后的响应体大小
	const transfer = await page.evaluate(() => {
		const entries = performance.getEntriesByType("navigation").concat(performance.getEntriesByType("resource"));
		for (const frame of document.querySelectorAll("iframe")) {
			if (frame.contentWindow) entries.push(...frame.contentWindow.performance.getEntriesByType("resource"));
		}
		const resources = entries as PerformanceResourceTiming[];
		const api = resources.filter(r => new URL(r.name).pathname.startsWith("/api/"));
		const list = api.find(r => new URL(r.name).pathname === "/api/events")!;
		return {
			bytes: resources.reduce((n, r) => n + r.transferSize, 0),
			encodedBytes: resources.reduce((n, r) => n + r.encodedBodySize, 0),
			apiBytes: api.reduce((n, r) => n + r.encodedBodySize, 0),
			apiDownloadMs: api.reduce((n, r) => n + r.responseEnd - r.responseStart, 0),
			pageMs: list.duration, pageBytes: list.encodedBodySize,
		};
	});
	assert.ok(transfer.apiBytes > 0 && transfer.pageBytes > 0);
	return { snap, firstRowMs, rows: list.items.length, tracks: timeline.items.length, transfer };
}

/**
 * 验证单独加载首屏长输出的摘要与原文，完整性校验不计入加载耗时
 * @param page 已经完成首屏渲染的页面
 */
async function longOutput(page: Page) {
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	const inspect = (response: Response) => {
		const url = new URL(response.url());
		return url.pathname === "/api/inspect" && url.searchParams.get("entity") === "e7";
	};
	const summary = page.waitForResponse(inspect);
	await page.locator('#events .event[data-entity="e7"]').click();
	const preview: IDetail = await (await summary).json();
	assert.ok(preview.truncated && !preview.entity.evidence?.some(ref => ref.raw));
	const button = page.locator('#detail[data-ready-entity="e7"] [data-load-full]');
	await button.waitFor();

	// 从明确请求原文的点击算起，直到同一活动的完整检查器挂载
	const full = page.waitForResponse(inspect);
	const start = performance.now();
	await button.click();
	await page.locator('#detail[data-ready-entity="e7"]:not([data-compact]) h2').waitFor();
	const ms = performance.now() - start;
	const body = await (await full).body();
	const detail: IDetail = JSON.parse(body.toString());
	assert.ok(!detail.truncated && detail.entity.id === "e7");
	assertStressEvidence(detail.entity.evidence![0]!);
	return { ms, bytes: body.length };
}

/**
 * 走工作台真实的逐行键盘导航，在浏览器内测至同一实体的检查器标题可见
 * @param page 已在逐条时序中选中首屏长输出的页面
 */
async function selections(page: Page) {
	return page.locator("#events").evaluate(async list => {
		const samples: number[] = [];
		const seen = new Set<string>();
		const warmup = 10;
		const count = 100;
		for (let i = 0; i < warmup + count; i++) {
			const previous = document.querySelector<HTMLElement>("#detail")!.dataset.readyEntity;
			const start = performance.now();
			list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));

			// 虚拟行和检查器可能先后更新，不能把上次的摘要或加载占位算作完成
			while (true) {
				await new Promise(resolve => requestAnimationFrame(resolve));
				const selected = list.querySelector<HTMLElement>('.event[aria-selected="true"]')?.dataset.entity;
				const ready = document.querySelector<HTMLElement>("#detail[data-compact]");
				if (selected && selected !== previous && ready?.dataset.readyEntity === selected && ready.querySelector("h2")?.getClientRects().length) {
					if (seen.has(selected)) throw new Error("重复选择 " + selected);
					seen.add(selected);
					if (i >= warmup) samples.push(performance.now() - start);
					break;
				}
				if (performance.now() - start > 5000) throw new Error("未切换至下一条摘要 " + previous);
			}
		}
		samples.sort((a, b) => a - b);
		return { warmup, count, p95Ms: samples[Math.ceil(count * .95) - 1]!, maxMs: samples.at(-1)! };
	});
}

/**
 * 连续输入缩放和平移手势，记录视窗实际变动的帧数和帧率
 * @param page 已加载全局密集轨道的页面
 */
async function timelineFps(page: Page) {
	const canvas = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	return canvas.evaluate(async chart => {
		const bar = document.querySelector("#scrollbar")!;
		const thumb = bar.querySelector("span")!;
		const rect = chart.getBoundingClientRect();
		const frames = 180;
		const fps = { zoom: 0, pan: 0, frames };
		for (const pan of [false, true]) {
			const wheel = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2 };
			if (pan) chart.dispatchEvent(new WheelEvent("wheel", { ...wheel, ctrlKey: true, deltaY: -320 }));
			const start = await new Promise<number>(resolve => requestAnimationFrame(resolve));
			let end = start;
			let changed = 0;
			let previous = pan ? bar.getAttribute("aria-valuenow") : thumb.style.width;
			for (let i = 0; i < frames; i++) {
				const direction = i % 10 < 5 ? -1 : 1;
				chart.dispatchEvent(new WheelEvent("wheel", {
					...wheel, ctrlKey: !pan, deltaX: pan ? direction * 20 : 0, deltaY: pan ? 0 : direction * 80,
				}));
				end = await new Promise<number>(resolve => requestAnimationFrame(resolve));
				const current = pan ? bar.getAttribute("aria-valuenow") : thumb.style.width;
				if (current !== previous) changed++;
				previous = current;
			}
			if (changed < frames / 2) throw new Error((pan ? "平移" : "缩放") + "仅变化 " + changed + " 帧");
			fps[pan ? "pan" : "zoom"] = changed * 1000 / (end - start);
		}
		return fps;
	});
}

/**
 * 检索唯一位于最后一页的回执，核实全局计数和摘要选择
 * @param page 当前仍在首页的工作台
 */
async function tailSearch(page: Page) {
	const start = performance.now();
	await page.locator("#query").fill("output:last-receipt");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	const hit = page.locator('#events .event[data-entity="e99999"][data-search="hit"]');
	await hit.waitFor();
	const ms = performance.now() - start;
	await hit.click();
	await page.locator('#detail[data-ready-entity="e99999"] h2').waitFor();
	return ms;
}

// 每次重新创建插件、配置目录、CLI、Worker 和浏览器，不复用已发布快照
for (let trial = 1; trial <= trials; trial++) test("十万实体冷开及索引后交互 " + trial + "/" + trials, { timeout: 210_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-stress-"));
	onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
	const fixture = await stressFixture(root);
	const url = await startCliServer(t, ["plugin", "dev", root], undefined, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport });
	page.setDefaultTimeout(15_000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const environment = { cpu: cpus()[0]?.model.trim(), ram: totalmem(), os: process.platform, release: release(), node: process.version,
		chromium: browser.version(), viewport };
	t.diagnostic(JSON.stringify({ trial, debug: trials === 1, environment, fixture }));

	const { snap, ...screen } = await coldOpen(page, url);
	const { metrics, count, elapsed } = snap;
	t.diagnostic(JSON.stringify({ trial, elapsed, metrics, screen }));
	assert.equal(count, fixture.entities);
	assert.ok(metrics && metrics.heap && metrics.rss && metrics.bytes.decompress && metrics.spilled);
	assert.equal(metrics.entities, fixture.entities);
	assert.equal(metrics.facts, fixture.facts);
	assert.equal(metrics.relations, fixture.relations);
	assert.equal(metrics.bytes.read, fixture.storedBytes);
	assert.equal(metrics.bytes.parse, fixture.bytes);
	assert.ok(elapsed <= 120_000);

	// 响应和帧率均为体验目标，保留实际数值与达标情况，避免将测量波动误判为数据缺失
	const long = await longOutput(page);
	const selection = await selections(page);
	const fps = await timelineFps(page);
	const searchMs = await tailSearch(page);
	const targets = { within100ms: selection.p95Ms <= 100, zoom60fps: fps.zoom >= 60, pan60fps: fps.pan >= 60 };
	t.diagnostic(JSON.stringify({ trial, long, selection, fps, searchMs, targets }));

	// 显式统计在交互计时之后独立执行，核对全量计数、分支归属和同键执行首尾去重
	const stats = new URL("api/statistics", url);
	stats.searchParams.set("snapshot", snap.id);
	const headers = { "x-agent-insights": "1" };
	const current = await (await page.request.get(stats.href, { headers })).json();
	assert.equal(current.entities, 99_600);
	assert.deepEqual(current.operations, { total: 24_900, roots: 6225, children: 18_675, partial: 0 });
	assert.equal(current.facts.execution, 24_900);
	assert.equal(current.units.command, 24_900);
	stats.searchParams.append("history", "current");
	stats.searchParams.append("history", "superseded");
	const all = await (await page.request.get(stats.href, { headers })).json();
	assert.equal(all.entities, fixture.entities);
	assert.equal(all.operations.total, fixture.operations);
	assert.equal(all.facts.execution, fixture.operations);
	assert.deepEqual(errors, []);
});
