import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { openPage } from "./browser.js";
import { onCleanup, startCliServer } from "./cli-server.js";

/**
 * 同一插件提供一个多页入口和一个小入口，用真实 HTTP 请求检验按需读取
 * @param t 测试结束时先停浏览器和服务，再释放临时输入
 * @param paired 是否为首条请求在最后一页补充独立回执
 */
async function fixture(t: TestContext, paired = false) {
	const folder = mkdtempSync(join(tmpdir(), "ainsights-ui-"));
	onCleanup(t, () => rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
	const root = join(folder, "fixtures");
	mkdirSync(root);
	writeFileSync(join(folder, "package.json"), JSON.stringify({
		name: "paged", version: "1.0.0", agentInsights: { id: "paged", entry: "index.mjs", apiVersion: 2 },
	}));
	writeFileSync(join(folder, "index.mjs"), `
		export default {
			apiVersion: 2, id: "paged", version: "1.0.0", name: "Paged",
			source: {
				/** 较大的入口置于最前，首屏自动打开它 */
				async *discover() {
					for (const id of ["large", "small"]) yield {
						id, label: { raw: id + " fixture" }, workspace: "demo", updatedAt: id === "large" ? 2 : 1,
						entries: [{ id, resource: id + ".jsonl" }],
					};
				},
				/**
				 * 原始顺序号和时间分别覆盖所有窗口，最后一页才包含特定关键词
				 * @param ctx 仅读取当前入口的合成数据
				 * @param entry 目录提供的入口键
				 */
				async *open(ctx, entry) {
					for await (const { ref, value } of ctx.jsonl(entry.resource)) {
						const id = entry.id + "-" + ref.line;

						// 独立回执在首屏之外，只有展开请求详情后才需要加载输出
						if (value.reply) {
							yield { entities: [{
								id, sequence: ref.line, type: "event", kind: "tool.result", evidence: [ref],
								scope: { stream: entry.id, segment: "one", history: "current" },
								attributes: { callEntity: value.reply, output: value.body },
								facts: [{ id, role: "receipt", channel: "tool", stage: "completed", finalForRequest: true,
									evidence: [0], result: { outcome: "success", output: value.body } }],
							}], relations: [{ kind: "respondsTo", confidence: "confirmed", basis: "nativeReference",
								from: { type: "fact", id }, to: { type: "fact", id: value.reply } }] };
							continue;
						}

						yield { entities: [{
							id, sequence: ref.line, start: 1000 + ref.line * 10, type: "event", kind: value.tool ? "tool" : "command",
							label: { raw: value.name }, text: value.body, evidence: [ref],
							scope: { stream: entry.id, segment: "one", history: "current" },
							facts: [{ id, role: "invocation", mode: "submit", evidence: [0],
								// 首页没有异常，第二页内可连续跳转两次，最后一页只有一次拒绝
								...([201, 203, 2401].includes(ref.line) && { decision: "denied" }),
								action: { kind: "command.run", input: value.name, command: { raw: value.name } },
								response: { channel: "tool", coverage: "observable" } }],
						}] };
					}
				},
			},
		};
	`);
	const input = Array.from({ length: 2401 }, (_, i) => JSON.stringify({
		...(paired && i === 0 && { tool: true }),
		name: i === 2400 ? "needle-end" : "common-" + i,
		body: i ? "text" : "L".repeat(125_000) + "long-trailer",
	}));
	if (paired) input.push(JSON.stringify({ reply: "large-1", body: "paired-output" }));
	writeFileSync(join(root, "large.jsonl"), input.join("\n") + "\n");
	writeFileSync(join(root, "small.jsonl"), '{"name":"secondary","body":"small body"}\n');
	const url = await startCliServer(t, ["plugin", "dev", folder], undefined, {
		...process.env, AGENT_INSIGHTS_HOME: join(folder, "profile"), AGENT_INSIGHTS_MARKET: resolve("market.json"),
	});
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1600, height: 900 } });
	page.setDefaultTimeout(9_000);
	const errors: string[] = [];
	const requests: URL[] = [];
	page.on("pageerror", error => errors.push(error.message));
	page.on("request", request => requests.push(new URL(request.url())));
	return { page, errors, requests, url };
}

