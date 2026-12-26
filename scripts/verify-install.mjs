import { strict as assert } from "node:assert";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { verifyTimeline } from "./verify-timeline.mjs";

// 从仓库外 npm 安装目录定位入口，用户数据与演练产物单独隔离
const location = resolve(process.argv[2] ?? ".", "node_modules", "@agent-insights", "cli");
const manifest = readFileSync(join(location, "package.json"), "utf8");
assert.ok(!manifest.includes("workspace:"));
const product = JSON.parse(manifest);
assert.equal(product.name, "@agent-insights/cli");
assert.equal(product.bin.ainsights, "dist/launcher.mjs");
const launcher = join(location, product.bin.ainsights);
const { messages } = JSON.parse(readFileSync(join(location, "dist/language-catalog.json"), "utf8"));
const languages = { en: "English", ja: "日本語", ko: "한국어", "zh-CN": "简体中文" };
const root = mkdtempSync(join(tmpdir(), "ainsights-package-"));
const env = {
	...process.env, AGENT_INSIGHTS_HOME: join(root, "home"), CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
	COPILOT_HOME: join(root, "copilot"), VSCODE_USER_HOME: join(root, "vscode"), UED_HOME: join(root, "ued"),
	AGENT_INSIGHTS_RELEASES: join(root, "offline"), AGENT_INSIGHTS_MARKET: join(root, "offline.json"),
};
const executablePath = [
	process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome", chromium.executablePath(),
].find(path => path && existsSync(path));

/**
 * 用独立安装包执行一次性命令，不读取当前仓库的入口或示例
 * @param args 入口参数
 */
function command(...args) {
	return execFileSync(process.execPath, [launcher, ...args], { cwd: root, encoding: "utf8", env, timeout: 20000 });
}

/**
 * 从已安装的发行目录读取预期译文，避免运行时回退掩盖缺失资源
 * @param key 纯文本消息的完整键，如 `web.language`
 * @param locale 用户选择的显示语言，简体中文在目录中使用 `zh`
 */
function translation(key, locale) {
	const text = messages[key].translations[locale === "zh-CN" ? "zh" : locale];
	assert.ok(typeof text === "string" && text.trim(), "发行目录缺少译文 " + key + " " + locale);
	return text;
}

/**
 * 在没有外部语言包的配置中逐一切换内置语言，核对主界面与演示会话的时间轴
 * @param {import("playwright-core").Page} page 从安装目录启动的工作台
 * @param demo 是否已打开带时间轴的演示会话
 */
async function verifyLanguages(page, demo) {
	// 浏览器初始为简中，最后切回简中以保留原有安装测试的界面状态
	let current = "zh-CN";
	for (const [locale, name] of Object.entries(languages)) {
		await page.locator("#show-settings").click();
		await page.getByRole("menuitem", { name: translation("web.language", current), exact: true }).click();
		await page.getByRole("menuitemradio", { name, exact: true }).click();
		await page.getByRole("button", { name: translation("web.settings", locale), exact: true }).waitFor();
		assert.equal(await page.locator("html").getAttribute("lang"), locale);
		current = locale;

		// 时间轴使用独立构建的脚本，主窗口切换成功不能证明画布包含对应资源
		if (demo) {
			const canvas = page.frameLocator("iframe").locator('html[lang="' + locale + '"] canvas').first();
			await canvas.waitFor();
			assert.equal(await canvas.getAttribute("aria-label"), translation("web.executionTimeline", locale));
		}
	}
}

/**
 * 使用真实启动器和浏览器验证离线应用入口，禁止页面访问外部资源
 * @param browser 无头 Chromium 实例
 * @param demo 是否只加载演示数据
 */
async function verify(browser, demo) {
	const child = fork(launcher, [demo ? "--demo" : "serve", "--port", "0", "--no-open"], { cwd: root, env, silent: true, execArgv: [] });
	try {
		const [output] = await once(child.stdout, "data", { signal: AbortSignal.timeout(15000) });
		const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(output))?.[0];
		assert.ok(url);
		const page = await browser.newPage({ locale: "zh-CN" });
		page.setDefaultTimeout(10000);
		const errors = [];
		page.on("pageerror", error => errors.push(error.message));
		page.on("response", response => { if (response.status() >= 400) errors.push(response.url()); });
		await page.route("**/*", route => {
			if (route.request().url().startsWith(url)) return route.continue();
			errors.push(route.request().url());
			return route.abort();
		});
		await page.goto(url);
		if (demo) {
			await page.getByRole("list", { name: "对话内容" }).locator('.process-activity[aria-current="true"]').waitFor();
			await page.locator('#detail .inspector-code[data-kind="source"]').filter({ hasText: "HistoryUV" }).waitFor();
			await verifyTimeline(page);
			await verifyLanguages(page, demo);
			assert.equal((await fetch(url + "flame/manifest.json")).status, 404);

			// 每个来源都须独立打开，防止发布包只带目录或遗漏某个解析模块
			const headers = { "x-agent-insights": "1" };
			const catalog = await (await fetch(url + "api/catalog", { headers })).json();
			assert.deepEqual(catalog.plugins.map(p => p.id).sort(), ["claude", "codex", "copilot", "ued"]);
			assert.ok(catalog.plugins.every(p => p.status === "ready" && p.count > 0));
			assert.equal(catalog.sessions.filter(session => !session.diagnostic).length, 12);
			for (const session of catalog.sessions) {
				const entry = session.preferred ?? session.entries[0].id;
				const snap = await (await fetch(url + "api/open?entry=" + encodeURIComponent(entry), { headers })).json();
				assert.ok(snap.count > 0, session.title);
			}
		} else {
			await verifyLanguages(page, demo);
			await page.locator("#show-plugin").click();
			await page.locator(".manage-open").click();
			await page.locator(".manage article").nth(3).waitFor();
			const state = await (await fetch(url + "api/management", { headers: { "x-agent-insights": "1" } })).json();
			assert.equal(state.app.managed, true);
			assert.equal(state.app.current, product.version);
			assert.deepEqual(state.plugins.map(item => item.id).sort(), ["claude", "codex", "copilot", "ued"]);
			assert.ok(state.plugins.every(item => item.enabled && !item.broken));
		}
		assert.deepEqual(errors, []);
		await page.close();
	} finally {
		if (child.connected) {
			const exit = once(child, "exit");
			child.disconnect();
			await exit;
		}
	}
}

try {
	assert.ok(command("--version").includes(product.version));
	assert.match(command("--help"), /ainsights serve/);

	// 新配置只应列出内置语言，逐次比较帮助标题，防止多个语言入口都回退到英语
	const installed = command("language", "list").trim().split(/\r?\n/).sort();
	assert.deepEqual(installed, Object.entries(languages).map(([locale, name]) => locale + " " + name).sort());
	for (const locale of Object.keys(languages)) {
		const title = command("--lang", locale, "--help").split(/\r?\n/, 1)[0];
		assert.equal(title, "Agent Insights · " + translation("cli.help.title", locale));
	}

	command("settings", "check", "off");
	command("plugin", "create", "example");
	command("plugin", "check", "./example");
	command("plugin", "install", "./example");
	command("plugin", "remove", "example");
	const browser = await chromium.launch({ executablePath });
	try {
		await verify(browser, true);
		await verify(browser, false);
	} finally {
		await browser.close();
	}
	console.log(product.name, product.version, "· 安装包、四语帮助和工作台、示例插件、离线会话与时间轴、个人服务器验证通过");
} finally {
	rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
