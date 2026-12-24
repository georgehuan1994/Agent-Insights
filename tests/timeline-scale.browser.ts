import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromium } from "playwright-core";
import type { IOverview, IPage } from "../packages/engine/protocol.js";
import { executablePath } from "./chromium.js";

test("十万条混合活动的时间轴点击、连续缩放和平移", { timeout: 90_000 }, async t => {
	assert.ok(executablePath);
	const root = mkdtempSync(join(tmpdir(), "insights-timeline-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "mixed-trace", main: "index.ts" }));

	// 前 200 秒留给独立命令，便于按真实坐标点选，后 800 秒每十条含两个并行派发、各自的输出和调用以及主线活动
	writeFileSync(join(root, "index.ts"), `export default {
		id: "mixed-trace", name: "混合轨道样本", apiVersion: 1, version: "1.0.0",
		contributes: { metrics: [{ id: "tokens.output", title: "输出", mode: "delta", unit: "token", aggregation: "sum" }] },
		source: {
			async *discover() { yield { id: "scale", title: "混合记录", entries: [{ id: "mixed" }] }; },
			async *open() {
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
						const kind = !i ? "message.user" : agent ? "agent" : output ? "message.assistant" : "command";
						const duration = !i || output ? undefined : agent ? 64 : i < 10 ? 10000 : 8;
						entities.push({ id, actor, kind, sequence: i, title: "活动 " + i, type: duration ? "span" : "event",
							start: 1000000 + (i < 10 ? i * 20000 : 200000 + i * 8), duration,
							outcome: j === 999 ? "failed" : "success", evidence: [] });
						if (child) relations.push({ from: "e" + (i - slot + slot % 2), to: id, kind: "contains", confidence: "confirmed" });
						if (output) measurements.push({ subject: id, metric: "tokens.output", scope: actor,
							mode: "delta", unit: "token", value: 1 + i % 400 });
					}
					yield { entities, measurements, relations };
				}
			}
		}
	}`);

	const child = fork("dist/cli.mjs", ["plugin", "dev", root, "--root", root, "--port", "0", "--no-open"], { execArgv: [], silent: true });
	const output = createInterface({ input: child.stdout! });
	t.after(async () => {
		output.close();
		if (child.connected) {
			const stopped = once(child, "exit");
			child.disconnect();
			await stopped;
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});
	let url = "";
	for await (const line of output) {
		url = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)?.[0] ?? "";
		if (url) break;
	}
	assert.ok(url);
	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	// 通过插件入口加载全量分页和计量，确认异常、主线和子代理都已进入工作台
	const [first, summary] = await Promise.all([
		page.waitForResponse(response => response.url().includes("/api/events?")),
		page.waitForResponse(response => response.url().includes("/api/summary?")),
		page.goto(url),
	]);
	const batch: IPage = await first.json();
	const overview: IOverview = await summary.json();
	assert.equal(batch.total, 100_000);
	assert.equal(overview.measurements.length, 29_997);
	assert.equal(overview.relations.length, 39_996);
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