/**
 * 让真实服务完成首次指定路由请求，延迟交付响应，模拟网络层已无法撤回的结果
 * @param page 尚未导航到工作台的测试页
 * @param target 需要暂缓的打开入口或筛选事件请求
 */
async function delayResponse(page: Page, target: "open" | "query") {
	await page.addInitScript(route => {
		const fetch = window.fetch;
		window.fetch = async function(input, options) {
			const result = fetch.call(window, input, options);
			const url = new URL(input instanceof Request ? input.url : String(input), location.href);
			if (route === "open" ? url.pathname !== "/api/open" : url.pathname !== "/api/events" || !url.searchParams.get("q")) return result;
			window.fetch = fetch;
			const data = await (await result).text();
			document.documentElement.dataset.late = "waiting";
			await new Promise<void>(resolve => document.addEventListener("release-response", () => resolve(), { once: true }));
			document.documentElement.dataset.late = options?.signal?.aborted ? "cancelled" : "live";
			return new Response(data);
		};
	}, target);
}

/**
 * 接收迟到响应并等到下一帧确认旧请求已被中止且新入口选择没有回退
 * @param page 已经切换到小入口的测试页
 */
async function checkLateResponse(page: Page) {
	await page.locator(".session-action").filter({ hasText: "small fixture" }).click();
	await page.locator('#detail[data-ready-entity="small-1"]').waitFor();
	await page.evaluate(() => document.dispatchEvent(new Event("release-response")));
	await page.locator('html[data-late="cancelled"]').waitFor();
	await page.evaluate(() => new Promise(requestAnimationFrame));
	assert.equal(await page.locator("#detail").getAttribute("data-ready-entity"), "small-1");
	assert.equal(await page.locator("#query").inputValue(), "");
	assert.equal(await page.locator("[data-page-next]").count(), 0);
}

test("首屏只读一页，远端命中可跨页定位，检查器按需展开原文，时间轴按可见区补充坐标", { timeout: 40_000 }, async t => {
	const { page, requests, errors, url } = await fixture(t);
	await page.goto(url);
	await page.locator('#detail[data-ready-entity="large-1"][data-compact]').waitFor();
	const events = requests.filter(item => item.pathname === "/api/events");
	assert.equal(events.length, 1);
	assert.equal(events[0]?.searchParams.get("limit"), "200");

	// 合成入口的每个操作都只有一个实体，单位对齐时切换时序应直接复用首屏
	assert.equal(events[0]?.searchParams.get("unit"), "operation");
	assert.equal(events[0]?.searchParams.get("offset"), "0");
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await page.locator('#events [role="treeitem"][data-entity="large-1"]').waitFor();
	const sequence = requests.filter(item => item.pathname === "/api/events");
	assert.equal(sequence.length, 1);
	assert.ok(requests.some(item => item.pathname === "/api/summary" && item.searchParams.has("compact")));
	assert.equal(requests.some(item => item.pathname === "/api/inspect" && !item.searchParams.has("compact")), false);
	assert.doesNotMatch(await page.locator("#detail").innerText(), /long-trailer/);
	await page.locator("#detail [data-load-full]").click();
	await page.locator('#detail[data-ready-entity="large-1"]:not([data-compact])').waitFor();
	assert.match(await page.locator("#detail").innerText(), /long-trailer/);

	// 缩放后的范围触发独立坐标查询，不翻取其他事件页
	const layer = page.waitForResponse(response => {
		const next = new URL(response.url());
		return next.pathname === "/api/timeline" && next.searchParams.has("start") && next.searchParams.has("end");
	});
	await page.getByRole("button", { name: "放大", exact: true }).click();
	assert.equal((await layer).status(), 200);
	assert.equal(requests.filter(item => item.pathname === "/api/events").length, sequence.length);

	// 页码跳转及筛选都由快照返回全局总数，清除筛选后恢复所选实体的所在页
	await page.locator("[data-page-next]").click();
	await page.locator('#events .event[data-entity="large-201"]').click();
	await page.locator('#detail[data-ready-entity="large-201"]').waitFor();
	await page.locator("[data-page-previous]").click();
	await page.locator('#events .event[data-entity="large-1"]').waitFor();
	const query = page.locator("#query");
	await query.fill("input:common-");
	await page.locator(".match-count").filter({ hasText: /2,?400/ }).waitFor();
	await query.fill("input:needle-end");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await page.locator('#events .event[data-entity="large-2401"]').click();
	await page.locator('#detail[data-ready-entity="large-2401"]').waitFor();
	await query.clear();
	await page.getByRole("spinbutton", { name: "跳转页码" }).waitFor();
	await page.locator('#events .event[aria-selected="true"][data-entity="large-2401"]').waitFor();
	assert.equal(await page.getByRole("spinbutton", { name: "跳转页码" }).inputValue(), "13");

	// 工作台只下载规范统计结果，不再逐页拉取紧凑行自行计数
	const compact = () => requests.filter(item => item.pathname === "/api/events" && item.searchParams.has("compact"));
	assert.equal(compact().length, 0);
	await page.getByRole("tab", { name: "统计", exact: true }).click();
	await page.locator("#events.stats .bar").first().filter({ hasText: /2,?401/ }).waitFor();
	assert.equal(compact().length, 0);
	assert.ok(requests.some(item => item.pathname === "/api/statistics" && item.searchParams.get("workbench") === "1"));
	assert.deepEqual(errors, []);
});

