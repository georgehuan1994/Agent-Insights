import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ICatalog, TChanges } from "../packages/engine/protocol.js";
import { openPage } from "./browser.js";
import { startWorkbench } from "./cli-server.js";

test("桌面默认分栏随窗口缩放，手动尺寸在刷新后保留，双击和重置恢复默认比例", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);

	// 以 1.375 倍缩放还原 2560 × 1239 的桌面，允许分隔线和子像素取整产生少量偏差
	const viewport = { width: 1862, height: 901 };
	const page = await openPage(t, { locale: "zh-CN", viewport, deviceScaleFactor: 1.375 });
	page.setDefaultTimeout(5000);
	await page.goto(url);
	const left = page.locator("#workspace > .divider");
	const right = page.locator("#session-panes > .divider");

	/** 核对三栏与时间轴的分隔线位置，确保两层横向面板使用各自的比例基准 */
	async function checkDefault() {
		await page.waitForFunction(() => {
			const x = document.querySelector("#workspace > .divider")?.getBoundingClientRect().x;
			const y = document.querySelector("#analysis > .divider")?.getBoundingClientRect().y;
			const inspector = document.querySelector("#session-panes > .divider")?.getBoundingClientRect().x;
			return x && y && inspector && Math.abs(x * devicePixelRatio - 509) < 2 &&
				Math.abs(inspector * devicePixelRatio - 1774) < 2 && Math.abs(y * devicePixelRatio - 444) < 2;
		});
	}

	await checkDefault();
	await page.setViewportSize({ width: 1366, height: 768 });
	await page.waitForFunction(() => Math.abs(document.getElementById("catalog")!.clientWidth - 235) <= 1 &&
		Math.abs(document.getElementById("inspector")!.clientWidth - 415) <= 1);

	// 方向键调整后保存新尺寸，放大窗口并刷新仍使用手动宽度
	await left.press("ArrowRight");
	await right.press("ArrowLeft");
	await page.waitForFunction(() => {
		const saved = JSON.parse(localStorage.getItem("ai.layout")!);
		return saved.left > 235 && saved.right > 415 && saved.left === document.getElementById("catalog")!.clientWidth &&
			saved.right === document.getElementById("inspector")!.clientWidth;
	});
	const sizes = await page.evaluate(() => JSON.parse(localStorage.getItem("ai.layout")!));
	await page.setViewportSize(viewport);
	await page.reload();
	await page.locator("#inspector").waitFor();
	assert.equal(await page.locator("#catalog").evaluate(el => el.clientWidth), sizes.left);
	assert.equal(await page.locator("#inspector").evaluate(el => el.clientWidth), sizes.right);
	await left.dblclick();
	await right.dblclick();
	await checkDefault();

	// 只指定时间轴高度和主题，未设置的侧栏宽度按窗口比例计算
	await page.evaluate(() => localStorage.setItem("ai.layout", JSON.stringify({ height: 220, light: true })));
	await page.reload();
	await page.locator(".shell.light #inspector").waitFor();
	assert.equal(await page.locator("#catalog").evaluate(el => el.clientWidth), 324);
	assert.equal(await page.locator("#inspector").evaluate(el => el.clientWidth), 571);
	assert.equal(await page.locator("#overview").evaluate(el => el.clientHeight), 220);

	// 临时放大时随窗口缩放，还原和刷新都回到上次手动设置的像素高度
	const enlarge = page.getByRole("button", { name: "放大时间轴面板" });
	const restore = page.getByRole("button", { name: "还原时间轴面板" });
	const divider = page.getByRole("separator", { name: "调整时间轴高度" });
	await enlarge.click();
	await restore.waitFor();
	await page.setViewportSize({ width: 1366, height: 768 });
	await page.waitForFunction(() => {
		const overview = document.getElementById("overview")!.clientHeight;
		const results = document.getElementById("results")!.clientHeight;
		return Math.abs(overview - (overview + results) * .6) < 1;
	});
	await restore.click();
	await page.waitForFunction(() => document.getElementById("overview")!.clientHeight === 220);
	await enlarge.click();
	await restore.waitFor();
	await page.setViewportSize(viewport);
	await page.reload();
	await enlarge.waitFor();
	assert.equal(await page.locator("#overview").evaluate(el => el.clientHeight), 220);

	// 从临时放大直接收起只保留工具栏，下次展开恢复原来的手动高度
	await enlarge.click();
	await page.getByRole("button", { name: "收起时间轴" }).click();
	await page.waitForFunction(() => document.getElementById("overview")!.clientHeight === 32);
	await page.getByRole("button", { name: "展开时间轴" }).click();
	await page.waitForFunction(() => document.getElementById("overview")!.clientHeight === 220);

	// 在放大模式下主动拖动或用方向键调整会恢复常规模式，双击分隔条和重置布局都清除手动高度
	await enlarge.click();
	await divider.press("ArrowUp");
	await enlarge.waitFor();
	await page.waitForFunction(() => {
		const saved = JSON.parse(localStorage.getItem("ai.layout")!);
		return saved.height > 220 && saved.height === document.getElementById("overview")!.clientHeight;
	});
	await enlarge.click();
	await divider.dblclick();
	await checkDefault();
	await enlarge.click();
	await right.press("ArrowRight");
	await page.locator("#show-settings").click();
	await page.getByRole("menuitem", { name: "重置布局" }).click();
	await checkDefault();
	await enlarge.waitFor();
	await page.locator(".shell.light").waitFor();
});

