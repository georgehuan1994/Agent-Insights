import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import type { TFlameWindow } from "../apps/workbench/flame/contract.ts";
import { formatTokens } from "../apps/workbench/flame/format.ts";
import type { IPage, ITimelinePage } from "../packages/engine/protocol.js";
import { openPage } from "./browser.js";
import { startCliServer, startWorkbench } from "./cli-server.js";

test("TAA 执行概览默认展示五条主轨道，切换用量和调整面板时保留选择、书签、视窗与分析区间", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.goto(url);
	const selected = page.locator('.process-activity[aria-current="true"]').filter({ hasText: "读取文件" });
	await selected.waitFor();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const bar = frame.getByRole("scrollbar", { name: "水平平移" });
	const range = page.getByRole("button", { name: "清除分析区间" });
	const bookmark = page.getByRole("button", { name: "标记当前活动" });
	const overview = page.locator("#overview");

	// 初始视图无需滚动即可看到最后的子代理轨道，排在主轨之后的原始记录仍可访问
	const tracks = frame.locator("aside section > div");
	const agent = frame.locator('aside section > div[data-visual="agent"]');
	await agent.waitFor();
	assert.deepEqual(await tracks.evaluateAll(rows => rows.slice(0, 5).map(row => row.getAttribute("data-visual"))),
		["prompt", "input", "file", "command", "agent"]);
	const agentBox = (await agent.boundingBox())!;
	assert.ok(agentBox.y + agentBox.height <= (await bar.boundingBox())!.y + 1);
	await page.locator(".chart-hint").filter({ hasText: /输入 Token.*主助手.*子代理/ }).waitFor();

	// 中文界面也按千缩写输入峰值，悬停刻度仍能读到完整数值
	const scale = frame.locator('[data-visual="input"] small').filter({ hasText: /^0–[\d.]+k$/ });
	await scale.waitFor();
	const title = await scale.getAttribute("title");
	assert.match(title!, /^0–\d{1,3}(,\d{3})+$/);
	assert.equal(await scale.innerText(), "0–" + formatTokens(Number(title!.slice(2).replaceAll(",", ""))));

	// 先标记所选文件读取，再框选一段与当前视窗不同的范围，防止放大面板误触发时间缩放
	await bookmark.click();
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + box.width * .05, box.y + 38);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .75, box.y + 38, { steps: 5 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await range.waitFor();
	await page.getByRole("button", { name: "放大", exact: true }).click();
	await frame.locator('#scrollbar[aria-disabled="false"]').waitFor();

	/** 记录工作台与图表分别维护的状态，避免只通过面板尺寸判断还原成功 */
	const snapshot = async () => ({
		selection: await selected.getAttribute("data-entity"),
		bookmark: await bookmark.getAttribute("aria-pressed"),
		range: await range.getAttribute("title"),
		start: await bar.getAttribute("aria-valuenow"),
		width: (await bar.locator("span").boundingBox())!.width,
	});
	const before = await snapshot();
	assert.equal(before.bookmark, "true");

	// 输入和输出轮流占用同一行，切换时不能在普通计量中重复显示另一项
	const usage = frame.locator('aside [data-track="metric.tokens.input"], aside [data-track="metric.tokens.output"]');
	const picker = usage.getByRole("combobox", { name: "切换 Token 指标" });
	assert.equal(await picker.inputValue(), "input");
	assert.deepEqual(await picker.locator("option").allTextContents(), ["输入 Token", "输出 Token"]);
	for (const mode of ["output", "input"]) {
		await picker.selectOption(mode);
		await frame.locator('[data-track="metric.tokens.' + mode + '"][data-visual="' + mode + '"]').waitFor();
		assert.equal(await usage.count(), 1);
		assert.deepEqual(await snapshot(), before);
	}

	// 放大和还原面板只改变可用高度，不能重置选中活动或已缩放的视窗
	const height = (await overview.boundingBox())!.height;
	await page.getByRole("button", { name: "放大时间轴面板" }).click();
	await page.getByRole("button", { name: "还原时间轴面板" }).waitFor();
	assert.ok((await overview.boundingBox())!.height > height * 1.7);
	assert.deepEqual(await snapshot(), before);
	await page.getByRole("button", { name: "还原时间轴面板" }).click();
	await page.getByRole("button", { name: "放大时间轴面板" }).waitFor();
	assert.ok(Math.abs((await overview.boundingBox())!.height - height) < 1);
	assert.deepEqual(await snapshot(), before);

	// 取消范围并返回全局，读数和书签仍保留，不重新强制定位教学片段
	await range.click();
	await page.getByRole("button", { name: "返回全局" }).click();
	await frame.locator('#scrollbar[aria-disabled="true"]').waitFor();
	assert.deepEqual(errors, []);

	// 看输出时保存的轨道顺序在刷新后仍生效，但新打开的会话默认看输入，已隐藏的指令轨道不会自动补回
	await picker.selectOption("output");
	await frame.locator('[data-visual="output"]').waitFor();
	await page.getByRole("button", { name: "管理轨道" }).click();
	await page.getByRole("button", { name: "上移文件操作" }).click();
	await page.getByRole("checkbox", { name: /用户指令/ }).click();
	await page.keyboard.press("Escape");
	await page.reload();
	await agent.waitFor();
	assert.equal(await picker.inputValue(), "input");
	assert.deepEqual(await tracks.evaluateAll(rows => rows.slice(0, 4).map(row => row.getAttribute("data-visual"))),
		["file", "input", "command", "agent"]);
	assert.equal(await frame.locator('aside section > div[data-visual="prompt"]').count(), 0);
	assert.deepEqual(errors, []);
});

