import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Page, type Route } from "playwright-core";
import { sampleClaude } from "../claude/fixture.js";
import { sampleHost } from "../ued/fixture.js";
import { createApp } from "./server/index.js";

const alpha = "11111111-1111-4111-8111-111111111111";
const beta = "22222222-2222-4222-8222-222222222222";

/** 查找浏览器测试使用的本机可执行文件路径 */
function executable(): string {
	// 优先使用显式配置的浏览器，再检查各平台的常用安装位置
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
 * 生成包含多组工具调用和返回记录的测试会话
 * @param home 临时数据根目录，需预先创建 `sessions` 子目录
 * @param id 同时写入文件名和首行元数据的合成线程 UUID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @returns 可继续追加事件的 JSONL 文件路径
 */
function fixture(home: string, id: string): string {
	const file = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
	const data = [
		JSON.stringify({ type: "session_meta", payload: { id } }),
		JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "r" } }),
	];

	// 生成足够多的条目和足够长的返回值，让时间线与原始记录区都可独立滚动
	for (let n = 0; n < 40; n++) {
		const call_id = "pair-" + n;
		data.push(JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id, name: "read", arguments: "{}" } }));
		data.push(JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id,
			output: "模拟返回 " + id + " " + "中文".repeat(900) } }));
	}
	writeFileSync(file, data.join("\n") + "\n");
	return file;
}

/** 依次读取浏览器中时间线和原始记录区的垂直滚动位置 */
function positions(): number[] {
	return [document.getElementById("stream")!.scrollTop, document.getElementById("code")!.scrollTop];
}

/** 将时间线和原始记录区滚动到不同的测试位置 */
function scrollPanels(): void {
	document.getElementById("stream")!.scrollTop = 720;
	document.getElementById("code")!.scrollTop = 120;
}

/**
 * 验证追加记录和手动更新后仍保留原有阅读状态
 * @param page 实际浏览器页面
 * @param file 正在写入的临时 JSONL
 */
async function updates(page: Page, file: string): Promise<void> {
	// 选中筛选结果中的工具返回页签，记录两个面板的滚动位置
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

	// 追加事件后应先提示更新，当前条目数和阅读位置保持不变
	appendFileSync(file, JSON.stringify({ type: "response_item", payload: {
		type: "function_call", name: "模拟返回", call_id: "added", arguments: "{}",
	} }) + "\n");
	const pending = page.locator("#pending");
	await pending.waitFor({ timeout: 8500 });
	assert.equal(await page.locator(".entry").count(), count);
	assert.deepEqual(await page.evaluate(positions), before);

	// 用户主动更新后应看到新条目，并保留原来的选中行、搜索词、分类和滚动位置
	await pending.click();
	await page.locator('[data-key="A-83"]').waitFor();
	await page.locator("#code").getByText(/pair-11/).first().waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L26");
	assert.equal(await page.locator("#query").inputValue(), "模拟返回");
	assert.equal(await page.locator('#filters [data-tab="2"]').getAttribute("aria-pressed"), "true");
	assert.deepEqual(await page.evaluate(positions), before);
}

/**
 * 延迟返回被拦截的会话详情或目录响应
 * @param route 测试拦截的请求
 */
async function delayed(route: Route): Promise<void> {
	const response = await route.fetch();

	/**
	 * 在指定延迟后结束等待
	 * @param done Promise 完成函数
	 */
	function wait(done: () => void): void { setTimeout(done, 350); }

	// 暂缓回送已有响应，为切换会话或产品留出时间
	await new Promise<void>(wait);
	await route.fulfill({ response });
}

/**
 * 验证快速切换、刷新、前进和后退时显示的会话与地址一致
 * @param page 已载入 A 的页面
 */
async function navigation(page: Page): Promise<void> {
	// 故意延迟 B 的详情响应，在请求发出后立刻返回 A
	const detail = "**/api/sessions/" + beta + "?branch=*";
	await page.route(detail, delayed);
	const requested = page.waitForRequest(detail);
	await page.locator('[data-id="' + beta + '"]').click();
	await requested;
	await page.locator('[data-id="' + alpha + '"]').click();
	await page.locator(".json-value").first().waitFor();

	// 等 B 的响应到达，确认它没有覆盖 A 的内容
	await page.waitForTimeout(950);
	assert.ok((await page.locator("#filename").textContent())?.includes(alpha));
	assert.equal(await page.locator("#query").inputValue(), "");
	await page.unroute(detail, delayed);

	// 后退和刷新都应显示 B，前进后再次显示 A
	await page.goBack();
	await page.locator("#filename").filter({ hasText: beta }).waitFor();
	await page.reload();
	await page.locator("#filename").filter({ hasText: beta }).waitFor();
	await page.goForward();
	await page.locator("#filename").filter({ hasText: alpha }).waitFor();
}