test("工作区设置复用会话旁的标签页，分类滚动、搜索和快捷浮窗共用偏好", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1200, height: 600 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const gear = page.getByRole("button", { name: "设置", exact: true });
	const open = page.getByRole("menuitem", { name: "打开设置…" });
	const settingsTab = page.getByRole("tab", { name: "设置", exact: true });
	const search = page.locator("#settings-search");
	const scroll = page.locator(".settings-scroll");
	const theme = page.locator("#settings-theme");
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.locator("#query").fill("type:message.user");
	const current = page.locator('#events [data-entity="ask"][aria-selected="true"]');
	await current.waitFor();
	const link = page.url();

	// 语言清单只在二级菜单出现，插件开发模式下设置页不展示实例配置
	await gear.click();
	await open.waitFor();
	assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["打开设置…", "切换主题", "显示语言", "重置布局"]);
	assert.equal(await page.getByRole("menuitemradio").count(), 0);
	await open.click();
	await search.and(page.locator(":focus")).waitFor();
	assert.equal(await page.locator("#settings-updates").count(), 0);
	assert.equal(page.url(), link);

	// 常用设置和外观共用一个值，浮窗也应能反向修改已打开的面板
	await page.locator("#settings-common-theme").selectOption("light");
	await page.locator(".shell.light").waitFor();
	assert.equal(await theme.inputValue(), "light");
	await gear.click();
	await page.getByRole("menuitem", { name: "切换主题" }).click();
	assert.equal(await theme.inputValue(), "dark");

	// 分类点击定位末组，手动滚回顶部后高亮应回到常用设置
	await page.locator('.settings-nav button[data-category="layout"]').click();
	await page.locator('.settings-nav [data-category="layout"][aria-current="true"]').waitFor();
	assert.ok(await scroll.evaluate(el => el.scrollTop > 0));
	await scroll.evaluate(el => {el.scrollTop = 0;});
	await page.locator('.settings-nav [data-category="common"][aria-current="true"]').waitFor();

	// 搜索仅匹配一份主题，切换工作区标签再打开设置时应保留查询
	await page.keyboard.press("Control+f");
	await search.and(page.locator(":focus")).waitFor();
	await search.fill("颜色主题");
	await theme.waitFor();
	assert.equal(await scroll.getByRole("combobox").count(), 1);
	await page.getByRole("tab", { name: "会话分析" }).click();
	await current.waitFor();
	assert.equal(await page.locator("#query").inputValue(), "type:message.user");
	await gear.click();
	await open.click();
	await search.waitFor();
	assert.equal(await settingsTab.count(), 1);
	assert.equal(await search.inputValue(), "颜色主题");
	await search.fill("没有这个设置项");
	assert.equal(await scroll.getByRole("combobox").count(), 0);
	await page.getByRole("button", { name: "清除搜索", exact: true }).click();
	await page.locator("#settings-common-theme").waitFor();

	// 分析快捷键应切回目标会话，关闭设置不应改变原来的定位
	await page.keyboard.press("Alt+2");
	await current.waitFor();
	await settingsTab.click();
	await page.getByRole("button", { name: "关闭设置" }).click();
	await settingsTab.waitFor({ state: "detached" });
	await current.waitFor();
	assert.equal(page.url(), link);

	// 普通关闭应回到最大化的检查器
	await page.getByRole("button", { name: "最大化检查器" }).click();
	await page.locator(".workspace.maximized").waitFor();
	await gear.click();
	await open.click();
	await page.getByRole("button", { name: "关闭设置" }).click();
	await page.locator(".workspace.maximized .inspect-resize:focus").waitFor();

	// 从设置标签按钮打开命令面板，关闭弹窗时恢复焦点不能再次激活设置或遮挡事件
	await gear.click();
	await open.click();
	await search.and(page.locator(":focus")).waitFor();
	await page.getByRole("tab", { name: "会话分析" }).click();
	await settingsTab.click();
	await settingsTab.and(page.locator(":focus")).waitFor();
	await page.keyboard.press("Control+k");
	await page.locator(".commands [cmdk-item]").filter({ hasText: "切换至事件" }).click();
	await page.locator(".commands").waitFor({ state: "detached" });
	await page.getByRole("tab", { name: "会话分析", selected: true }).waitFor();
	await page.locator(".workspace.maximized").waitFor({ state: "detached" });
	await current.click({ trial: true });
	await page.getByRole("button", { name: "关闭设置" }).click();

	// 从窄屏抽屉内进入设置时，焦点不能退回已关闭的抽屉，跨过断点仍可访问表单
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("button", { name: "会话", exact: true }).click();
	await page.locator(".drawer.nav").waitFor();
	await gear.click();
	await open.click();
	await page.locator(".drawer").waitFor({ state: "detached" });
	await search.and(page.locator(":focus")).waitFor();

	// 逐一验证手机宽度与布局断点两侧，四语文案换行后语言分类仍应高亮并停在列表顶部
	const language = page.locator("#settings-display-language");
	for (const width of [390, 946, 947]) {
		await page.setViewportSize({ width, height: 844 });
		await page.locator(".settings-nav [data-category=language]").click();
		for (const [locale, label] of [["en", "Display language"], ["ja", "表示言語"], ["ko", "표시 언어"], ["zh-CN", "显示语言"]] as const) {
			await language.selectOption(locale);
			await language.and(page.getByRole("combobox", { name: label, exact: true })).waitFor();
			await page.locator('.settings-nav [data-category="language"][aria-current="true"]').waitFor();
			await page.waitForFunction(() => Math.abs(document.querySelector("#settings-language")!.getBoundingClientRect().top
				- document.querySelector(".settings-scroll")!.getBoundingClientRect().top) <= 1);
			assert.equal(await page.locator("#settings-common-display-language").inputValue(), locale);
			assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
		}
	}
	assert.deepEqual(errors, []);
});