test("TAA 默认聚焦诊断和修复，节选内的用量、子代理和压缩均可回到原活动", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6000);

	// 取工作台实际加载的活动和用量，时间窗从倒数第二次提问开始，不从首条历史消息开始
	const [events, layer] = await Promise.all([
		page.waitForResponse("**/api/events?*"),
		page.waitForResponse(response => response.url().includes("/api/timeline?") && response.url().includes("tokenView=series")),
		page.goto(url)
	]);
	const { items } = await events.json() as IPage;
	const { tokens, start: origin, end } = await layer.json() as ITimelinePage;
	const prompts = items.filter(row => row.message?.stage === "input");
	const start = prompts.at(-2)!.start!;
	assert.ok(tokens && origin < start && (tokens.base.total ?? 0) > 0);
	assert.match(prompts.at(-2)!.text!, /先查原因，别改代码/);
	const params = new URL(layer.url()).searchParams;
	assert.equal(Number(params.get("start")), start);
	assert.equal(Number(params.get("end")), end);

	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const bar = frame.locator("#scrollbar");
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="100"]').waitFor();
	await frame.locator('[data-track-part="compactions"]').waitFor();
	const bounds = (await canvas.boundingBox())!;
	const width = (await bar.locator("span").boundingBox())!.width;
	assert.ok(Math.abs(width / (await bar.boundingBox())!.width - (end - start) / (end - origin)) < .002);

	/**
	 * 按可见时钟和轨道中线计算命中点，前史增减不会改变测试的点击目标
	 * @param track 轨道标签或用量子行
	 * @param at 目标活动的 Unix 毫秒
	 */
	async function position(track: Locator, at: number) {
		const box = (await track.boundingBox())!;
		return { x: bounds.width * (at - start) / (end - start), y: box.y - bounds.y + box.height / 2 };
	}

	// 编辑和模型读数位于同一毫秒，子代理三次工具调用外的空白仍属于父派发
	const edit = items.find(row => row.endpoints?.some(p => p.role === "invocation" && p.action === "file.edit"))!;
	const model = items.find(row => row.kind === "model" && row.start === edit.start)!;
	const delegate = items.find(row => row.endpoints?.some(p => p.role === "invocation" && p.action === "agent.delegate"))!;
	const nested = items.filter(row => row.delegatedBy === delegate.id && row.kind === "tool");
	assert.equal(nested.length, 3);
	const grep = nested[0]!, source = nested[1]!, view = nested[2]!;
	const receipt = items.find(row => row.delegatedBy === delegate.id && row.kind === "tool.result" && row.start === grep.end)!;
	const current = page.locator('.process-activity[aria-current="true"]');
	for (const [track, row, at, caption] of [
		["input", model, model.start!, "模型响应"],
		["file", edit, edit.start!, "Edit"],
		["agent", grep, (grep.start! + grep.end!) / 2, "Grep"],
		["agent", receipt, receipt.start!, "Grep"],
		["agent", source, source.start!, "TAA.cpp"],
		["agent", view, view.start!, "ViewState.cpp"],
		["agent", delegate, (view.end! + delegate.end!) / 2, "Explore"]
	] as const) {
		const point = await position(frame.locator('aside section > div[data-visual="' + track + '"]'), at);
		if (track === "input") {
			// 同一次响应的缓存读写仅作明细，点击柱子时仍应定位模型活动
			const usage = tokens.buckets.find(item => item.at === at)!;
			await canvas.hover({ position: point });
			const tooltip = frame.locator("#tooltip:visible");
			await tooltip.filter({ hasText: "输入 Token" }).waitFor();
			const text = await tooltip.innerText();
			assert.ok(text.includes(usage.input!.toLocaleString("zh-CN") + " Token"));
			assert.ok(text.includes("缓存读取 Token " + usage.cached!.toLocaleString("zh-CN")));
			assert.ok(text.includes("缓存写入 Token " + usage.created!.toLocaleString("zh-CN")));
		}
		await canvas.click({ position: point });
		await page.locator("#detail .identity").getByText("#" + row.sequence, { exact: true }).waitFor();
		await current.filter({ hasText: caption }).waitFor();
	}

	// 失败和编辑之间应能悬停看到压缩中，点击标记后查看同一条摘要和完整保留清单
	const mark = tokens.compactions[0]!;
	assert.equal(mark.stage, "interval");
	assert.ok(mark.start < mark.end && mark.end <= edit.start!);
	await canvas.hover({ position: await position(frame.locator('[data-track-part="context"]'), (mark.start + mark.end) / 2) });
	await frame.locator("#tooltip:visible").filter({ hasText: "压缩中" }).waitFor();
	await canvas.click({ position: await position(frame.locator('[data-track-part="compactions"]'), mark.start) });
	const compression = page.locator("#detail .compaction-details");
	await compression.locator(".compaction-summary pre").filter({ hasText: /尚未修改代码.*PrevViewSize/ }).waitFor();
	assert.equal(await page.locator("#detail").getAttribute("data-ready-entity"), mark.entity);
	const change = await compression.locator(".compaction-change").innerText();
	assert.ok(change.includes(mark.before!.toLocaleString("zh-CN") + " → " + mark.after!.toLocaleString("zh-CN") + " Token"));
	assert.ok(change.includes("释放 " + (mark.before! - mark.after!).toLocaleString("zh-CN") + " Token"));
	await compression.locator(".retained-list summary").click();
	const retained = compression.locator(".retained-message pre");
	await retained.nth(1).waitFor();
	assert.equal(await retained.count(), 2);
	assert.match(await retained.first().innerText(), /建议把历史采样换算改用 .*PrevViewSize.*还没改代码。$/);
	assert.equal(await retained.last().innerText(), prompts.at(-1)!.text);
});