/**
 * 验证跨产品切换时的会话隔离、内容块定位和历史恢复
 * @param page 当前已打开 Codex 会话的页面
 */
async function products(page: Page): Promise<void> {
	const claude = page.locator('[data-provider="claude"]');
	const codex = page.locator('[data-provider="codex"]');
	const row = page.locator('[data-key="A-2-2"]');
	const archive = page.locator('[data-mode="archive"]');

	// 切到使用相同线程 ID 的 Claude 会话，检查产品专属分类和轮次
	await claude.click();
	await row.waitFor();
	assert.equal(await archive.isVisible(), false);
	assert.equal(await page.locator(".claude-round").count(), 1);
	assert.ok(page.url().endsWith("#/claude/sessions/" + alpha));

	// 同一行内的工具只高亮自己的内容块，切换页签应显示对应的返回记录
	await row.click();
	await page.locator(".focus-block").filter({ hasText: "read-right" }).waitFor();
	assert.equal(await page.locator(".focus-block").filter({ hasText: "read-left" }).count(), 0);
	assert.match(await page.locator("#meta").innerText(), /content\[2\]/);
	assert.doesNotMatch(await page.locator("#code").innerText(), /HIDDEN_/);
	await page.locator("#records button").last().click();
	await page.locator("#code").getByText(/right output/).waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L3");

	// 不存在的内容块不能退回整行，空结果应清除来源面板并停用导航
	await page.locator("#query").fill("A:2[9]");
	await page.locator("#noRecord").waitFor();
	assert.equal(await page.locator(".entry").count(), 0);
	assert.equal(await page.locator("#detail").isVisible(), false);
	assert.equal(await page.locator("#position").textContent(), "0 / 0");
	assert.ok(await page.locator("#prev").isDisabled());
	assert.ok(await page.locator("#next").isDisabled());

	// 全角冒号和可选的 L 前缀应在浏览器与解析线程中选中同一个块
	await page.locator("#query").fill("a ： L2[1]");
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	assert.equal(await page.locator(".entry").count(), 1);

	// 刷新再后退到 Codex 时恢复归档入口，清除 Claude 的查询条件
	await page.reload();
	await row.waitFor();
	await page.goBack();
	await page.locator("#filename").filter({ hasText: "rollout-" }).waitFor();
	assert.equal(await archive.isVisible(), true);
	assert.equal(await page.locator("#query").inputValue(), "");

	// 延迟返回的 Claude 目录不能覆盖当前的 Codex 列表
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

	// 带定位参数的链接应直接选中指定块并显示对应的检索表达式
	await page.goto(page.url().split("#")[0] + "#/claude/sessions/" + alpha + "?at=A:2[2]");
	await page.locator(".focus-block").filter({ hasText: "read-right" }).waitFor();
	assert.equal(await page.locator(".entry").count(), 1);
	assert.equal(await page.locator("#query").inputValue(), "A:2[2]");
}

/**
 * 验证原生工具调用、宿主协议和文件变更批次之间的关联导航
 * @param page 使用临时合成目录的浏览器页面
 */
async function hostEvidence(page: Page): Promise<void> {
	// 从 Claude 的指定内容块进入关联宿主窗口并检查协议文件和行号
	await page.locator("#query").fill("A:2[1]");
	const link = page.locator('#relation a[href*="/ued/sessions/"]').filter({ hasText: "W1" }).first();
	await link.click();
	await page.locator('#context').filter({ hasText: "宿主观察" }).waitFor();
	const call = page.locator('[data-key="W1-3"]');
	await call.click();
	await page.locator("#filename").filter({ hasText: "acpProtocol.log" }).waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L3");
	assert.match(await page.locator("#relation").innerText(), /SDK/);

	// 在同一工具调用下查看文件变更批次，确认敏感字段未显示
	await page.locator("#records button").filter({ hasText: "变更批次" }).first().click();
	await page.locator("#sourceLine").filter({ hasText: "batches[0]" }).waitFor();
	await page.locator("#code").getByText(/read-left/).first().waitFor();
	assert.doesNotMatch(await page.locator("#code").innerText(), /HIDDEN_/);

	// 沿反向链接返回原生会话时应定位到最初的工具块
	await page.locator('#relation a[href*="/claude/sessions/"]').first().click();
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	assert.equal(await page.locator("#query").inputValue(), "A:2[1]");

	// 回到宿主视角后验证分类筛选以及从窗口进入宿主会话的入口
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
 * 在独立的本地服务和无头浏览器中运行回放交互测试
 * @param t 测试生命周期
 */
async function browserTest(t: TestContext): Promise<void> {
	// 三个产品共用临时样本根目录，避免读取真实用户会话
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

	// 先注册清理逻辑，再让系统分配空闲的回环端口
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

		// 在同一页面连续执行导航和更新场景，检查是否出现未处理的页面异常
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
