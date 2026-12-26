import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IOverview, IPage, ITimelinePage } from "../packages/engine/protocol.js";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";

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
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	// 首屏仅加载一页与有界的轨道坐标，单独核对完整索引，防止把采样量当作指标总数
	const [first, summary, timeline] = await Promise.all([
		page.waitForResponse(response => response.url().includes("/api/events?")),
		page.waitForResponse(response => response.url().includes("/api/summary?")),
		page.waitForResponse(response => response.url().includes("/api/timeline?")),
		page.goto(url),
	]);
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

	// 用浏览器原生指针点击条带，起点取按下事件，到检查器真正加载目标活动的首帧为止
	const samples: number[] = [];
	for (let i = 0; i < 24; i++) {
		const index = 1 + i % 6;
		const pending = await canvas.evaluateHandle((el, title) => ({
			delay: new Promise<number>((resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("画布未命中 " + title + "，当前为 " +
					parent.document.querySelector("#detail h2")?.textContent)), 5000);
				el.addEventListener("pointerdown", async event => {
					if (!event.isTrusted) return;
					const start = event.timeStamp;
					while (performance.now() - start < 5000) {
						await new Promise(requestAnimationFrame);
						if (parent.document.querySelector("#detail h2")?.textContent === title) {
							clearTimeout(timeout);
							resolve(performance.now() - start);
							return;
						}
					}
				}, { capture: true, once: true });
			})
		}), "活动 " + index);
		await page.mouse.click(box.x + box.width * (index * 20 + 5) / 1000, line.y + line.height / 2);
		samples.push(await pending.evaluate(result => result.delay));
		await pending.dispose();
	}
	const p95 = samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;

	// 每帧送入一个手势，以滚动条确认视窗确实持续变化，排除空转得到的帧率
	const fps = await canvas.evaluate(async el => {
		const bar = document.querySelector<HTMLElement>("#scrollbar")!;
		const thumb = bar.querySelector("span")!;
		const bounds = el.getBoundingClientRect();
		const center = { clientX: bounds.x + bounds.width / 2, clientY: bounds.y + 40, bubbles: true, cancelable: true };
		const result = { zoom: 0, pan: 0 };
		for (const pan of [false, true]) {
			if (pan) el.dispatchEvent(new WheelEvent("wheel", { ...center, ctrlKey: true, deltaY: -240 }));
			const frames = 120;
			let changes = 0, previous = NaN;
			const start = await new Promise<number>(resolve => requestAnimationFrame(resolve));
			let end = start;
			for (let i = 0; i < frames; i++) {
				const sign = i % 10 < 5 ? -1 : 1;
				el.dispatchEvent(new WheelEvent("wheel", { ...center, ctrlKey: !pan,
					deltaX: pan ? -sign * 20 : 0, deltaY: pan ? 0 : sign * 80 }));
				end = await new Promise<number>(resolve => requestAnimationFrame(resolve));
				const value = pan ? Number(bar.getAttribute("aria-valuenow")) : parseFloat(thumb.style.width);
				if (Number.isFinite(previous) && value !== previous) changes++;
				previous = value;
			}
			if (changes < frames / 2) throw new Error((pan ? "平移" : "缩放") + "仅变化 " + changes + " 帧");
			result[pan ? "pan" : "zoom"] = frames * 1000 / (end - start);
		}
		return result;
	});
	t.diagnostic("混合轨道点击至详情 P95 " + p95.toFixed(1) + " ms，缩放 " + fps.zoom.toFixed(1) + " FPS，平移 " + fps.pan.toFixed(1) + " FPS");
	assert.deepEqual(errors, []);
});