test("时间轴和顺序轴同步滚动轨道、平移和指针缩放，保留独立的分析区间", { timeout: 45_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	// 演示样本切换到顺序轴时重叠层减少，固定较小高度确保两种时钟下都有离屏轨道
	await page.addInitScript(() => localStorage.setItem("ai.layout", JSON.stringify({ height: 150 })));
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const labels = frame.locator("aside section");
	const bar = frame.getByRole("scrollbar", { name: "水平平移" });
	const thumb = bar.locator("span");
	const range = page.getByRole("button", { name: "清除分析区间" });
	const clocks = page.getByRole("tablist", { name: "时钟域" });
	const fit = page.getByRole("button", { name: "返回全局" });
	await canvas.waitFor();
	const chart = page.frames().find(f => f.url().endsWith("/flame/index.html"))!;

	/** 读取滑块相对可移动距离的百分比，便于核对不同画布宽度下的视窗起点 */
	const position = async () => Number(await bar.getAttribute("aria-valuenow"));

	/** 同时记录框选端点、命中数和异常数，区间移出视窗后仍须保留分析结果 */
	const analysis = async () => [await range.innerText(), await page.locator(".match-count").innerText(), await page.locator(".exceptions").innerText()];
	for (const sequence of [false, true]) {
		if (sequence) {
			// 用方向键切换页签后，上一轮保留的局部视窗和框选都应重置
			await clocks.getByRole("tab", { name: "时间轴", selected: true }).press("ArrowRight");
			await range.waitFor({ state: "detached" });
			await frame.getByText("测试命令", { exact: true }).and(frame.locator("span")).waitFor();
		}
		const active = clocks.getByRole("tab", { name: sequence ? "顺序轴" : "时间轴", selected: true });
		await active.waitFor();
		await frame.locator('#scrollbar[aria-disabled="true"]').waitFor();

		// my-agent 只上报输出，两种时钟都应直接显示输出轨，省去不可用的切换操作
		await labels.locator('[data-visual="output"]').getByText("输出 Token", { exact: true }).waitFor();
		assert.equal(await labels.locator('[data-visual="input"], [data-visual="output"] select').count(), 0);

		const box = (await canvas.boundingBox())!;
		const track = (await bar.boundingBox())!;
		assert.ok(Math.abs(track.width - box.width) < 1 && track.y >= box.y + box.height - 1);
		assert.equal((await thumb.boundingBox())!.width, track.width);

		// 滚到底部后点击末轨，时间轴是第 6930 毫秒的权限记录，顺序轴是第 15 项的输出计量
		const top = await labels.evaluate(el => el.getBoundingClientRect().y);
		await canvas.hover();
		await page.mouse.wheel(0, 5000);
		await chart.waitForFunction(() => document.querySelector("aside section")!.getBoundingClientRect().bottom <= document.querySelector("#scrollbar")!.getBoundingClientRect().top);
		const last = (await frame.getByText(sequence ? "输出 Token" : "权限", { exact: true }).boundingBox())!;
		assert.ok(last.y + last.height <= track.y && last.y >= box.y);
		assert.equal((await thumb.boundingBox())!.width, track.width);
		await page.mouse.move(box.x + box.width * (sequence ? 14 / 15 : 6930 / 14320), last.y + last.height / 2);
		await page.locator(".chart-hint").filter({ hasText: sequence ? "汇总验证结果" : "允许修改工作区" }).waitFor();
		await page.mouse.down();
		await page.mouse.up();
		await page.locator(sequence ? '[data-entity="summarize"][aria-selected=true]' : '[data-entity="write"][aria-selected=true]').waitFor();

		// 轨道名称也能滚回第一层，普通滚动不应改变倍率
		await page.mouse.move(last.x + 10, last.y + last.height / 2);
		await page.mouse.wheel(0, -5000);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y === y, top);
		assert.equal((await thumb.boundingBox())!.width, track.width);

		// 时间轴的输出柱在指令下方，按模型开始时刻定位，避免把整段模型耗时当成输出
		if (!sequence) {
			const output = (await frame.getByText("输出 Token", { exact: true }).boundingBox())!;
			const x = box.x + box.width * 12200 / 14320, y = output.y + output.height / 2;
			await page.mouse.move(x, y);
			await page.locator(".chart-hint").filter({ hasText: "汇总验证结果" }).waitFor();
			await page.mouse.click(x, y);
			await page.locator('[data-entity="summarize"][aria-selected=true]').waitFor();
		}

		// 按起点落入半开窗口计数，时间轴起点早于失败命令，顺序轴右端 #10 不计
		const y = box.y + 38;
		await page.mouse.move(box.x + box.width * (sequence ? .15 : .12), y);
		await page.keyboard.down("Shift");
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * .6, y, { steps: 6 });
		await page.mouse.up();
		await page.keyboard.up("Shift");
		const before = await analysis();
		if (sequence) assert.deepEqual(before, ["#3 – #10", "7", "异常 1"]);
		else assert.deepEqual(before.slice(1), ["9", "异常 1"]);

		// 以偏离中心的指针缩放，指针下的原坐标应在滑块中保持同一相对位置
		const anchor = box.x + box.width * .32;
		await page.mouse.move(anchor, y);
		await page.keyboard.down("Control");
		await page.mouse.wheel(0, -180);
		await page.keyboard.up("Control");
		await frame.locator('#scrollbar[aria-disabled="false"]').waitFor();
		const zoom = (await thumb.boundingBox())!;
		assert.ok(zoom.width < track.width && Math.abs(zoom.x + zoom.width * .32 - anchor) < 2);
		const origin = await position();

		// 横向只显示局部时，纵向滚动仍保留视窗起点和跨度
		await page.mouse.wheel(0, 120);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y < y, top);
		assert.equal(await position(), origin);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		await page.mouse.wheel(0, -5000);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y === y, top);

		// Shift 滚轮、触控板横滑及普通侧拖只移动视窗，保留原选中项
		await page.keyboard.down("Shift");
		await page.mouse.wheel(0, 100);
		await page.keyboard.up("Shift");
		await chart.waitForFunction(x => Number(document.querySelector("#scrollbar")!.getAttribute("aria-valuenow")) > x, origin);
		await page.mouse.wheel(-80, 0);
		await chart.waitForFunction(x => Number(document.querySelector("#scrollbar")!.getAttribute("aria-valuenow")) < x, origin);
		const shifted = await position();
		await page.mouse.down();
		await page.mouse.move(anchor - 60, y, { steps: 5 });
		await page.mouse.up();
		assert.ok(await position() > shifted);
		assert.equal(await labels.evaluate(el => el.getBoundingClientRect().y), top);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("entity"), "summarize");

		// 将滑块拖至右端，反向移动少量距离后应立即离开端点，继续拖至左端
		await thumb.hover();
		await page.mouse.down();
		await page.mouse.move(track.x + track.width - 1, track.y + 4, { steps: 4 });
		assert.equal(await position(), 100);
		await page.mouse.move(track.x + track.width - 6, track.y + 4);
		assert.ok(await position() < 100);
		await page.mouse.move(track.x + 1, track.y + 4, { steps: 4 });
		await page.mouse.up();
		assert.equal(await position(), 0);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		assert.deepEqual(await analysis(), before);
		await fit.click();
		assert.deepEqual(await analysis(), before);
		assert.equal((await thumb.boundingBox())!.width, track.width);
		await page.getByRole("button", { name: "放大", exact: true }).click();

		// 重复点击当前页签应保留缩放和分析区间
		await active.click();
		assert.ok((await thumb.boundingBox())!.width < track.width);
		assert.deepEqual(await analysis(), before);
	}

	// 窄屏下同时显示框选区间和工具栏时，两个轴页签仍应完整可见
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator(".library").waitFor({ state: "detached" });
	assert.ok(await clocks.evaluate(el => el.scrollWidth <= el.clientWidth));
	await page.setViewportSize({ width: 1366, height: 768 });
	await page.locator(".library").waitFor();

	// 清除分析区间只解除范围限制，搜索词与异常开关仍由各自的控件维护
	await page.locator("#query").fill("type:command");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	const exceptions = page.getByRole("button", { name: "仅看异常" });
	await exceptions.click();
	await range.click();
	assert.equal(await page.locator("#query").inputValue(), "type:command");
	assert.equal(await exceptions.getAttribute("aria-pressed"), "true");

	// 让所有轨道同时可见，普通滚轮仍不缩放，收起侧栏只改变像素宽度
	const span = (await thumb.boundingBox())!.width / (await bar.boundingBox())!.width;
	const origin = await position();
	await page.setViewportSize({ width: 1600, height: 1080 });
	await page.getByRole("separator", { name: "调整时间轴高度" }).dblclick();
	await chart.waitForFunction(() => document.querySelector("aside section")!.getBoundingClientRect().bottom < document.querySelector("#scrollbar")!.getBoundingClientRect().top);
	const wide = (await bar.boundingBox())!.width;
	await canvas.hover();
	await page.mouse.wheel(0, 120);
	await page.locator("#show-nav").click();

	// 展开轨道和收起侧栏可能连续改变宽度，等最后一次绘制同步滚动条后再比较缩放比例
	await page.locator(".library").waitFor({ state: "detached" });
	await chart.waitForFunction(width => {
		const track = document.querySelector("#scrollbar")!.getBoundingClientRect().width;
		return track > width && Math.abs(track - document.querySelector("#chart")!.getBoundingClientRect().width) < 1;
	}, wide);
	assert.equal(await position(), origin);
	assert.ok(Math.abs((await thumb.boundingBox())!.width / (await canvas.boundingBox())!.width - span) < .001);

	// 顺序轴首尾均可从事件表定位，键盘移开后再次点击同一活动应恢复到末端
	await exceptions.click();
	await page.locator("#query").fill("");
	await page.locator(".match-count").filter({ hasText: /^16$/ }).waitFor();
	await page.locator('#events [data-entity="grid"]').click();
	assert.equal(await position(), 0);
	const end = page.locator('#events [data-entity="done"]');
	await end.click();
	assert.equal(await position(), 100);
	await bar.press("Home");
	assert.equal(await position(), 0);
	await end.click();
	assert.equal(await position(), 100);
	assert.deepEqual(errors, []);
});