test("切换入口取消迟到的筛选，旧结果不能改变新选择", { timeout: 35_000 }, async t => {
	const { page, url, errors } = await fixture(t);
	await delayResponse(page, "query");
	await page.goto(url);
	await page.locator('#detail[data-ready-entity="large-1"]').waitFor();
	await page.locator("#query").fill("input:needle-end");
	await page.locator('html[data-late="waiting"]').waitFor();
	await checkLateResponse(page);
	assert.deepEqual(errors, []);
});

test("异常按全局代表循环跨页，分页边界的前后命中都可见", { timeout: 40_000 }, async t => {
	const { page, url, errors } = await fixture(t);
	await page.goto(url);
	await page.locator('#detail[data-ready-entity="large-1"]').waitFor();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	const issues = page.getByRole("button", { name: "仅看异常", exact: true });
	assert.match(await issues.getAttribute("title") ?? "", /3\s*项异常/);

	// 首屏空页、页内下一项、跳过无异常的中间页、首尾循环以及反向跳转
	for (const [direction, id] of [["下一项异常", 201], ["下一项异常", 203], ["下一项异常", 2401],
		["下一项异常", 201], ["上一项异常", 2401]] as const) {
		await page.getByRole("button", { name: direction, exact: true }).click();
		await page.locator('#events .event[aria-selected="true"][data-entity="large-' + id + '"]').waitFor();
		await page.locator('#detail[data-ready-entity="large-' + id + '"]').waitFor();
	}

	// 使用真实的服务端分页，前后两页的相邻事件都可以阅读
	await page.locator("#query").fill("input:common-");
	await page.locator(".match-count").filter({ hasText: /2,?400/ }).waitFor();
	await page.locator("#events").evaluate(node => { node.scrollTop = node.scrollHeight; });
	await page.locator('#events .event[data-entity="large-200"]').waitFor();
	await page.locator("[data-page-next]").click();
	await page.locator('#events .event[data-entity="large-201"]').waitFor();
	assert.deepEqual(errors, []);
});