test("关闭更新提示后仅提醒新版本，检查失败和快照失效单独提示", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN" });
	page.setDefaultTimeout(6000);

	// 仅替换更新检查接口，错误也按本机服务的约定返回 JSON，保证浏览器能确认响应接收完毕
	let reply: TChanges | number = { changed: false };
	await page.clock.install();
	await page.route(request => request.pathname === "/api/changes", route =>
		typeof reply === "number" ? route.fulfill({ status: reply, json: { error: "读取失败" } }) : route.fulfill({ json: reply }));
	await page.goto(url);
	await page.getByRole("list", { name: "对话内容" }).getByText(/关卡编辑器在负坐标区域/).waitFor();
	const notice = page.locator(".notice");
	const updated = notice.getByText("来源已更新，当前仍显示原快照");
	const retry = notice.getByText("暂时无法检查更新，将自动重试");

	/**
	 * 推进一个轮询周期，等待浏览器收到完整响应再检查界面
	 * @param result 本轮的来源版本或失败时的 HTTP 状态码
	 */
	async function poll(result: TChanges | number) {
		reply = result;
		const response = page.waitForResponse(res => res.url().startsWith(url + "api/changes?"));
		await page.clock.fastForward(5000);
		await (await response).finished();
		await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
	}

	// 关闭后继续轮询，等待下一帧再确认同一版本没有重新弹出
	await poll({ changed: true, version: "A" });
	await updated.waitFor();
	await notice.getByRole("button", { name: "关闭提示" }).click();
	await notice.waitFor({ state: "detached" });
	await poll({ changed: true, version: "A" });
	assert.equal(await notice.count(), 0);

	// 关闭持续的故障也不会反复弹出，恢复连接后仍记得此前关闭的版本
	await poll(503);
	await retry.waitFor();
	await notice.getByRole("button", { name: "关闭提示" }).click();
	await poll(503);
	assert.equal(await notice.count(), 0);
	await poll({ changed: true, version: "A" });
	assert.equal(await notice.count(), 0);

	// 再有内容变化时仍须提醒，来源恢复到快照版本时撤下提醒
	await poll({ changed: true, version: "B" });
	await updated.waitFor();
	await poll({ changed: false });
	await notice.waitFor({ state: "detached" });

	// 短暂故障恢复后自动清除错误，已失效的快照应明确要求重新读取
	await poll(503);
	await retry.waitFor();
	await poll({ changed: false });
	await notice.waitFor({ state: "detached" });
	await poll(410);
	await notice.getByText("快照已失效，请重新读取").waitFor();
});

