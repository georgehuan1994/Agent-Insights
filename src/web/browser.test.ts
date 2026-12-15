import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Page, type Route } from "playwright-core";
import { sampleClaude } from "../claude/fixture.js";
import { sampleHost } from "../ued/fixture.js";
import { createApp } from "./server.js";

const alpha = "11111111-1111-4111-8111-111111111111";
const beta = "22222222-2222-4222-8222-222222222222";

/** 优先使用显式设置的 Chromium 或本机 Chrome、Edge，不下载浏览器 */
function executable(): string {
	const candidates = [
		process.env.CHROME_PATH,
		"C:/Program Files/Google/Chrome/Application/chrome.exe",
		"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome",
	];
	for (const file of candidates) if (file && existsSync(file)) return file;
	throw new Error("请将 CHROME_PATH 指向本机 Chrome 或 Edge");
}

/**
 * 生成能同时验证工具调用、返回页签与滚动位置的本地测试会话
 * @param home 临时数据根目录
 * @param id 合成线程标识
 */
function fixture(home: string, id: string): string {
	const file = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
	const data = [
		JSON.stringify({ type: "session_meta", payload: { id } }),
		JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "r" } }),
	];
	for (let n = 0; n < 40; n++) {
		const call_id = "pair-" + n;
		data.push(JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id, name: "read", arguments: "{}" } }));
		data.push(JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id,
			output: "模拟返回 " + id + " " + "中文".repeat(900) } }));
	}
	writeFileSync(file, data.join("\n") + "\n");
	return file;
}

/** 在浏览器端读取时间线和代码区各自的实际滚动位置 */
function positions(): number[] {
	return [document.getElementById("stream")!.scrollTop, document.getElementById("code")!.scrollTop];
}

/** 在浏览器端主动滚动两个独立的面板 */
function scrollPanels(): void {
	document.getElementById("stream")!.scrollTop = 720;
	document.getElementById("code")!.scrollTop = 120;
}

/**
 * 只使用本机合成样本，模拟用户正在阅读时追加事件
 * @param page 实际浏览器页面
 * @param file 正在写入的临时 JSONL
 */
async function updates(page: Page, file: string): Promise<void> {
	await page.locator('#filters [data-tab="2"]').click();
	await page.locator("#query").fill("模拟返回");
	await page.locator("#code").getByText(/模拟返回/).first().waitFor();
	await page.locator('[data-key="A-25"]').click();
	await page.locator("#records button").last().click();
	await page.locator("#code").getByText(/pair-11/).first().waitFor();
	await page.evaluate(scrollPanels);
	const before = await page.evaluate(positions);
	assert.ok(before[0]! > 0 && before[1]! > 0);
	const count = await page.locator(".entry").count();
	appendFileSync(file, JSON.stringify({ type: "response_item", payload: {
		type: "function_call", name: "模拟返回", call_id: "added", arguments: "{}",
	} }) + "\n");
	const pending = page.locator("#pending");
	await pending.waitFor({ timeout: 8500 });
	assert.equal(await page.locator(".entry").count(), count);
	assert.deepEqual(await page.evaluate(positions), before);
	await pending.click();
	await page.locator('[data-key="A-83"]').waitFor();
	await page.locator("#code").getByText(/pair-11/).first().waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L26");
	assert.equal(await page.locator("#query").inputValue(), "模拟返回");
	assert.equal(await page.locator('#filters [data-tab="2"]').getAttribute("aria-pressed"), "true");
	assert.deepEqual(await page.evaluate(positions), before);
}

/**
 * 测试时故意延迟 B 请求，确保快速返回 A 后旧响应不覆盖当前视图
 * @param route 匹配 B 线程的详情请求
 */
async function delayed(route: Route): Promise<void> {
	const response = await route.fetch();
	/**
	 * 为后续导航预留延迟
	 * @param done Promise 完成函数
	 */
	function wait(done: () => void): void { setTimeout(done, 350); }
	await new Promise<void>(wait);
	await route.fulfill({ response });
}

/**
 * 模拟快速切换、刷新浏览器和导航历史
 * @param page 已载入 A 的页面
 */
async function navigation(page: Page): Promise<void> {
	const detail = "**/api/sessions/" + beta + "?branch=*";
	await page.route(detail, delayed);
	const requested = page.waitForRequest(detail);
	await page.locator('[data-id="' + beta + '"]').click();
	await requested;
	await page.locator('[data-id="' + alpha + '"]').click();
	await page.locator(".json-value").first().waitFor();
	await page.waitForTimeout(950);
	assert.ok((await page.locator("#filename").textContent())?.includes(alpha));
	assert.equal(await page.locator("#query").inputValue(), "");
	await page.unroute(detail, delayed);
	await page.goBack();
	await page.locator("#filename").filter({ hasText: beta }).waitFor();
	await page.reload();
	await page.locator("#filename").filter({ hasText: beta }).waitFor();
	await page.goForward();
	await page.locator("#filename").filter({ hasText: alpha }).waitFor();
}

/**
 * 两个产品使用同一个合成线程 ID，切换时验证会话状态、块定位和历史恢复
 * @param page 当前已打开 Codex 会话的页面
 */
