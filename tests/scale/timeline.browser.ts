import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import type { IOverview, IPage, ITimelinePage } from "../../packages/engine/protocol.js";
import { openPage } from "../browser.js";
import { startCliServer } from "../cli-server.js";

/**
 * 在分页和混合轨道下核对滚轮输入连续改变视窗，长时间帧率采样由独立压测负责
 * @param canvas 当前工作台的时间轴画布
 */
async function checkViewport(canvas: Locator) {
	await canvas.evaluate(async el => {
		const bar = el.ownerDocument.querySelector("#scrollbar")!;
		const thumb = bar.querySelector("span")!;
		const rect = el.getBoundingClientRect();
		const wheel = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2 };

		// 锚定画布中心连续放大，给向右平移留出足够空间
		for (const pan of [false, true]) {
			let previous = pan ? Number(bar.getAttribute("aria-valuenow")) : parseFloat(thumb.style.width);
			for (let i = 0; i < 3; i++) {
				el.dispatchEvent(new WheelEvent("wheel", {
					...wheel, ctrlKey: !pan, deltaX: pan ? 20 : 0, deltaY: pan ? 0 : -80,
				}));
				await new Promise(requestAnimationFrame);
				const current = pan ? Number(bar.getAttribute("aria-valuenow")) : parseFloat(thumb.style.width);
				if (!(pan ? current > previous : current < previous)) throw new Error(pan ? "视窗未平移" : "视窗未缩放");
				previous = current;
			}
		}
	});
}