test("检查器高亮命令、输出与补丁，查看和复制原文时保留完整内容", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN" });
	page.setDefaultTimeout(6000);

	// 同一活动同时携带按 Windows 路径分组的执行结果和工具提交的原始补丁
	const literal = '<img data-sample="literal">';
	const changes = {
		"D:\\demo\\a.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-oldValue\n+newValue\n" },
		"D:\\demo\\b.ts": { type: "add", content: "export const count = 2;\n" }
	};
	const input = "*** Begin Patch\n*** Update File: src/input.ts\n@@\n-beforeInput\n+afterInput\n*** End Patch";
	await page.route(request => request.pathname === "/api/inspect", async route => {
		const response = await route.fetch();
		const json = await response.json();
		json.entity.attributes = {
			command: 'git diff -- "D:\\demo\\a.ts"', output: "\u001b[36m  D:\\demo\\a.ts:7:1\u001b[0m ERROR: " + literal + "\n\u001b[33m注意\u001b[0m",
			arguments: { cmd: "Get-Content -LiteralPath $env:LOG_FILE", workdir: "D:\\demo" },
			metadata: { count: 2, enabled: true }, exitCode: 1, changes, input
		};
		await route.fulfill({ response, json });
	});
	await page.goto(url);
	const detail = page.locator("#detail");

	// 高亮应实际改变词元颜色，日志里的 HTML 仍按字面显示
	for (const kind of ["command", "output", "json"]) {
		const block = detail.locator('.inspector-code[data-kind="' + kind + '"]').first();
		await block.locator("span").first().waitFor();
		assert.ok(await block.evaluate(node => Array.from(node.querySelectorAll("span")).some(span =>
			getComputedStyle(span).color !== getComputedStyle(node).color)), kind);
	}

	// 路径末尾的终端重置码不能泄漏到文本中，也不能覆盖下一段错误提示的颜色
	assert.equal(await detail.locator('.inspector-code[data-kind="output"]').first().textContent(), "  D:\\demo\\a.ts:7:1 ERROR: " + literal + "\n注意");
	assert.equal(await detail.locator(".inspector-code .tok-bad").textContent(), "ERROR");
	assert.equal(await detail.locator("img[data-sample]").count(), 0);
	assert.equal(await detail.locator(".inspector-code .tok-warn").textContent(), "注意");
	assert.equal(await detail.locator(".inspector-code .tok-variable").textContent(), "$env:LOG_FILE");
	assert.equal(await detail.locator(".field-value .tok-bad").textContent(), "1");

	// 两种格式分别按文件展示，增删行应归属于各自的文件
	const files = detail.locator(".inspector-patch details.inspector-patch-file");
	await files.nth(2).waitFor();
	assert.equal(await files.count(), 3);
	const update = files.filter({ hasText: "a.ts" });
	assert.match(await update.locator(".inspector-patch-line.removed").textContent() ?? "", /oldValue/);
	assert.match(await update.locator(".inspector-patch-line.added").textContent() ?? "", /newValue/);
	assert.match(await files.filter({ hasText: "b.ts" }).textContent() ?? "", /export const count/);
	assert.equal(await files.filter({ hasText: "b.ts" }).locator(".tok-keyword").first().textContent(), "export");
	assert.match(await files.filter({ hasText: "input.ts" }).locator(".inspector-patch-line.added").textContent() ?? "", /afterInput/);
	assert.equal(await update.locator(".inspector-patch-line.added .number").last().textContent(), "1");
	await update.locator("summary").click();
	assert.equal(await update.locator("table").isVisible(), false);
	assert.equal(await files.filter({ hasText: "b.ts" }).locator("table").isVisible(), true);

	// 只在测试页接管写入，验证格式化视图复制的内容和原文一致，避免覆盖本机剪贴板
	const original = JSON.stringify(changes, null, 2);
	await page.evaluate(() => {
		navigator.clipboard.writeText = async text => sessionStorage.setItem("copy", text);
	});
	await detail.getByRole("button", { name: "复制changes", exact: true }).click();
	assert.equal(await page.evaluate(() => sessionStorage.getItem("copy")), original);
	await detail.getByRole("button", { name: "查看changes原文", exact: true }).click();
	assert.equal(await detail.locator("pre.raw-value").filter({ hasText: "unified_diff" }).textContent(), original);
});

