import { strict as assert } from "node:assert";
import type { TestContext } from "node:test";
import { chromium } from "playwright-core";
import { watchBrowserExit } from "./browser-exit.js";
import { executablePath } from "./chromium.js";
import { onCleanup } from "./cli-server.js";

watchBrowserExit();

/**
 * 启动无头 Chromium，测试结束时先关闭浏览器再停止其访问的服务
 * @param t 持有当前工作台和浏览器的测试上下文
 */
export async function launchBrowser(t: TestContext) {
	assert.ok(executablePath, "请通过 CHROME_PATH 指定 Chromium 浏览器");
	t.signal.throwIfAborted();

	// 启动前后都可能触发用例超时，先登记清理再等待浏览器就绪
	const pending = chromium.launch({ executablePath, headless: true, timeout: 10_000 });
	onCleanup(t, async () => {
		// 启动失败由调用处报告，清理阶段只处理已创建的实例
		const browser = await pending.catch(() => undefined);
		if (!browser) return;

		// 浏览器失去响应时仍需执行后续的服务和目录清理
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("Chromium 关闭超时")), 10_000);
		});
		try {
			await Promise.race([browser.close(), timeout]);
		} finally {
			clearTimeout(timer);
		}
	});

	const browser = await pending;
	t.signal.throwIfAborted();
	return browser;
}