test("并行同名代理在合并、展开和反向定位时保留真实调用，切换输入和输出后堆叠柱可选中原响应", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-parallel-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "parallel-test", version: "1.0.0",
		agentInsights: { id: "parallel-test", apiVersion: 2, entry: "index.ts" } }));

	// 两个同名代理同时执行 Read，只有第二个失败，子调用与派发均给出同钟真实终点
	writeFileSync(join(root, "index.ts"), `export default {
		id: "parallel-test", name: "并行派发", apiVersion: 2, version: "1.0.0",
		messages: { input: { args: {}, defaultMessage: "Input", context: "Input tokens", translations: { zh: "输入" } },
			output: { args: {}, defaultMessage: "Output", context: "Output tokens", translations: { zh: "输出" } } },
		contributes: { metrics: [
			{ id: "tokens.input", label: { key: "input" }, mode: "delta", unit: "token", aggregation: "sum" },
			{ id: "tokens.output", label: { key: "output" }, mode: "delta", unit: "token", aggregation: "sum" }
		] },
		source: {
			async *discover() { yield { id: "parallel", label: { raw: "并行回归" }, entries: [{ id: "pair" }] }; },
			async *open(ctx) {
				await ctx.json("package.json");
				const ref = ctx.evidence("package.json");
				const dispatch = (id, start, end) => ({ evidence: [ref], facts: [{
					id: "dispatch-" + id, role: "execution", unit: "task", lifecycle: "ended", evidence: [0],
					action: { kind: "agent.delegate" }, start: { clock: "unix", ms: start }, end: { clock: "unix", ms: end }
				}] });
				const scope = { stream: "batch", segment: "current", history: "current" };
				const rows = [
					["start", "event", "开始", 0], ["a", "agent", "Explore", 1000, 7000],
					["b", "agent", "Explore", 1500, 7500], ["ra", "tool", "Read", 2500, 3500],
					["rb", "tool", "Read", 2500, 3500], ["main", "message.assistant", "主线响应", 5000],
					["child", "message.assistant", "并行响应", 5000], ["end", "event", "结束", 10000]
				];
				yield {
					entities: rows.map(([id, kind, title, start, end], sequence) => ({ id, kind, label: { raw: title }, scope, sequence, start, ...(end && { end }),
						type: end ? "span" : "event", status: id === "rb" ? "failed" : "success", ...(kind === "agent" ? dispatch(id, start, end) : { evidence: [] }) })),
					relations: [["a", "ra"], ["b", "rb"], ["b", "child"]].map(([from, to]) => ({ from: { type: "entity", id: from },
						to: { type: "entity", id: to }, basis: "nativeReference", kind: "contains", confidence: "confirmed" })),
					measurements: ["main", "child"].flatMap((subject, i) => [
						{ id: "input-" + i, subject, scope: subject, metric: "tokens.input", value: i ? 321 : 654, mode: "delta", unit: "token" },
						{ id: "output-" + i, subject, scope: subject, metric: "tokens.output", value: i ? 44 : 249, mode: "delta", unit: "token" }
					])
				};
			}
		}
	}`);
	const url = await startCliServer(t, ["plugin", "dev", root, "--root", root], root);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(5000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const frame = page.frameLocator("iframe");
	const agent = frame.locator('[data-visual="agent"]');
	const canvas = frame.locator("canvas");
	const toggle = agent.getByRole("button");
	const bar = frame.locator("#scrollbar");
	await toggle.waitFor();
	assert.equal(await toggle.getAttribute("aria-expanded"), "false");
	assert.ok(await agent.evaluate(row => row.classList.contains("error")));

	/**
	 * 按时间轴上可见条带的相对位置点击，避开轨道文字和边框
	 * @param row 目标轨道
	 * @param x 全局时间占比
	 * @param y 轨道内部高度占比
	 */
	async function point(row: Locator, x: number, y: number) {
		const line = (await row.boundingBox())!, box = (await canvas.boundingBox())!;
		await page.mouse.click(box.x + x * box.width, line.y + y * line.height);
	}

	/**
	 * 从实际选中行核对调用身份，同名时不能单凭详情标题判断
	 * @param id 合成样本的原始标识
	 */
	const selected = (id: string) => page.locator('#events [data-entity="' + id + '"][aria-selected=true]').waitFor();

	// 紧凑时先点第一个调用，再点右端的 +1 展开，第二行应能独立选中
	await point(agent, .30, .5);
	await selected("ra");
	await point(agent, .965, .5);
	await frame.locator('div[data-visual="agent"] button[aria-expanded="true"]').waitFor();
	await point(agent, .30, .75);
	await selected("rb");
	await page.getByRole("button", { name: "还原时间轴面板" }).click();
	await point(agent, .60, .5);
	await selected("b");
	await page.locator('#events [data-entity="ra"]').click();
	await point(agent, .60, .5);
	await selected("a");
	assert.equal(await bar.getAttribute("aria-disabled"), "true");
	await page.locator(".exceptions").filter({ hasText: "异常 1" }).waitFor();

	// 在相同的时间区间切换指标，检查悬浮合计和候选读数均未复用另一指标的缓存
	const dialog = page.getByRole("dialog", { name: /选择活动/ });
	for (const [mode, tip, main, child, id] of [
		["input", /输入 Token.*975 Token.*654.*321$/, 654, 321, "main"],
		["output", /输出 Token.*293 Token.*249.*44$/, 249, 44, "child"]
	] as const) {
		if (mode === "output") await frame.locator('[data-visual="input"] select').selectOption(mode);
		const usage = frame.locator('[data-visual="' + mode + '"]');
		const area = (await usage.boundingBox())!, box = (await canvas.boundingBox())!;
		await canvas.hover({ position: { x: box.width * .51, y: area.y - box.y + area.height / 2 } });
		await frame.locator("#tooltip").filter({ hasText: tip }).waitFor();
		await point(usage, .51, .5);
		const primary = dialog.getByText("主助手 " + main + " Token", { exact: true });
		const delegated = dialog.getByText("子代理 " + child + " Token", { exact: true });
		await primary.waitFor();
		await delegated.waitFor();
		await (id === "main" ? primary : delegated).click();
		await selected(id);
	}
	assert.deepEqual(errors, []);
});

