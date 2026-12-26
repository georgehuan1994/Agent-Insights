import { strict as assert } from "node:assert";

/**
 * 从 TAA 演示的读取活动点击文件轨上的 Edit，核对详情切换到实际的修改请求
 * @param {import("playwright-core").Page} page 已打开演示工作台的浏览器页面
 */
export async function verifyTimeline(page) {
	const frame = page.frameLocator("iframe");
	const track = frame.locator('aside [data-visual="file"]').first();
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="100"]').waitFor();
	const row = await track.boundingBox();
	const canvas = await frame.locator("canvas").first().boundingBox();
	assert.ok(row && canvas);

	// 本机安装和静态演示共用文件轨道提示，按请求名称区分编辑请求和旁边的回执圆点
	const hint = frame.locator("#tooltip:visible").filter({ hasText: / · (编辑文件|Edit file) · / });
	const y = row.y + row.height / 2;
	for (let x = canvas.x + canvas.width - 1; x > canvas.x; x -= 6) {
		await page.mouse.move(x, y);
		if (await hint.isVisible()) break;
	}
	assert.ok(await hint.isVisible(), "TAA 片段中找不到 Edit 请求");
	await page.mouse.down();
	await page.mouse.up();
	await page.locator("#detail .identity").filter({ hasText: "Edit" }).waitFor();
	await page.locator("#detail .block").filter({ hasText: "return prevUV * PrevViewSize" }).first().waitFor();
}