test("统计轮询完整概览直至分析完成，保留已读的规范统计", { timeout: 35_000 }, async t => {
	const { page, url, requests, errors } = await fixture(t);
	let summaries = 0;
	await page.route("**/api/summary?*", async route => {
		if (new URL(route.request().url()).searchParams.has("compact")) return route.continue();
		const response = await route.fetch();
		const info = await response.json();

		// 只在第二次完整概览发布诊断，轻量概览不带 pending 标记
		const pending = ++summaries === 1;
		await route.fulfill({ response, json: { ...info, pending, diagnostics: [
			{ severity: "warning", message: pending ? "pending-fixture" : "finished-fixture" },
		] } });
	});
	await page.goto(url);
	await page.locator('#detail[data-ready-entity="large-1"]').waitFor();
	await page.getByRole("tab", { name: "统计", exact: true }).click();
	await page.locator("#events.stats").getByText("pending-fixture", { exact: true }).waitFor();
	await page.locator("#events.stats").getByText("finished-fixture", { exact: true }).waitFor();
	assert.equal(summaries, 2);
	assert.equal(requests.filter(item => item.pathname === "/api/events" && item.searchParams.has("compact")).length, 0);
	assert.equal(requests.filter(item => item.pathname === "/api/statistics" && item.searchParams.get("part") === "summary").length, 1);
	assert.deepEqual(errors, []);
});

test("读取中展示进度，手动取消后迟到的打开响应不会覆盖新入口", { timeout: 35_000 }, async t => {
	const { page, url, errors } = await fixture(t);
	await delayResponse(page, "open");
	await page.route("**/api/progress?*", route => route.fulfill({
		json: { stage: "associate", code: "build.associate", args: {}, retryable: false },
	}));
	await page.goto(url);
	await page.locator('html[data-late="waiting"]').waitFor();
	await page.locator(".landing").getByText("正在核对身份与关系…").waitFor();
	await page.getByRole("button", { name: "取消读取", exact: true }).click();
	await page.locator(".notice").filter({ hasText: "已取消本次读取" }).waitFor();
	await checkLateResponse(page);
	assert.deepEqual(errors, []);
});

test("故障提示仅来自稳定错误码，未知退出不误报内存不足，重新读取可以恢复", { timeout: 35_000 }, async t => {
	const { page, url, errors } = await fixture(t);
	const faults = [
		["resource.memory", 507, "内存不足"],
		["resource.timeout", 504, "已超时"],
		["resource.limit", 507, "超过读取限额"],
		["source.changed", 409, "来源发生变化"],
		["source.format", 422, "来源格式错误"],
		["worker.cancelled", 499, "已取消本次读取"],
		["contract.invalid", 400, "插件契约校验"],
		["worker.unknown", 500, "原因未确认"],
	] as const;
	let index = 0;
	await page.route("**/api/open?*", route => {
		const [code, status] = faults[index]!;
		return route.fulfill({ status, json: { code, error: "hidden-fixture", args: { path: "hidden-fixture" } } });
	});
	const retry = page.getByRole("button", { name: "重新读取", exact: true });
	await page.goto(url);
	for (; index < faults.length; index++) {
		if (index) await retry.click();
		const alert = page.locator(".notice").filter({ hasText: faults[index]![2] });
		await alert.waitFor();
		assert.doesNotMatch(await alert.innerText(), index === 0 ? /hidden-fixture/ : /hidden-fixture|内存不足/);
	}
	await page.unroute("**/api/open?*");
	await retry.click();
	await page.locator('#detail[data-ready-entity="large-1"]').waitFor();
	assert.deepEqual(errors, []);
});

test("分页首屏只读工具请求摘要，展开详情才加载唯一回执", { timeout: 40_000 }, async t => {
	const { page, requests, errors, url } = await fixture(t, true);
	await page.goto(url);
	await page.locator('#detail[data-ready-entity="large-1"][data-compact] [data-load-full]').click();
	await page.locator("#detail").getByText("paired-output", { exact: true }).first().waitFor();

	// 即使首屏结果已给出回执 ID，也必须先收到用户展开请求的操作
	const full = requests.filter(item => item.pathname === "/api/inspect" && !item.searchParams.has("compact"));
	assert.deepEqual(full.map(item => item.searchParams.get("entity")), ["large-1", "large-2402"]);
	assert.deepEqual(errors, []);
});