test("超过分页阈值的活动支持虚拟列表吸顶、时间轴交互与末页跳转", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-browser-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "scale-test", version: "1.0.0",
		agentInsights: { id: "scale-test", apiVersion: 2, entry: "index.ts" } }));

	// 用 2001 项触发超过 2000 项的分页路径，首屏 200 项保留两级分支和跨屏子树
	writeFileSync(join(root, "index.ts"), `export default {
		id:"scale-test",name:"大规模样本",apiVersion: 2,version:"1.0.0",source:{
			async *discover(){yield {id:"scale",label:{raw:"多页合成记录"},entries:[{id:"large"}]};},
			async *open() {
				const scope = { stream: "batch", segment: "current", history: "current" };
				for (let offset = 0; offset < 2001; offset += 1000) {
					const entities=[];
					for (let i = offset; i < Math.min(offset + 1000, 2001); i++) {
						entities.push({id:"e"+i,type:"span",kind:"command",label:{raw:"检查 "+i},scope,
							sequence:i,start:1000000+i*8,end:1000043+i*8,duration:43,status:i===1?"denied":i%10===0?"failed":"success",evidence:[]});
					}
					const relations=offset===0?entities.slice(1,160).map((e,i)=>({
						from:{type:"entity",id:i>=32&&i<63?"e32":i>=64&&i<95?"e64":i>=128?"e128":"e0"},to:{type:"entity",id:e.id},basis:"nativeReference",kind:"contains",confidence:"confirmed"
					})):[];
					yield {entities,relations};
				}
			}
		}
	}`);
	const url = await startCliServer(t, ["plugin", "dev", root, "--root", root], root);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const pages: URL[] = [];
	page.on("response", res => {if (res.url().includes("/api/events?")) pages.push(new URL(res.url()));});
	await page.goto(url);
	await page.locator("#detail h2").filter({ hasText: /^检查 0$/ }).waitFor();
	assert.equal(pages.length, 1);
	assert.equal(pages[0]!.searchParams.get("limit"), "200");
	assert.equal(await page.getByRole("spinbutton", { name: "跳转页码" }).getAttribute("max"), "11");
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	const mounted = await page.getByRole("treeitem").count();
	assert.ok(mounted > 0 && mounted < 80);
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	assert.ok(await page.getByRole("treeitem").count() < 80);

	// 指针停在同一位置，滚动后应从根分支切到子分支，移出后恢复选中根项的参考线
	const list = page.locator("#events");
	const line = list.locator(".tree-guide");
	const first = list.locator('[data-entity="e0"]');
	const sticky = list.locator('[role="treeitem"].sticky');
	const height = (await first.boundingBox())!.height;
	assert.equal(await sticky.count(), 0);
	await list.locator('[data-entity="e2"]').hover();
	const rootLine = (await line.boundingBox())!;
	await list.evaluate((el, h) => {el.scrollTop = 32 * h;}, height);
	await first.and(sticky).waitFor();
	await list.locator('[data-entity="e34"]').waitFor();
	const nestedLine = (await line.boundingBox())!;
	assert.equal(nestedLine.x - rootLine.x, 24);
	assert.equal(nestedLine.height, 31 * height - 9);
	await page.mouse.move(0, 0);
	assert.equal((await line.boundingBox())!.height, rootLine.height);

	// 滚到各分支中段，祖父和父项应依次占据前两行，原实体不能额外渲染副本
	const top = (await list.boundingBox())!.y;
	for (const parent of [32, 64]) {
		await list.evaluate((el, y) => {el.scrollTop = y;}, (parent + 16) * height);
		await list.locator('[data-entity="e' + (parent + 20) + '"]').waitFor();
		for (const [level, index] of [0, parent].entries()) {
			const row = list.locator('[data-entity="e' + index + '"]');
			await row.and(sticky).waitFor();
			assert.equal(await row.count(), 1);
			assert.equal((await row.boundingBox())!.y, top + level * height);
		}
		assert.equal(await sticky.count(), 2);
	}

	// 点击吸顶父项仍可查看对应详情，后退还原滚动位置和之前的选中项
	await list.locator('.sticky[data-entity="e64"]').click();
	await page.locator("#detail h2").filter({ hasText: /^检查 64$/ }).waitFor();
	await page.goBack();
	await page.locator("#detail h2").filter({ hasText: /^检查 0$/ }).waitFor();
	await page.waitForFunction(y => document.getElementById("events")!.scrollTop === y, 80 * height);
	await first.and(sticky).waitFor();
	assert.equal(await first.getAttribute("aria-selected"), "true");

	// 键盘上移到吸顶区域内原本被遮住的子项时，目标应完整露在父项下方
	await list.locator('[data-entity="e82"]').click();
	await list.press("ArrowUp");
	const previous = list.locator('[data-entity="e81"][aria-selected="true"]');
	await previous.waitFor();
	assert.equal((await previous.boundingBox())!.y, top + 2 * height);

	// 从吸顶行收起当前分支后，选择留在原父项，仍可在同一位置展开
	const branch = list.locator('[data-entity="e64"]');
	await branch.getByRole("button", { name: "折叠" }).click();
	await branch.getByRole("button", { name: "展开" }).waitFor();
	assert.equal(await branch.getAttribute("aria-selected"), "true");
	assert.equal((await branch.boundingBox())!.y, top + height);
	await branch.getByRole("button", { name: "展开" }).click();

	// 父项与祖父项同时到达子树末尾，父项应先被下一棵树推走，祖父项最后离开
	await list.evaluate((el, y) => {el.scrollTop = y;}, 158.5 * height);
	const lastParent = list.locator('.sticky[data-entity="e128"]');
	await lastParent.waitFor();
	assert.equal((await lastParent.boundingBox())!.y, top + height / 2);
	await list.evaluate((el, y) => {el.scrollTop = y;}, 159 * height);
	await lastParent.waitFor({ state: "detached" });
	assert.equal(await sticky.count(), 1);
	assert.equal(await sticky.getAttribute("data-entity"), "e0");
	await list.evaluate((el, y) => {el.scrollTop = y;}, 160 * height);
	await sticky.waitFor({ state: "detached" });

	// 逐条时序不固定祖先，先选中首条再切回层级，避免跟随离屏的第 64 项
	await page.getByRole("button", { name: "切换到逐条时序" }).click();
	await list.evaluate((el, h) => {el.scrollTop = 80 * h;}, height);
	await list.locator('[data-entity="e84"]').waitFor();
	assert.equal(await sticky.count(), 0);
	await list.press("Home");
	await first.and(page.locator('[aria-selected="true"]')).waitFor();
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	await first.getByRole("button", { name: "折叠" }).waitFor();
	assert.equal(await sticky.count(), 0);

	// 在末页跳转前确认轨道仍能响应手势，首屏不同活动可逐次切换详情
	await checkViewport(page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first());
	for (const index of [1, 6]) {
		await list.locator('[data-entity="e' + index + '"]').click();
		await page.locator("#detail h2").filter({ hasText: new RegExp("^检查 " + index + "$") }).waitFor({ timeout: 5000 });
	}

	// 末页只有一项，End 必须定位全局末项并请求正确的页起点
	await page.locator("#events").press("End");
	await page.locator("#detail h2").filter({ hasText: /^检查 2000$/ }).waitFor();
	assert.equal(pages.at(-1)?.searchParams.get("offset"), "2000");

	// 每十项一次失败，另含一项拒绝，筛选后的 202 项仍需跨页导航
	await page.getByRole("button", { name: "仅看异常" }).click();
	await page.locator('.page-nav[aria-busy="false"] input[max="2"]').waitFor({ timeout: 5000 });
	await page.locator("#events").press("Home");
	await page.getByRole("button", { name: "下一项异常" }).click();
	await page.locator("#detail h2").filter({ hasText: /^检查 1$/ }).waitFor();
	assert.deepEqual(errors, []);
});