async function products(page: Page): Promise<void> {
	const claude = page.locator('[data-provider="claude"]');
	const codex = page.locator('[data-provider="codex"]');
	const row = page.locator('[data-key="A-2-2"]');
	const archive = page.locator('[data-mode="archive"]');
	await claude.click();
	await row.waitFor();
	assert.equal(await archive.isVisible(), false);
	assert.equal(await page.locator(".claude-round").count(), 1);
	assert.ok(page.url().endsWith("#/claude/sessions/" + alpha));
	await row.click();
	await page.locator(".focus-block").filter({ hasText: "read-right" }).waitFor();
	assert.equal(await page.locator(".focus-block").filter({ hasText: "read-left" }).count(), 0);
	assert.match(await page.locator("#meta").innerText(), /content\[2\]/);
	assert.doesNotMatch(await page.locator("#code").innerText(), /HIDDEN_/);
	await page.locator("#records button").last().click();
	await page.locator("#code").getByText(/right output/).waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L3");
	await page.locator("#query").fill("A:2[1]");
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	assert.equal(await page.locator(".entry").count(), 1);
	await page.reload();
	await row.waitFor();
	await page.goBack();
	await page.locator("#filename").filter({ hasText: "rollout-" }).waitFor();
	assert.equal(await archive.isVisible(), true);
	assert.equal(await page.locator("#query").inputValue(), "");
	// 上次的目录即使晚到也不能覆盖当前产品
	const list = "**/api/claude/sessions";
	await page.route(list, delayed);
	const requested = page.waitForRequest(list);
	await claude.click();
	await requested;
	await codex.click();
	await page.locator("#filename").filter({ hasText: "rollout-" }).waitFor();
	await page.waitForTimeout(550);
	assert.equal(await page.locator(".session").count(), 2);
	assert.equal(await codex.getAttribute("aria-current"), "page");
	await page.unroute(list, delayed);
	await page.goto(page.url().split("#")[0] + "#/claude/sessions/" + alpha + "?at=A:2[2]");
	await page.locator(".focus-block").filter({ hasText: "read-right" }).waitFor();
	assert.equal(await page.locator(".entry").count(), 1);
	assert.equal(await page.locator("#query").inputValue(), "A:2[2]");
}

/**
 * 从原生回到宿主协议，再进入同一工具的原生块与文件批次
 * @param page 使用临时合成目录的浏览器页面
 */
async function hostEvidence(page: Page): Promise<void> {
	await page.locator("#query").fill("A:2[1]");
	const link = page.locator('#relation a[href*="/ued/sessions/"]').filter({ hasText: "W1" }).first();
	await link.click();
	await page.locator('#context').filter({ hasText: "宿主观察" }).waitFor();
	const call = page.locator('[data-key="W1-3"]');
	await call.click();
	await page.locator("#filename").filter({ hasText: "acpProtocol.log" }).waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L3");
	assert.match(await page.locator("#relation").innerText(), /SDK/);
	await page.locator("#records button").filter({ hasText: "变更批次" }).first().click();
	await page.locator("#sourceLine").filter({ hasText: "batches[0]" }).waitFor();
	await page.locator("#code").getByText(/read-left/).first().waitFor();
	assert.doesNotMatch(await page.locator("#code").innerText(), /HIDDEN_/);
	await page.locator('#relation a[href*="/claude/sessions/"]').first().click();
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	assert.equal(await page.locator("#query").inputValue(), "A:2[1]");
	await page.goBack();
	await call.waitFor();
	await page.locator("#query").fill("");
	await page.locator('#filters [data-tab="2"]').click();
	await page.locator('[data-key="W1-11"]').waitFor();
	assert.equal(await call.count(), 0);
	await page.locator('[data-mode="agents"]').click();
	await page.locator('[data-id^="window~"]').first().click();
	await page.locator("#relation a").filter({ hasText: "查看宿主会话" }).first().waitFor();
}

/**
 * 启动独立服务和无头浏览器，不接触真实 CODEX_HOME
 * @param t 测试生命周期
 */
async function browserTest(t: TestContext): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "insights-web-"));
	mkdirSync(join(home, "sessions"));
	const file = fixture(home, alpha);
	fixture(home, beta);
	sampleClaude(home, alpha);
	sampleHost(home, beta, alpha);
	const server = createApp(home, home, home);
	/** 清理用例专属的服务与临时文件 */
	async function cleanup(): Promise<void> {
		if (server.listening) {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		}
		rmSync(home, { recursive: true, force: true });
	}
	t.after(cleanup);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const browser = await chromium.launch({ executablePath: executable() });
	try {
		const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
		const errors: Error[] = [];
		/**
		 * 捕获页面未处理的异常
		 * @param error 浏览器端错误
		 */
		function report(error: Error): void { errors.push(error); }
		page.on("pageerror", report);
		page.setDefaultTimeout(6500);
		await page.goto("http://127.0.0.1:" + address.port + "/#/sessions/" + alpha);
		await updates(page, file);
		await navigation(page);
		await products(page);
		await hostEvidence(page);
		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
}

void test("本地 Web 追加记录保留视图，快速切换和前进后退不会串会话", browserTest);
