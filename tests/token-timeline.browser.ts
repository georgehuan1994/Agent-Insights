import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COMPACTION_STYLE } from "../apps/workbench/compaction-geometry.ts";
import { openPage } from "./browser.js";
import { startCliServer } from "./cli-server.js";
import { compactionLog, compactionSession } from "./fixtures/compaction.js";

test("时间轴区分累计与上下文，定位子代理压缩可分行对照并返回主助手", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ai-token-web-"));
	const project = join(root, "claude", "projects", "D--demo");
	const children = join(project, compactionSession, "subagents");
	mkdirSync(children, { recursive: true });

	// 让首笔输入含齐缓存分项，以便同时核实估算依据和累计不重加缓存
	writeFileSync(join(project, compactionSession + ".jsonl"), compactionLog());
	const agentId = "a1111111111111111";
	const child = [
		{ type: "assistant", uuid: "a3", message: { id: "m3", stop_reason: "end_turn",
			usage: { input_tokens: 300, output_tokens: 20 }, content: [{ type: "text", text: "检查触控操作" }] } },
		{ type: "system", uuid: "sub", subtype: "compact_boundary", compactMetadata: {
			preTokens: 88_000, postTokens: 22_000, contextWindow: 128_000, preservedSegment: { anchorUuid: "sub-summary" }
		} },
		{ type: "user", uuid: "sub-summary", isCompactSummary: true, message: { content: "子代理保留的触控测试" } }
	].map((row, i) => JSON.stringify({ sessionId: compactionSession, agentId, isSidechain: true,
		timestamp: "2026-01-02T03:04:0" + (i + 4) + "Z", ...row }));
	writeFileSync(join(children, "agent-" + agentId + ".jsonl"), child.join("\n") + "\n");
	const url = await startCliServer(t, [], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "insights"), VSCODE_USER_HOME: join(root, "Code", "User"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
		COPILOT_HOME: join(root, "copilot"), UED_HOME: join(root, "ued")
	});
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6500);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.goto(url);
	const frame = page.frameLocator("iframe");
	const contexts = frame.locator('[data-track-part="context"]');
	const tooltip = frame.locator("#tooltip");
	const total = frame.getByRole("button", { name: "查看累计消耗明细" });
	const picker = frame.getByRole("combobox", { name: "切换上下文" });

	// 等待父子会话都完成索引后再操作轨道，使用与演示会话相同的首屏时限
	await picker.waitFor({ timeout: 20_000 });

	/**
	 * 按真实时点从可访问行标题投影回画布，避免写死工具栏和图表像素
	 * @param part 读数或压缩子行
	 * @param second 以此合成回放起点为零的秒数
	 */
	async function point(part: string, second: number) {
		const row = (await frame.locator('[data-track-part="' + part + '"]').first().boundingBox())!;
		const canvas = (await frame.locator("canvas").boundingBox())!;
		return [canvas.x + canvas.width * second / 6, row.y + row.height / 2] as const;
	}

	// 首次进入时只隐藏累计线，手动勾选后仍能独立切换柱图指标
	const tracks = page.getByRole("button", { name: "管理轨道" });
	const cumulative = page.getByRole("checkbox", { name: "累计消耗", exact: true });
	assert.equal(await total.count(), 0);
	await tracks.click();
	assert.equal(await cumulative.isChecked(), false);
	await cumulative.click();
	await page.keyboard.press("Escape");
	await total.waitFor();

	// 重新打开会话后沿用用户主动开启的显示偏好
	await page.reload();
	await total.waitFor();

	// 柱的输入输出选择不改变总消耗，精确读数能沿键盘退到上一笔子代理请求
	await frame.getByRole("combobox", { name: "切换 Token 指标" }).selectOption("output");
	await frame.locator('[data-visual="output"]').waitFor();
	await total.scrollIntoViewIfNeeded();
	await page.mouse.move(...await point("cumulative", 2));
	await tooltip.filter({ hasText: "14,120" }).waitFor();
	assert.match(await tooltip.innerText(), /缓存读取 Token\s+900/);
	await total.focus();
	for (let i = 0; i < 3; i++) await total.press("ArrowRight");
	await tooltip.filter({ hasText: "62,460" }).waitFor();
	assert.match(await tooltip.innerText(), /主助手\s+62,140[\s\S]*子代理\s+320/);
	await total.press("ArrowLeft");
	await tooltip.filter({ hasText: "14,440" }).waitFor();
	await total.press("Escape");
	await tooltip.waitFor({ state: "hidden" });

	// 上下文悬停显示真实口径，点击子代理压缩只切换局部窗口，主助手仍可单独查看
	await page.mouse.move(...await point("context", 1));
	await tooltip.filter({ hasText: "按本次请求输入估算" }).waitFor();
	assert.match(await tooltip.innerText(), /约 14,000/);
	await page.mouse.move(...await point("context", 3));
	await tooltip.filter({ hasText: "来源实测" }).waitFor();
	assert.match(await tooltip.innerText(), /48,000 \/ 200,000/);

	// 悬停线继续让出橙色端点，选中压缩后则必须保留贯穿整个轨道区的实线
	assert.match(await frame.locator(".usage-cursor").evaluate(node => getComputedStyle(node).maskImage), /linear-gradient/);
	await page.mouse.click(...await point("compactions", 5));
	await page.locator("#detail .compaction-summary pre").filter({ hasText: "子代理保留的触控测试" }).waitFor();
	await contexts.locator("small").filter({ hasText: "22k / 128k" }).waitFor();
	assert.ok(await frame.locator("#overlays .current").evaluate(node => {
		const style = getComputedStyle(node);
		const line = node.getBoundingClientRect(), chart = node.parentElement!.getBoundingClientRect();
		return style.maskImage === "none" && style.borderLeftStyle === "solid" && parseFloat(style.borderLeftWidth) > 0 &&
			line.top <= chart.top && line.bottom >= chart.bottom;
	}));
	await page.getByRole("button", { name: "分行对照" }).click();
	await contexts.nth(1).waitFor();
	assert.deepEqual(await contexts.locator("small").allTextContents(), ["48k / 200k", "22k / 128k"]);
	if (process.env.INSIGHTS_TOKEN_SCREENSHOT) await page.screenshot({ path: process.env.INSIGHTS_TOKEN_SCREENSHOT });
	await page.getByRole("button", { name: "收起对照" }).click();
	await picker.selectOption({ index: 1 });
	await page.getByRole("button", { name: "返回主助手" }).click();
	await contexts.locator("small").filter({ hasText: "48k / 200k" }).waitFor();
	assert.equal(await contexts.count(), 1);

	// 全局参与者切换与局部对照互相独立，只看子代理时改用其独立累计和可见范围
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "分析范围与归组" }).click();
	const actor = page.getByRole("combobox", { name: "参与者范围" });
	const option = actor.locator("option").filter({ hasText: agentId });
	await actor.selectOption((await option.getAttribute("value"))!);
	await page.keyboard.press("Escape");
	await contexts.locator("small").filter({ hasText: "22k / 128k" }).waitFor();
	await total.focus();
	await tooltip.filter({ hasText: /累计消耗\s+320 Token/ }).waitFor();
	assert.doesNotMatch(await tooltip.innerText(), /主助手|62,140/);
	assert.equal(await picker.count(), 0);

	// 再次关闭累计后，已选子代理的窗口、压缩标记和输出柱都应保留
	await total.press("Escape");
	await tracks.click();
	assert.equal(await cumulative.isChecked(), true);
	await cumulative.click();
	await page.keyboard.press("Escape");
	await total.waitFor({ state: "detached" });
	await contexts.locator("small").filter({ hasText: "22k / 128k" }).waitFor();
	await frame.getByRole("button", { name: "定位下一次压缩" }).waitFor();
	await frame.locator('[data-visual="output"]').waitFor();
	assert.deepEqual(errors, []);
});