test("会话目录按项目每次显示五条，悬停预览只隐藏本行日期，刷新后保留置顶会话", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1600, height: 1280 } });
	page.setDefaultTimeout(6000);

	// 两个项目分别有 12 和 6 条会话，保留首条的真实入口以核对置顶前后的选择
	const title = "地图编辑器在负坐标区域的拾取偏移修复与回归验证";
	await page.route("**/api/catalog*", async route => {
		const response = await route.fetch();
		const catalog: ICatalog = await response.json();
		const first = catalog.sessions[0];
		if (first) {
			first.title = title;
			first.updatedAt = Date.UTC(2026, 0, 2);
			for (let i = 1; i < 18; i++) catalog.sessions.push({
				...first, id: "sample-" + i, title: (i < 12 ? "地图" : "材质") + i,
				workspace: i < 12 ? first.workspace : "Materials", updatedAt: first.updatedAt - i, entries: []
			});
		}
		await route.fulfill({ response, json: catalog });
	});
	await page.goto(url);
	const list = page.locator(".sessions");
	const rows = list.locator(".session");
	const current = rows.filter({ has: page.locator('[aria-current="true"]') });
	const folders = list.locator(".folder");
	const more = list.getByRole("button", { name: "展开显示" });
	await current.waitFor();

	// 展开一个项目时保留另一个项目的显示条数，最后一批不足五条时移除该项目的按钮
	assert.deepEqual(await folders.locator("small").allTextContents(), ["12", "6"]);
	for (const count of [5, 10, 12]) {
		if (count > 5) await more.first().click();
		assert.equal(await rows.filter({ hasText: "地图" }).count(), count);
		assert.equal(await rows.filter({ hasText: "材质" }).count(), 5);
	}
	await more.click();
	assert.equal(await rows.count(), 18);
	assert.equal(await more.count(), 0);

	// 悬停后能读到完整标题、项目和客户端，移出会话后恢复日期
	const date = current.locator(".session-date");
	const preview = page.locator(".session-preview");
	await date.waitFor();
	await current.hover();
	await preview.filter({ hasText: title }).waitFor();
	assert.match(await preview.innerText(), /MapEditor/);
	assert.match(await preview.innerText(), /My Agent CLI/);
	assert.ok(await date.isHidden());
	assert.ok(await rows.nth(1).locator(".session-date").isVisible());
	await folders.first().hover();
	await preview.waitFor({ state: "hidden" });
	await date.waitFor();

	// 刷新后置顶会话仍在首组，取消置顶后回到原项目
	const entry = await current.locator(".session-action").getAttribute("data-entry");
	await current.hover();
	await current.getByRole("button", { name: "置顶", exact: true }).click();
	assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("ai.pins")!)), [entry]);
	await page.reload();
	await folders.first().filter({ hasText: "置顶" }).waitFor();
	assert.deepEqual(await folders.locator("small").allTextContents(), ["1", "11", "6"]);
	await current.hover();
	await current.getByRole("button", { name: "取消置顶" }).click();
	assert.deepEqual(await folders.locator("small").allTextContents(), ["12", "6"]);
	assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("ai.pins")!)), []);
});

