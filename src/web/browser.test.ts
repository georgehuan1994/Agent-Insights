import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
 * @param originator Codex 记录的发起方，缺失时只保留多个客户端共用的来源类别
 * @returns 可继续追加事件的 JSONL 文件路径
 */
function fixture(home: string, id: string, originator?: string): string {
	const file = join(home, "sessions", "rollout-2026-01-01T00-00-00-" + id + ".jsonl");
	const data = [
		JSON.stringify({ type: "session_meta", payload: { id, source: "vscode", originator } }),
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
	// 两个线程的来源类别相同，只有发起方明确的线程可按桌面端名称检索
	const search = page.locator("#findSession");
	assert.equal(await page.locator('[data-id="' + beta + '"] .session-client').innerText(), "来源未知");
	await search.fill("desktop");
	assert.equal(await page.locator(".session-client").innerText(), "Codex Desktop");
	assert.equal(await page.locator(".session").getAttribute("data-id"), alpha);
	await search.clear();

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
	// 即使存在 UED 数据，顶栏也只列出两个原生智能体，没有关联记录的线程不显示额外筛选项
	assert.deepEqual(await page.locator("#providers a").allTextContents(), ["Codex", "Claude Code"]);
	assert.equal(await page.locator("#filters button").filter({ hasText: "UED 关联" }).count(), 0);
	const claude = page.locator('[data-provider="claude"]');
	const codex = page.locator('[data-provider="codex"]');
	const row = page.locator('[data-key="A-2-2"]');
	const archive = page.locator('[data-mode="archive"]');

	// 切到使用相同线程 ID 的 Claude 会话，检查产品专属分类和轮次
	await claude.click();
	await row.waitFor();
	assert.equal(await page.locator(".session-client").innerText(), "UED");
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
	// 在 Claude 的原生工具条目上直接查阅权限应答和变更批次，历史重放不能增加执行次数
	const native = page.url();
	await page.locator("#query").fill("A:2[1]");
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	await page.locator("#filters button").filter({ hasText: "UED 关联" }).click();
	await page.locator("#filters [aria-pressed=true]").filter({ hasText: "UED 关联" }).waitFor();
	assert.equal(await page.locator(".entry").count(), 1);
	await page.locator("#records button").filter({ hasText: "权限应答" }).first().click();
	await page.locator("#code").getByText(/cancelled/).first().waitFor();
	assert.equal(await page.locator("#sourceLine").textContent(), "L5");
	await page.locator("#records button").filter({ hasText: "变更批次" }).first().click();
	await page.locator("#sourceLine").filter({ hasText: "batches[0]" }).waitFor();
	assert.equal(page.url(), native);

	// 从关联链接进入外层宿主会话，核对高亮、协议文件和行号
	await page.locator('#relation a[href*="/ued/sessions/"]').filter({ hasText: /查看 UED 诊断.*W1/ }).first().click();
	await page.locator("#context").filter({ hasText: "UED 诊断" }).waitFor();
	assert.equal(await page.locator("#uedDiagnostics").getAttribute("aria-current"), "page");
	assert.equal(await page.locator("#providers [aria-current=page]").count(), 0);
	assert.equal(await page.locator('[data-mode="normal"]').getAttribute("aria-pressed"), "true");
	assert.equal(await page.locator(".session-client").count(), 0);
	const call = page.locator('[data-key="W1-3"]');
	await call.waitFor();
	await page.locator("#filename").filter({ hasText: "acpProtocol.log" }).waitFor();
	assert.equal(await page.locator("#query").inputValue(), "W1:3");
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
	const target = page.url();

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

	// 诊断页的会话和窗口地址都不能覆盖顶栏记录的原生会话位置
	await page.locator('[data-provider="claude"]').click();
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
	assert.equal(page.url(), target);

	// 从同一工具进入诊断时直接选中变更批次，避免只定位到文件索引
	await page.locator("#relation a").filter({ hasText: "文件批次" }).click();
	await page.locator("#sourceLine").filter({ hasText: "batches[0]" }).waitFor();
	await page.locator("#code").getByText(/read-left/).first().waitFor();
	assert.equal(await page.locator("#query").inputValue(), "F1:2");
	await page.goBack();
	await page.locator(".focus-block").filter({ hasText: "read-left" }).waitFor();
}

/**
 * 验证窄屏下独立打开诊断目录时默认选中窗口日志
 * @param page 已经沿关联链接看过宿主会话的原生页面
 */
async function diagnostics(page: Page): Promise<void> {
	// 缩窄视口并从抽屉进入诊断，入口地址不受上一次宿主会话定位影响
	await page.setViewportSize({ width: 390, height: 844 });
	const entry = page.locator("#uedDiagnostics");
	await entry.waitFor({ state: "hidden" });
	await page.locator("#toggleNav").click();
	assert.equal(await entry.getAttribute("href"), "#/ued/sessions");
	await entry.click();
	await page.locator("#context").filter({ hasText: "UED 诊断" }).waitFor();
	assert.ok(page.url().endsWith("#/ued/sessions/window~20261215T101500~window-1"));
	await entry.waitFor({ state: "hidden" });

	// 恢复宽屏后确认目录标题、窗口选中状态和宿主会话入口
	await page.setViewportSize({ width: 1440, height: 850 });
	await entry.waitFor();
	assert.equal(await page.locator("#libraryTitle").innerText(), "UED 诊断");
	assert.equal(await page.locator('[data-mode="agents"]').getAttribute("aria-pressed"), "true");
	assert.equal(await page.locator('[data-mode="normal"]').innerText(), "宿主会话");
}

/**
 * 验证尚未建立会话的窗口仍可通过独立诊断入口查看
 * @param page 已打开宿主会话详情的浏览器页面
 * @param home 存放合成窗口日志的临时目录
 */
async function failedWindow(page: Page, home: string): Promise<void> {
	// 新启动的窗口只有初始化错误，特意将文件修改时间设早，避免误按修改时间选择旧窗口
	const folder = join(home, "logs", "20261216T083000", "window-2");
	mkdirSync(folder, { recursive: true });
	const log = join(folder, "acpProtocol.log");
	const channel = "[08:30:01] [info] [renderer:2] [codex#start] ";
	writeFileSync(log, channel + "→ Request 'initialize' (1) params={}\n"
		+ channel + "← Response 'initialize' (1) ERROR error={}\n");
	utimesSync(log, 1, 1);

	// 重新进入诊断首页，确认失败窗口无需原生会话或可用的会话 ID
	await page.locator('[data-provider="claude"]').click();
	await page.locator("#context").filter({ hasText: "会话回放" }).waitFor();
	await page.locator("#uedDiagnostics").click();
	await page.locator(".entry").filter({ hasText: "请求失败" }).waitFor();
	assert.ok(page.url().endsWith("#/ued/sessions/window~20261216T083000~window-2"));
	assert.equal(await page.locator("#list .folder-name").first().innerText(), "2026-12-16 08:30:00");
	assert.equal(await page.locator("#relation a").count(), 0);
}

/**
 * 在独立的本地服务和无头浏览器中运行回放交互测试
 * @param t 测试生命周期
 */
async function browserTest(t: TestContext): Promise<void> {
	// 两个智能体和 UED 诊断共用临时样本根目录，避免读取真实用户会话
	const home = mkdtempSync(join(tmpdir(), "insights-web-"));
	mkdirSync(join(home, "sessions"));
	const file = fixture(home, alpha, "Codex Desktop");
	fixture(home, beta);
	sampleClaude(home, alpha);
	const log = sampleHost(home, beta, alpha);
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
		await diagnostics(page);

		// 更新窗口日志触发重新索引，原生目录先返回适配器名称，再按新建请求确认宿主
		fixture(home, beta, "@agentclientprotocol/codex-acp");
		const channel = "[10:16:00] [info] [renderer:1] [codex#demo] ";
		appendFileSync(log, channel + "→ Request 'session/new' (1) params={}\n"
			+ channel + `← Response 'session/new' (1) result={"sessionId":"${beta}"}\n`);
		await page.route("**/api/sessions", delayed);
		await page.locator('[data-provider="codex"]').click();
		const label = page.locator('[data-id="' + beta + '"] .session-client');
		await label.filter({ hasText: "Codex ACP" }).waitFor();

		// 核实来源后应重新应用当前搜索条件，不能重置搜索框或导航到另一条会话
		await page.locator("#findSession").fill("ued");
		await label.filter({ hasText: "UED" }).waitFor();
		assert.equal(await page.locator("#findSession").inputValue(), "ued");
		assert.equal(await page.locator(".session").count(), 1);
		assert.ok(page.url().includes("#/sessions/" + alpha));

		// 旧的宿主深链接刷新后仍能独立定位，不能回退到默认窗口或同名原生会话
		await page.goto(page.url().split("#")[0] + "#/ued/sessions/claude~" + beta + "?at=W1%3A3");
		await page.reload();
		await page.locator('[data-key="W1-3"]').waitFor();
		assert.equal(await page.locator("#query").inputValue(), "W1:3");
		assert.equal(await page.locator("#list [aria-current=page]").getAttribute("data-id"), "claude~" + beta);
		await failedWindow(page, home);
		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
}

void test("本地 Web 更新保留阅读位置，原生会话与 UED 诊断可独立打开和双向定位", browserTest);