test("TAA 已选压缩切换到顺序轴后可见，斜线以真实序号为落点", { timeout: 30_000 }, async t => {
	const url = await startCliServer(t, ["--demo"]);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 940 }, deviceScaleFactor: 1 });
	page.setDefaultTimeout(6500);
	await page.goto(url);
	const frame = page.frameLocator('iframe[title="执行轨道"]');

	// 演示入口需要先发现会话并生成首屏轨道，待上下文行就绪后再按普通交互时限定位压缩
	await frame.locator('[data-track-part="context"]').waitFor({ timeout: 20_000 });
	const next = frame.getByRole("button", { name: "定位下一次压缩" });
	await next.click();
	await page.locator("#detail .compaction-summary pre").waitFor();

	/** 只取上下文轨的实色橙色笔画，排除低透明度的时段背景和画布外的 DOM 选中线 */
	async function measure() {
		// 顺序轴中的用量区位于多条活动轨之后，选中时也应能操作压缩行
		await next.click({ trial: true });
		return frame.locator("canvas").evaluate(canvas => {
			if (!(canvas instanceof HTMLCanvasElement)) throw new Error("时间轴缺少绘图画布");
			const bounds = canvas.getBoundingClientRect();
			const lane = document.querySelector('[data-track-part="context"]')!.getBoundingClientRect();
			const line = document.querySelector("#overlays .current")!;
			const cursor = line.getBoundingClientRect().left - bounds.left;
			const { width, data } = canvas.getContext("2d")!.getImageData(0, Math.round(lane.top - bounds.top), canvas.width, lane.height);
			const xs: number[] = [];
			for (let i = 0; i < data.length; i += 4) {
				const red = data[i]!, green = data[i + 1]!, blue = data[i + 2]!, alpha = data[i + 3]!;
				if (red > green + 20 && green > blue + 15 && alpha > 90) xs.push((i / 4) % width);
			}
			return { start: Math.min(...xs), end: Math.max(...xs), cursor, mask: getComputedStyle(line).maskImage };
		});
	}

	// 两种轴的游标分别在完成时间和事件序号上，左右短刻度各占约两个像素
	const timed = await measure();
	assert.equal(timed.mask, "none");
	assert.ok(Math.abs(timed.end - timed.cursor) <= 3);
	await page.getByRole("tab", { name: "顺序轴", exact: true }).click();
	await frame.locator("aside header").filter({ hasText: "顺序轴" }).waitFor();
	const ordered = await measure();
	assert.equal(ordered.mask, "none");
	assert.ok(Math.abs(ordered.end - ordered.cursor) <= 3);
	assert.ok(Math.abs(ordered.cursor - ordered.start - COMPACTION_STYLE.pointWidth) <= 3);
});