test("视窗边缘按实际成员命中重叠条，离屏输出不参与点击，键盘定位保留倍率", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const page = await openPage(t, { viewport: { width: 1000, height: 260 } });
	await page.goto(url + "flame/index.html");
	const canvas = page.locator("canvas");
	await page.evaluate(() => {
		const api = (window as typeof window & TFlameWindow).flame;

		// 前七层占满窗口，第八层两项重叠，前一项和两次模型读数均落在窗口左侧
		const busy = Array.from({ length: 7 }, (_, id) => ({ id: "task-" + id, title: "任务", start: 0, end: 1000 }));
		const samples = [599.8, 599.9].map(start => ({ id: "m-" + start, title: "响应", start, end: start, value: 10 }));
		api.mount({ full: [0, 1000], sequence: false, tracks: [
			{ key: "output", title: "输出", visual: "output", entries: samples },
			{ key: "command", title: "任务", visual: "command", entries: [...busy,
				{ id: "early", title: "先结束", start: 0, end: 400 },
				{ id: "late", title: "后结束", start: 300, end: 1000 }] },
		] }, {
			/**
			 * 记录点选的唯一活动
			 * @param id 命中的活动标识
			 */
			select(id) { document.body.dataset.selection = id; },

			/**
			 * 记录重叠候选，便于区分误命中与单选
			 * @param ids 同一指针位置命中的活动标识
			 */
			cluster(ids) { document.body.dataset.selection = ids.join(","); },

			/**
			 * 记录键盘定位产生的视窗
			 * @param view 当前时钟的可见区间
			 */
			window(view) { document.body.dataset.view = view.join(","); },

			/** 测试不放大面板 */
			expand() {},

			/** 测试不请求预览 */
			hover() {},

			/** 测试不框选区间 */
			range() {}
		});
		api.setState({ light: true, expanded: false, marks: [], selected: "", window: [600, 900] });
	});
	const box = (await canvas.boundingBox())!;
	const output = (await page.locator('[data-visual="output"]').boundingBox())!;
	const commands = (await page.locator('[data-visual="command"]').boundingBox())!;
	const result = page.locator("body");
	await canvas.click({ position: { x: 1, y: output.y + output.height / 2 } });
	assert.equal(await result.getAttribute("data-selection"), null);
	await canvas.click({ position: { x: box.width / 2, y: commands.y + commands.height * 15 / 16 } });
	assert.equal(await result.getAttribute("data-selection"), "late");
	await canvas.press("End");
	assert.equal(await result.getAttribute("data-view"), "150,450");
});
