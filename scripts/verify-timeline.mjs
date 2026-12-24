import { strict as assert } from "node:assert";

/**
 * 从 TAA 演示的读取活动点击文件轨上的 Edit，核对详情切换到实际的修改请求
 * @param {import("playwright-core").Page} page 已打开演示工作台的浏览器页面
 */
export async function verifyTimeline(page) {
	const frame = page.frameLocator("iframe");
	const track = frame.locator('aside [data-visual="file"] :is(span, button)').first();
	await track.waitFor();
	const row = await track.boundingBox();
	const canvas = await frame.locator("canvas").first().boundingBox();
	assert.ok(row && canvas);

	// 演示完整区间为 59.425 秒，43.4 秒落在第 33 条编辑区间内
	await page.mouse.click(canvas.x + canvas.width * 43.4 / 59.425, row.y + row.height / 2);
	await page.locator("#detail .identity .mono").filter({ hasText: /^#33$/ }).waitFor();
	await page.locator("#detail .block").filter({ hasText: "return prevUV * PrevViewSize" }).first().waitFor();
}