test("左侧窄栏在载入和重扫时保留插件面板，切回目录恢复原滚动位置", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 390, height: 844 } });
	page.setDefaultTimeout(6000);

	// 暂停首个快照响应，使空白页打开的插件面板与后台会话载入同时存在
	let release!: () => void;
	const blocked = new Promise<void>(resolve => {release = resolve;});
	await page.route("**/api/open?*", async route => {
		await blocked;
		await route.continue();
	});

	// 每个项目放四条样本，无需展开就能滚过虚拟列表的预加载范围
	await page.route("**/api/catalog*", async route => {
		const response = await route.fetch();
		const catalog: ICatalog = await response.json();
		const first = catalog.sessions[0];
		if (first) for (let i = 0; i < 64; i++) catalog.sessions.push({
			...first, id: "sample-" + i, title: "目录样本 " + i, workspace: "Project-" + Math.floor(i / 4), entries: []
		});
		await route.fulfill({ response, json: catalog });
	});
	const sidebar = page.getByRole("navigation", { name: "工作台导航" });
	const sessions = sidebar.getByRole("button", { name: "会话" });
	const plugins = sidebar.getByRole("button", { name: "插件" });
	const panel = page.locator(".plugin-panel");
	await page.goto(url);
	await page.getByRole("button", { name: "查看插件状态" }).click();
	await panel.locator("summary").click();
	release();
	await page.locator("#events").waitFor();
	assert.equal((await page.locator(".drawer").boundingBox())!.x, (await sidebar.boundingBox())!.width);
	await panel.getByText("轨道 · 测试命令").waitFor();

	// 重扫期间保留已有扩展信息，设置菜单和抽屉逐层关闭并恢复焦点
	await panel.getByRole("button", { name: "重新扫描" }).click();
	await panel.getByText("正在扫描…").waitFor();
	assert.ok(await panel.getByText("轨道 · 测试命令").isVisible());
	await panel.getByText("就绪").waitFor();
	await sessions.click();
	await page.locator("#findSession:focus").waitFor();
	await plugins.click();
	await sidebar.getByRole("button", { name: "设置" }).click();
	await page.getByRole("menuitem", { name: "显示语言" }).press("ArrowRight");
	await page.getByRole("menuitemradio", { name: "跟随浏览器", checked: true }).waitFor();
	await page.keyboard.press("Escape");
	await sidebar.getByRole("button", { name: "设置" }).and(page.locator(":focus")).waitFor();
	assert.ok(await panel.isVisible());
	await page.keyboard.press("Escape");
	await plugins.and(page.locator(":focus")).waitFor();

	// 桌面切换面板或收起目录不会改变分析位置，回到会话后保留匹配结果和列表中段的偏移
	await page.setViewportSize({ width: 1093, height: 614 });
	const search = page.locator("#findSession");
	const list = page.locator(".sessions");
	await search.fill("目录样本");
	await list.locator(".session").first().waitFor();
	await list.evaluate(node => {node.scrollTop = 1040;});
	await list.locator('[data-index="21"]').waitFor();
	const before = page.url();
	await plugins.click();
	await panel.waitFor();
	await plugins.click();
	await panel.waitFor({ state: "detached" });
	await sessions.click();
	await search.and(page.locator(":focus")).waitFor();
	assert.equal(await search.inputValue(), "目录样本");
	await page.waitForFunction(() => document.querySelector(".sessions")?.scrollTop === 1040);
	assert.equal(page.url(), before);
});
