import { strict as assert } from "node:assert";
import { after, type TestContext } from "node:test";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from "playwright-core";
import { watchBrowserExit } from "./browser-exit.js";
import { executablePath } from "./chromium.js";
import { onCleanup } from "./cli-server.js";

// Node 为每个测试文件启动独立进程，先登记退出诊断，防止浏览器关闭失败时进程挂起
let shared: Promise<Browser> | undefined;
watchBrowserExit();
after(async () => {
	if (shared) await close(shared);
});

/** 使用本机或 CI 指定的 Chromium 创建无头浏览器进程 */
function launch() {
	assert.ok(executablePath, "请通过 CHROME_PATH 指定 Chromium 浏览器");
	return chromium.launch({ executablePath, headless: true, timeout: 10_000 });
}

/**
 * 限时释放浏览器或上下文，即使创建过程中测试超时也继续清理服务和临时目录
 * @param pending 已登记清理但可能尚未创建完成的资源
 */
async function close(pending: Promise<Browser | BrowserContext>) {
	// 创建失败由调用处报告，清理阶段只报告关闭失败
	const release = pending.then(resource => resource.close(), () => undefined);
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("Chromium 关闭超时")), 10_000);
	});
	try {
		await Promise.race([release, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 在本文件共享的 Chromium 中为当前用例打开独立页面，结束时关闭整个上下文
 * @param t 持有本次浏览器上下文和工作台服务的测试上下文
 * @param options 当前用例的语言、视窗、初始存储等隔离配置
 */
export async function openPage(t: TestContext, options: BrowserContextOptions) {
	t.signal.throwIfAborted();

	// 首个用例按需启动，进程异常退出或启动失败后允许下一例重新启动
	if (!shared) {
		shared = launch();

		/** 清除失效的浏览器引用 */
		const reset = () => { shared = undefined; };
		void shared.then(browser => browser.once("disconnected", reset), reset);
	}

	// 在等待创建前登记清理，确保页面、弹窗和网络连接先于各自的 CLI 服务关闭
	const pending = shared.then(browser => browser.newContext(options));
	onCleanup(t, () => close(pending));
	const context = await pending;
	t.signal.throwIfAborted();
	return context.newPage();
}

/**
 * 为冷启动压测和独立安装验收单独启动 Chromium，按用例关闭整个浏览器
 * @param t 持有当前工作台和浏览器的测试上下文
 */
export async function launchBrowser(t: TestContext) {
	t.signal.throwIfAborted();
	const pending = launch();
	onCleanup(t, () => close(pending));
	const browser = await pending;
	t.signal.throwIfAborted();
	return browser;
}