test("十万条混合活动的时间轴点击、连续缩放和平移", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-timeline-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "mixed-trace", version: "1.0.0",
		agentInsights: { id: "mixed-trace", apiVersion: 2, entry: "index.ts" } }));

	// 前 200 秒留给独立命令，便于按真实坐标点选，后 800 秒每十条含两个并行派发、各自的输出和调用以及主线活动
	writeFileSync(join(root, "index.ts"), `export default {
		id: "mixed-trace", name: "混合轨道样本", apiVersion: 2, version: "1.0.0",
		messages: { input: { args: {}, defaultMessage: "Input", context: "Input tokens", translations: { zh: "输入" } },
			output: { args: {}, defaultMessage: "Output", context: "Output tokens", translations: { zh: "输出" } } },
		contributes: { metrics: [{ id: "tokens.output", label: { key: "output" }, mode: "delta", unit: "token", aggregation: "sum" }] },
		source: {
			async *discover() { yield { id: "scale", label: { raw: "混合记录" }, entries: [{ id: "mixed" }] }; },
			async *open(ctx) {
				await ctx.json("package.json");
				const ref = ctx.evidence("package.json");
				const dispatch = (id, start, end) => ({ evidence: [ref], facts: [{
					id: "dispatch-" + id, role: "execution", unit: "task", lifecycle: "ended", evidence: [0],
					action: { kind: "agent.delegate" }, start: { clock: "unix", ms: start }, end: { clock: "unix", ms: end }
				}] });
				const scope = { stream: "batch", segment: "current", history: "current" };
				yield { actors: [{ id: "main", name: "助手" }, { id: "a", name: "搜索", role: "subagent" },
					{ id: "b", name: "复核", role: "subagent" }] };
				for (let batch = 0; batch < 100; batch++) {
					const entities = [], measurements = [], relations = [];
					for (let j = 0; j < 1000; j++) {
						const i = batch * 1000 + j, id = "e" + i;
						const slot = i < 10 ? -1 : i % 10;
						const child = slot >= 2 && slot <= 5;
						const actor = child ? slot % 2 ? "b" : "a" : "main";
						const output = slot === 2 || slot === 3 || slot === 6;
						const agent = slot === 0 || slot === 1;
						const compacted = i % 10000 === 5007;
						const kind = !i ? "message.user" : agent ? "agent" : output ? "message.assistant" : compacted ? "compaction" : "command";
						const duration = !i || output ? undefined : agent ? 64 : i < 10 ? 10000 : 8;
						const start = 1000000 + (i < 10 ? i * 20000 : 200000 + i * 8);
						entities.push({ id, actor, kind, sequence: i, label: { raw: "活动 " + i }, scope, type: duration ? "span" : "event",
							...(output && { attributes: { tokenTotal: 1 + i % 400 } }),
							...(compacted && { attributes: { compactionStage: "interval", contextBefore: 192000, contextAfter: 48000,
								contextBeforeQuality: "measured", contextAfterQuality: "measured" } }),
							start, ...(duration && { end: start + duration, duration }),
							status: j === 999 ? "failed" : "success", ...(agent ? dispatch(id, start, start + duration) : { evidence: [] }) });
						if (child) relations.push({ from: { type: "entity", id: "e" + (i - slot + slot % 2) },
							to: { type: "entity", id }, basis: "nativeReference", kind: "contains", confidence: "confirmed" });
						if (output) measurements.push({ id: "output-" + i, subject: id, metric: "tokens.output", scope: actor,
							mode: "delta", unit: "token", value: 1 + i % 400, at: { clock: "unix", ms: start } });
					}
					yield { entities, measurements, relations };
				}
			}
		}
	}`);

	const url = await startCliServer(t, ["plugin", "dev", root, "--root", root], root);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	// 导航前同步监听首屏的三个请求，等待上限包含十万项冷索引，不改变后续交互的时限
	const initial = { timeout: 65_000 };
	const [first, summary, timeline] = await Promise.all([
		page.waitForResponse(response => response.url().includes("/api/events?"), initial),
		page.waitForResponse(response => response.url().includes("/api/summary?"), initial),
		page.waitForResponse(response => response.url().includes("/api/timeline?"), initial),
		page.goto(url),
	]);

	// 首屏仅加载一页与有界的轨道坐标，单独核对完整索引，防止把采样量当作指标总数
	const batch: IPage = await first.json();
	const layer: ITimelinePage = await timeline.json();
	const bytes = await Promise.all([first, summary, timeline].map(async response => (await response.body()).byteLength));
	t.diagnostic("首屏活动、概览和时间轴响应合计 " + bytes.reduce((sum, n) => sum + n, 0) + " 字节");
	assert.ok(layer.items.length <= 1000 && layer.measurements.length > 0 && layer.measurements.length < 29_997);
	assert.equal((await summary.json()).measurements.length, 0);
	const full = new URL(summary.url());
	full.searchParams.delete("compact");
	const overview: IOverview = await (await page.request.get(full.href, { headers: { "x-agent-insights": "1" } })).json();
	assert.equal(batch.total, 100_000);
	assert.equal(batch.items.length, 200);
	assert.equal(overview.measurements.length, 29_997);
	assert.equal(overview.relations.length, 39_996);

	// 完整曲线和局部窗口共用同一累计起点，十个压缩标记不能随代表行抽样而消失
	const expected = overview.measurements.reduce((sum, reading) => sum + reading.value, 0);
	assert.equal(layer.tokens!.buckets.reduce((sum, bucket) => sum + bucket.total!, 0), expected);
	assert.equal(layer.tokens!.compactions.length, 10);
	const window = new URL(timeline.url());
	window.searchParams.set("start", "1960000");
	window.searchParams.set("end", String(layer.end));
	window.searchParams.set("tokensOnly", "1");
	const zoomed: ITimelinePage = await (await page.request.get(window.href, { headers: { "x-agent-insights": "1" } })).json();
	assert.equal(zoomed.tokens!.buckets.reduce((sum, bucket) => sum + bucket.total!, zoomed.tokens!.base.total!), expected);
	assert.equal(zoomed.tokens!.compactions.length, 1);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.locator(".exceptions").filter({ hasText: /^异常\s*100$/ }).waitFor();
	await page.locator("#detail h2").waitFor();
	const frame = page.frameLocator("iframe");
	const canvas = frame.locator("canvas").first();
	const row = frame.locator('aside [data-visual="command"]').first();
	await row.waitFor();
	await frame.locator('aside [data-visual="output"]').first().waitFor();
	await frame.locator('aside [data-visual="agent"]').first().waitFor();
	await canvas.evaluate(() => new Promise(requestAnimationFrame));
	assert.deepEqual(errors, []);
	const box = (await canvas.boundingBox())!;
	const line = (await row.boundingBox())!;

	// 连续点击六条不同命令的真实坐标，详情必须逐次切换到对应活动
	for (let index = 1; index <= 6; index++) {
		await page.mouse.click(box.x + box.width * (index * 20 + 5) / 1000, line.y + line.height / 2);
		await page.locator("#detail h2").filter({ hasText: new RegExp("^活动 " + index + "$") }).waitFor({ timeout: 5000 });
	}
	await checkViewport(canvas);
	assert.deepEqual(errors, []);
});
