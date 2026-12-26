import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Locator } from "playwright-core";
import type { TFlameWindow } from "../apps/workbench/flame/contract.ts";
import { formatTokens } from "../apps/workbench/flame/format.ts";
import type { ICatalog, IPage, ITimelinePage, TChanges } from "../packages/engine/protocol.js";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";

/**
 * 启动打包后的工作台，返回本次测试的回环地址
 * @param t 负责在测试结束后关闭子进程的上下文
 * @param source 内置插件的合成目录根或独立模式的启动参数，默认调试 SDK 示例插件
 */
async function startWorkbench(t: TestContext, source: string | string[] = ["plugin", "dev", "examples/my-agent"]) {
	// 内置来源、VS Code 附加目录和外部插件清单均与本机配置隔离
	const root = typeof source === "string" ? source : undefined;
	const env = root ? {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "insights"), VSCODE_USER_HOME: join(root, "Code", "User"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
		COPILOT_HOME: join(root, "copilot"), UED_HOME: join(root, "ued")
	} : process.env;
	return startCliServer(t, Array.isArray(source) ? source : [], root, env);
}

test("演示工作台区分会话客户端，展示 UED 关联和 VS Code 聊天的文件修改", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const browser = await launchBrowser(t);
	const screenshot = process.env.INSIGHTS_SCREENSHOT;

	// 文档截图为上下文占用、压缩和轮次留出整行，在压缩后的修改活动上展示测试失败和代码变更
	const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1680, height: screenshot ? 1004 : 940 },
		deviceScaleFactor: screenshot ? 2 : 1,
		storageState: screenshot ? { cookies: [], origins: [{ origin: new URL(url).origin, localStorage: [
			{ name: "ai.layout", value: JSON.stringify({ left: 244, right: 492, height: 324 }) }
		] }] } : undefined });
	page.setDefaultTimeout(8000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	await page.goto(url);

	// 初始定位随完整目录确定，使用解析出的读取调用展开对话并显示真实工具回执
	const chat = page.getByRole("list", { name: "对话内容" });
	const selected = chat.locator('.process-activity[aria-current="true"]');
	await selected.filter({ hasText: "读取文件" }).waitFor();
	assert.match(await page.locator("footer").innerText(), /演示数据 · 模拟用量/);
	await chat.locator('.process-toggle[aria-expanded="true"]').first().waitFor();
	await chat.locator(".process-activity").filter({ hasText: "nested_memory" }).waitFor();
	// 七条原始活动中的两份回执与请求同行，仍有各自的定位入口
	assert.equal(await chat.locator(".process-activity").count(), 5);
	assert.equal(await chat.locator(".operation-result").count(), 2);
	const detail = page.locator("#detail");
	await detail.locator('.inspector-code[data-kind="json"]').filter({ hasText: "src/TAAHistory.hlsli" }).first().waitFor();
	await detail.locator(".identity h2").filter({ hasText: "Read" }).waitFor();
	assert.equal(await detail.getAttribute("data-ready-entity"), await selected.getAttribute("data-entity"));
	const output = detail.locator('.inspector-code[data-kind="source"]');
	await output.locator(".tok-keyword").first().waitFor();
	assert.match(await output.innerText(), /return prevUV \* ViewSize \* InvHistorySize/);
	await page.frameLocator("iframe").locator("canvas").first().waitFor();
	const sessions = page.locator("#catalog .session-action[data-entry]");
	assert.equal(await sessions.count(), 12);
	for (const id of ["claude", "codex", "copilot"]) {
		assert.equal(await sessions.locator('[data-plugin="' + id + '"]').count(), 4);
	}

	// UED 的窗口和宿主记录仅用于关联，列表保留对应的 Claude Code 会话
	for (const [plugin, clients] of [
		["claude", ["Claude CLI", "Claude CLI", "UED", "UED"]],
		["copilot", ["Copilot CLI", "Copilot CLI", "VS Code", "VS Code"]]
	] as const) {
		const rows = sessions.filter({ has: page.locator('[data-plugin="' + plugin + '"]') });
		assert.deepEqual((await rows.locator(".client-badge").allTextContents()).sort(), clients);
	}
	if (screenshot) {
		// 置顶演示会话，在时间轴上选择压缩完成后的首次修改，不改变演示入口的读取定位
		const current = page.locator("#catalog .session:has(.session-action[aria-current=true])");
		await current.hover();
		await current.locator(".pin").click();
		await current.getByRole("button", { name: "取消置顶" }).waitFor();
		await page.getByRole("tab", { name: "对话", exact: true, selected: true }).waitFor();
		const { verifyTimeline } = await import(new URL("../scripts/verify-timeline.mjs", import.meta.url).href);
		await verifyTimeline(page);
		await selected.filter({ hasText: "编辑文件" }).waitFor();
		const group = chat.locator(".process-toggle").filter({ hasText: "上下文压缩" });
		if (await group.getAttribute("aria-expanded") !== "true") await group.click();
		const compression = chat.locator(".process-activity").filter({ hasText: "上下文压缩" });
		await compression.waitFor();
		await selected.locator(".operation-result").filter({ hasText: "更新文件" }).waitFor();

		// 在选中项上方留出空间，同时看见用户授权、测试失败和有起止时间的压缩活动
		await selected.evaluate(row => {
			const list = row.closest("#events")!;
			list.scrollTop += row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 20;
		});
		const frame = page.frameLocator('iframe[title="执行轨道"]');
		await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="100"]').waitFor();
		await frame.locator('[data-track-part="context"] small').filter({ hasText: /^约 \d/ }).waitFor();
		await frame.locator('[data-track-part="compactions"]').waitFor();
		await page.mouse.move(0, 0);
		await page.evaluate(() => document.fonts.ready);
		assert.equal(await page.evaluate(() => window.scrollY), 0);
		const before = await compression.boundingBox(), after = await selected.boundingBox();
		assert.ok(before && after && before.y < after.y && after.y + after.height < page.viewportSize()!.height);
		assert.equal(await frame.locator("#overlays .current").evaluate(node => getComputedStyle(node).maskImage), "none");
		await page.screenshot({ path: screenshot });

		// 其余用例继续从教学读取入口核对宿主关联
		await page.goBack();
		await selected.filter({ hasText: "读取文件" }).waitFor();
	}

	// 同一次读取在 Claude Code 和 UED 日志中都能找到
	const link = page.url();
	await page.getByRole("tab", { name: "关联", exact: true }).click();
	await detail.locator(".relation").filter({ hasText: "UED" }).filter({ hasText: "TAAHistory.hlsli" }).waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 对话按派发关系展开子代理，滚过子代理的搜索记录后才能在虚拟列表中看到主线的并行读取
	await chat.locator(".process-toggle").filter({ hasText: "派发子代理" }).click();
	await chat.locator('.process-activity[data-child="true"]').filter({ hasText: "prevExtent" }).first()
		.evaluate(row => row.scrollIntoView({ block: "start" }));
	await chat.locator('.process-activity[data-child="false"]').filter({ hasText: "captures/Dock/1842.json" }).click();
	await detail.locator('.inspector-code[data-kind="json"]').filter({ hasText: "prevViewSize" }).waitFor();

	// 跨字段查询分别命中请求和回执，合并行仍能定位到两个不同端点
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const query = page.locator("#query");
	const count = page.locator(".match-count");
	await query.fill("command:python3 output:-320");
	await count.filter({ hasText: /^1$/ }).waitFor();
	const hits = page.locator(".event[data-search=hit]");
	await hits.last().filter({ hasText: "-320" }).waitFor();
	assert.deepEqual(await hits.locator(".match-excerpt mark").allTextContents(), ["python3", "-320"]);
	await query.press("Enter");
	await count.filter({ hasText: /^1$/ }).waitFor();
	await detail.locator(".operation-evidence [data-endpoint=invocation][aria-current=true]").waitFor();
	await query.press("Enter");
	await hits.last().and(page.locator("[aria-selected=true]")).waitFor();
	await detail.locator(".block[open]").filter({ hasText: /\[\s*-320,\s*-180\s*\]/ }).first().waitFor();

	// 两次测试的输入完全相同，展开默认收起的长输出，防止复测沿用失败时的旧回执
	const commandOutput = detail.locator(".block").filter({ has: page.locator("summary").filter({ hasText: " · output" }) });
	await query.fill("command:ctest");
	await count.filter({ hasText: /^2$/ }).waitFor();
	await query.press("Enter");
	await count.filter({ hasText: /^1 \/ 2$/ }).waitFor();
	await commandOutput.filter({ hasText: "***Failed" }).locator("summary").click();
	await commandOutput.locator(".inspector-code").filter({ hasText: "***Failed" }).waitFor();
	await query.press("Enter");
	await count.filter({ hasText: /^2 \/ 2$/ }).waitFor();
	await commandOutput.filter({ hasText: "Compiling Resolve.hlsl" }).locator("summary").click();
	await commandOutput.locator(".inspector-code").filter({ hasText: "Passed" }).waitFor();

	// 教学片段只影响可见时段，搜索能找到前史，历史导航按原倍率恢复两次浏览位置
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const firstQuestion = "先看码头回放的帧时间";
	await query.fill(firstQuestion);
	await hits.filter({ hasText: firstQuestion }).first().click();
	await detail.filter({ hasText: firstQuestion }).waitFor();
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="0"]').waitFor();
	const prior = page.url();
	await page.goBack();
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="100"]').waitFor();
	await commandOutput.filter({ hasText: "Compiling Resolve.hlsl" }).waitFor();
	await page.goForward();
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="0"]').waitFor();
	assert.equal(page.url(), prior);

	// 切换来源时检查解析后的回放偏差和崩溃栈，避免只有目录标题或选中后仍显示旧详情
	for (const [title, evidence] of [
		["回滚后角色位置跳变", "correction=+100 mm"],
		["关闭关卡预览窗口后崩溃", "PreviewPanel.cpp:104"],
		["粗糙度贴图导入后偏暗", "0.21586"]
	] as const) {
		const row = sessions.filter({ hasText: title });
		await row.click();
		await row.and(page.locator('[aria-current="true"]')).waitFor();
		await selected.waitFor();
		// Codex 的输出只存在于独立回执中，必须能从请求导航到原始返回端
		if (title === "回滚后角色位置跳变") await detail.locator('[data-endpoint="receipt"]').click();
		await detail.locator(".inspector-code").filter({ hasText: evidence }).first().waitFor();
	}

	// VS Code 的终端输出取自聊天卡片，文件差异由独立的编辑历史还原
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await detail.locator(".proof-address").filter({ hasText: "chatSessions/" }).waitFor();
	await page.getByRole("tab", { name: "文件", exact: true }).click();

	// v1 是请求开始前的源码，v2 才是生效的修改。基线可独立查看，不能把改动写回基线
	const versions = page.locator("#events .file-content");
	await versions.getByText("v1", { exact: true }).click();
	await versions.getByRole("radio", { name: "修改后", exact: true }).click();
	await versions.getByText(/Usage::Normal \? RGBA8_UNorm/).first().waitFor();
	assert.doesNotMatch(await versions.innerText(), /Usage::Roughness/);
	await versions.getByText("v2", { exact: true }).click();
	await versions.getByText(/Usage::Roughness/).first().waitFor();
	await versions.getByRole("radio", { name: "差异", exact: true }).click();
	await versions.getByText(/Usage::Normal \? RGBA8_UNorm/).first().waitFor();
	await versions.getByText(/Usage::Roughness/).first().waitFor();

	// 旧链接仍要回到原来选中的活动
	await page.goto("about:blank");
	await page.goto(link);
	await selected.filter({ hasText: "读取文件" }).waitFor();
	assert.equal(page.url(), link);

	// 演示模式没有管理服务，设置仍可用，选择左侧其他会话后应直接看到新会话
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByRole("menuitem", { name: "打开设置…" }).click();
	await page.locator("#settings-search:focus").waitFor();
	assert.equal(await page.locator("#settings-updates").count(), 0);
	assert.equal(await page.getByRole("button", { name: "管理语言包" }).count(), 0);
	await sessions.filter({ hasText: "回滚后角色位置跳变" }).click();
	await page.getByRole("tab", { name: "会话分析", selected: true }).waitFor();
	await detail.locator('[data-endpoint="receipt"]').click();
	await detail.locator(".inspector-code").filter({ hasText: "correction=+100 mm" }).first().waitFor();
	assert.deepEqual(errors, []);
});

test("桌面默认分栏随窗口缩放，手动尺寸在刷新后保留，双击和重置恢复默认比例", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const browser = await launchBrowser(t);

	// 以 1.375 倍缩放还原 2560 × 1239 的桌面，允许分隔线和子像素取整产生少量偏差
	const viewport = { width: 1862, height: 901 };
	const page = await browser.newPage({ locale: "zh-CN", viewport, deviceScaleFactor: 1.375 });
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

	// 旧版自动写入的默认宽度切换为比例，保留用户的时间轴高度与主题，重置时只恢复布局
	await page.evaluate(() => localStorage.setItem("ai.layout", JSON.stringify({ left: 240, right: 360, height: 220, light: true })));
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

test("TAA 执行概览默认展示五条主轨道，切换用量和调整面板时保留选择、书签、视窗与分析区间", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.goto(url);
	const selected = page.locator('.process-activity[aria-current="true"]').filter({ hasText: "读取文件" });
	await selected.waitFor();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const bar = frame.getByRole("scrollbar", { name: "水平平移" });
	const range = page.getByRole("button", { name: "清除分析区间" });
	const bookmark = page.getByRole("button", { name: "标记当前活动" });
	const overview = page.locator("#overview");

	// 初始视图无需滚动即可看到最后的子代理轨道，排在主轨之后的原始记录仍可访问
	const tracks = frame.locator("aside section > div");
	const agent = frame.locator('aside section > div[data-visual="agent"]');
	await agent.waitFor();
	assert.deepEqual(await tracks.evaluateAll(rows => rows.slice(0, 5).map(row => row.getAttribute("data-visual"))),
		["prompt", "input", "file", "command", "agent"]);
	const agentBox = (await agent.boundingBox())!;
	assert.ok(agentBox.y + agentBox.height <= (await bar.boundingBox())!.y + 1);
	await page.locator(".chart-hint").filter({ hasText: /输入 Token.*主助手.*子代理/ }).waitFor();

	// 中文界面也按千缩写输入峰值，悬停刻度仍能读到完整数值
	const scale = frame.locator('[data-visual="input"] small').filter({ hasText: /^0–[\d.]+k$/ });
	await scale.waitFor();
	const title = await scale.getAttribute("title");
	assert.match(title!, /^0–\d{1,3}(,\d{3})+$/);
	assert.equal(await scale.innerText(), "0–" + formatTokens(Number(title!.slice(2).replaceAll(",", ""))));

	// 先标记所选文件读取，再框选一段与当前视窗不同的范围，防止放大面板误触发时间缩放
	await bookmark.click();
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + box.width * .05, box.y + 38);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .75, box.y + 38, { steps: 5 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await range.waitFor();
	await page.getByRole("button", { name: "放大", exact: true }).click();
	await frame.locator('#scrollbar[aria-disabled="false"]').waitFor();

	/** 记录工作台与图表分别维护的状态，避免只通过面板尺寸判断还原成功 */
	const snapshot = async () => ({
		selection: await selected.getAttribute("data-entity"),
		bookmark: await bookmark.getAttribute("aria-pressed"),
		range: await range.getAttribute("title"),
		start: await bar.getAttribute("aria-valuenow"),
		width: (await bar.locator("span").boundingBox())!.width,
	});
	const before = await snapshot();
	assert.equal(before.bookmark, "true");

	// 输入和输出轮流占用同一行，切换时不能在普通计量中重复显示另一项
	const usage = frame.locator('aside [data-track="metric.tokens.input"], aside [data-track="metric.tokens.output"]');
	const picker = usage.getByRole("combobox", { name: "切换 Token 指标" });
	assert.equal(await picker.inputValue(), "input");
	assert.deepEqual(await picker.locator("option").allTextContents(), ["输入 Token", "输出 Token"]);
	for (const mode of ["output", "input"]) {
		await picker.selectOption(mode);
		await frame.locator('[data-track="metric.tokens.' + mode + '"][data-visual="' + mode + '"]').waitFor();
		assert.equal(await usage.count(), 1);
		assert.deepEqual(await snapshot(), before);
	}

	// 放大和还原面板只改变可用高度，不能重置选中活动或已缩放的视窗
	const height = (await overview.boundingBox())!.height;
	await page.getByRole("button", { name: "放大时间轴面板" }).click();
	await page.getByRole("button", { name: "还原时间轴面板" }).waitFor();
	assert.ok((await overview.boundingBox())!.height > height * 1.7);
	assert.deepEqual(await snapshot(), before);
	await page.getByRole("button", { name: "还原时间轴面板" }).click();
	await page.getByRole("button", { name: "放大时间轴面板" }).waitFor();
	assert.ok(Math.abs((await overview.boundingBox())!.height - height) < 1);
	assert.deepEqual(await snapshot(), before);

	// 取消范围并返回全局，读数和书签仍保留，不重新强制定位教学片段
	await range.click();
	await page.getByRole("button", { name: "返回全局" }).click();
	await frame.locator('#scrollbar[aria-disabled="true"]').waitFor();
	assert.deepEqual(errors, []);

	// 看输出时保存的轨道顺序在刷新后仍生效，但新打开的会话默认看输入，已隐藏的指令轨道不会自动补回
	await picker.selectOption("output");
	await frame.locator('[data-visual="output"]').waitFor();
	await page.getByRole("button", { name: "管理轨道" }).click();
	await page.getByRole("button", { name: "上移文件操作" }).click();
	await page.getByRole("checkbox", { name: /用户指令/ }).click();
	await page.keyboard.press("Escape");
	await page.reload();
	await agent.waitFor();
	assert.equal(await picker.inputValue(), "input");
	assert.deepEqual(await tracks.evaluateAll(rows => rows.slice(0, 4).map(row => row.getAttribute("data-visual"))),
		["file", "input", "command", "agent"]);
	assert.equal(await frame.locator('aside section > div[data-visual="prompt"]').count(), 0);
	assert.deepEqual(errors, []);
});

test("TAA 默认聚焦诊断和修复，节选内的用量、子代理和压缩均可回到原活动", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6000);

	// 取工作台实际加载的活动和用量，时间窗从倒数第二次提问开始，不从首条历史消息开始
	const [events, layer] = await Promise.all([
		page.waitForResponse("**/api/events?*"),
		page.waitForResponse(response => response.url().includes("/api/timeline?") && response.url().includes("tokenView=series")),
		page.goto(url)
	]);
	const { items } = await events.json() as IPage;
	const { tokens, start: origin, end } = await layer.json() as ITimelinePage;
	const prompts = items.filter(row => row.message?.stage === "input");
	const start = prompts.at(-2)!.start!;
	assert.ok(tokens && origin < start && (tokens.base.total ?? 0) > 0);
	assert.match(prompts.at(-2)!.text!, /先查原因，别改代码/);
	const params = new URL(layer.url()).searchParams;
	assert.equal(Number(params.get("start")), start);
	assert.equal(Number(params.get("end")), end);

	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const bar = frame.locator("#scrollbar");
	await frame.locator('#scrollbar[aria-disabled="false"][aria-valuenow="100"]').waitFor();
	await frame.locator('[data-track-part="compactions"]').waitFor();
	const bounds = (await canvas.boundingBox())!;
	const width = (await bar.locator("span").boundingBox())!.width;
	assert.ok(Math.abs(width / (await bar.boundingBox())!.width - (end - start) / (end - origin)) < .002);

	/**
	 * 按可见时钟和轨道中线计算命中点，前史增减不会改变测试的点击目标
	 * @param track 轨道标签或用量子行
	 * @param at 目标活动的 Unix 毫秒
	 */
	async function position(track: Locator, at: number) {
		const box = (await track.boundingBox())!;
		return { x: bounds.width * (at - start) / (end - start), y: box.y - bounds.y + box.height / 2 };
	}

	// 编辑和模型读数位于同一毫秒，子代理三次工具调用外的空白仍属于父派发
	const edit = items.find(row => row.endpoints?.some(p => p.role === "invocation" && p.action === "file.edit"))!;
	const model = items.find(row => row.kind === "model" && row.start === edit.start)!;
	const delegate = items.find(row => row.endpoints?.some(p => p.role === "invocation" && p.action === "agent.delegate"))!;
	const nested = items.filter(row => row.delegatedBy === delegate.id && row.kind === "tool");
	assert.equal(nested.length, 3);
	const grep = nested[0]!, source = nested[1]!, view = nested[2]!;
	const receipt = items.find(row => row.delegatedBy === delegate.id && row.kind === "tool.result" && row.start === grep.end)!;
	const current = page.locator('.process-activity[aria-current="true"]');
	for (const [track, row, at, caption] of [
		["input", model, model.start!, "模型响应"],
		["file", edit, edit.start!, "Edit"],
		["agent", grep, (grep.start! + grep.end!) / 2, "Grep"],
		["agent", receipt, receipt.start!, "Grep"],
		["agent", source, source.start!, "TAA.cpp"],
		["agent", view, view.start!, "ViewState.cpp"],
		["agent", delegate, (view.end! + delegate.end!) / 2, "Explore"]
	] as const) {
		const point = await position(frame.locator('aside section > div[data-visual="' + track + '"]'), at);
		if (track === "input") {
			// 同一次响应的缓存读写仅作明细，点击柱子时仍应定位模型活动
			const usage = tokens.buckets.find(item => item.at === at)!;
			await canvas.hover({ position: point });
			const tooltip = frame.locator("#tooltip:visible");
			await tooltip.filter({ hasText: "输入 Token" }).waitFor();
			const text = await tooltip.innerText();
			assert.ok(text.includes(usage.input!.toLocaleString("zh-CN") + " Token"));
			assert.ok(text.includes("缓存读取 Token " + usage.cached!.toLocaleString("zh-CN")));
			assert.ok(text.includes("缓存写入 Token " + usage.created!.toLocaleString("zh-CN")));
		}
		await canvas.click({ position: point });
		await page.locator("#detail .identity").getByText("#" + row.sequence, { exact: true }).waitFor();
		await current.filter({ hasText: caption }).waitFor();
	}

	// 失败和编辑之间应能悬停看到压缩中，点击标记后查看同一条摘要和完整保留清单
	const mark = tokens.compactions[0]!;
	assert.equal(mark.stage, "interval");
	assert.ok(mark.start < mark.end && mark.end <= edit.start!);
	await canvas.hover({ position: await position(frame.locator('[data-track-part="context"]'), (mark.start + mark.end) / 2) });
	await frame.locator("#tooltip:visible").filter({ hasText: "压缩中" }).waitFor();
	await canvas.click({ position: await position(frame.locator('[data-track-part="compactions"]'), mark.start) });
	const compression = page.locator("#detail .compaction-details");
	await compression.locator(".compaction-summary pre").filter({ hasText: /尚未修改代码.*PrevViewSize/ }).waitFor();
	assert.equal(await page.locator("#detail").getAttribute("data-ready-entity"), mark.entity);
	const change = await compression.locator(".compaction-change").innerText();
	assert.ok(change.includes(mark.before!.toLocaleString("zh-CN") + " → " + mark.after!.toLocaleString("zh-CN") + " Token"));
	assert.ok(change.includes("释放 " + (mark.before! - mark.after!).toLocaleString("zh-CN") + " Token"));
	await compression.locator(".retained-list summary").click();
	const retained = compression.locator(".retained-message pre");
	await retained.nth(1).waitFor();
	assert.equal(await retained.count(), 2);
	assert.match(await retained.first().innerText(), /建议把历史采样换算改用 .*PrevViewSize.*还没改代码。$/);
	assert.equal(await retained.last().innerText(), prompts.at(-1)!.text);
});

test("工作区设置复用会话旁的标签页，分类滚动、搜索和快捷浮窗共用偏好", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1200, height: 600 } });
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

	// 翻译换行会改变前面分类的高度，语言分类仍应高亮并停在列表顶部
	const language = page.locator("#settings-display-language");
	for (const width of [390, 946, 947]) {
		await page.setViewportSize({ width, height: 844 });
		await page.locator(".settings-nav [data-category=language]").click();
		for (const locale of ["en", "zh-CN"]) {
			await language.selectOption(locale);
			await page.locator('.settings-nav [data-category="language"][aria-current="true"]').waitFor();
			await page.waitForFunction(() => Math.abs(document.querySelector("#settings-language")!.getBoundingClientRect().top
				- document.querySelector(".settings-scroll")!.getBoundingClientRect().top) <= 1);
			assert.equal(await page.locator("#settings-common-display-language").inputValue(), locale);
			assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
		}
	}
	assert.deepEqual(errors, []);
});

test("SDK 示例插件从一次失败定位证据、比较复测并查看文件版本", { timeout: 60_000 }, async t => {
	const url = await startWorkbench(t);

	// 保护本机接口，未经工作台约定的调用不得读取目录
	const endpoint = url + "api/catalog";
	assert.equal((await fetch(endpoint)).status, 403);
	const headers = { "x-agent-insights": "1" };
	assert.equal((await fetch(endpoint, { headers: { ...headers, origin: "https://example.org" } })).status, 403);
	assert.equal((await fetch(endpoint, { headers, method: "POST" })).status, 403);
	assert.equal((await fetch(url + "api/events?snapshot=old", { headers })).status, 410);

	// 只允许同源时间轴文档嵌入工作台，资源清单和非公开文件均不可访问
	const home = await fetch(url);
	const flame = await fetch(url + "flame/index.html");
	assert.match(home.headers.get("content-security-policy")!, /frame-src 'self'; frame-ancestors 'none'/);
	assert.match(flame.headers.get("content-security-policy")!, /frame-ancestors 'self'/);
	assert.equal((await fetch(url + "flame/manifest.json")).status, 404);
	assert.equal((await fetch(url + "flame/upstream/not-listed.js")).status, 404);

	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	page.on("response", res => { if (res.status() >= 400) errors.push(res.url()); });
	page.on("request", request => {
		if (!request.url().startsWith(url) && !request.url().startsWith("data:")) errors.push(request.url());
	});

	/**
	 * 按可访问名称选择时钟域、分析视图或检查器页签
	 * @param name 标签文字
	 */
	const tab = (name: string) => page.getByRole("tab", { name, exact: true });

	/**
	 * 按可访问名称查找文字或图标按钮
	 * @param name 按钮名称
	 */
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const detail = page.locator("#detail");

	/**
	 * 在事件区定位合成样本中的指定活动
	 * @param id 演示插件发布的活动标识
	 */
	const entity = (id: string) => page.locator('#events [data-entity="' + id + '"]');
	const guide = page.locator("#events .tree-guide");

	/**
	 * 验证当前分支只有一条竖线，从父图标下方延伸到最后一个直接子项的图标中点，忽略附加命中行
	 * @param parent 展开分支的活动标识
	 * @param last 筛选和折叠后最后一个直接子项的活动标识
	 */
	const checkGuide = async (parent: string, last: string) => {
		const icon = (await entity(parent).locator(".event-icon svg").boundingBox())!;
		const child = (await entity(last).locator(".event-icon svg").boundingBox())!;
		assert.equal(child.x - icon.x, 24);
		assert.equal(await guide.count(), 1);
		const line = (await guide.boundingBox())!;
		assert.equal(line.width, 1);
		assert.ok(Math.abs(line.x + line.width / 2 - (icon.x + icon.width / 2)) <= 0.5);
		assert.equal(line.y, icon.y + icon.height + 1);
		assert.equal(line.y + line.height, child.y + child.height / 2);
	};

	/**
	 * 检查图标的实际尺寸并提取图形，排除按钮名称、主题色及提示文字造成的差异
	 * @param owner 只含一个操作图标的按钮，或以类别图标开头的活动行
	 */
	const glyph = async (owner: Locator) => {
		const icon = await owner.locator("svg").first().evaluate(svg => {
			const { width, height } = svg.getBoundingClientRect();
			const shape = Array.from(svg.children).filter(child => child instanceof SVGGraphicsElement).map(child => child.outerHTML).join("");
			return { width, height, shape, viewBox: svg.getAttribute("viewBox"), hidden: svg.getAttribute("aria-hidden") };
		});
		assert.equal(icon.viewBox, "0 0 256 256");
		assert.equal(icon.hidden, "true");
		assert.deepEqual([icon.width, icon.height], [16, 16]);
		assert.ok(icon.shape);
		return icon.shape;
	};

	/**
	 * 验证置顶与书签同时更新按下状态和图形，再次点击恢复原状
	 * @param off 未按下时的操作名称
	 * @param on 按下时的操作名称
	 */
	const checkToggle = async (off: string, on: string) => {
		const inactive = page.getByRole("button", { name: off, exact: true, pressed: false });
		const active = page.getByRole("button", { name: on, exact: true, pressed: true });
		const original = await glyph(inactive);
		await inactive.click();
		assert.notEqual(await glyph(active), original);
		await active.click();
		assert.equal(await glyph(inactive), original);
	};

	await page.goto(url);
	const conversation = page.getByRole("list", { name: "对话内容" });
	await conversation.getByText(/关卡编辑器在负坐标区域/).waitFor();
	await conversation.getByText(/我会先复现/).waitFor();
	assert.notEqual(await glyph(entity("ask")), await glyph(entity("reply")));
	assert.equal(await entity("first").count(), 0);
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	await canvas.waitFor();
	assert.equal(await page.evaluate(() => Object.hasOwn(Node.prototype, "traverseNextTextNode")), false);
	await page.locator(".library .session-action[aria-current=true]").waitFor();
	assert.equal(await page.getByRole("button", { name: /固定会话浏览器/ }).count(), 0);

	// 顶部标签与数字快捷键顺序一致，切换文件和统计时不应重置当前活动
	const views = ["对话", "事件", "文件", "统计"];
	assert.deepEqual(await page.getByRole("tablist", { name: "分析视图" }).getByRole("tab").allInnerTexts(), views);
	for (const index of [1, 2, 3, 0]) {
		await page.keyboard.press("Alt+" + (index + 1));
		await page.getByRole("tab", { name: views[index]!, exact: true, selected: true }).waitFor();
	}

	// 对话和事件使用同一条用户消息，回到树根后再检查各级参考线
	await tab("事件").click();
	await button("切换到层级视图").click();
	await entity("ask").and(page.locator('[aria-selected="true"]')).waitFor();
	assert.match(await entity("ask").innerText(), /关卡编辑器在负坐标区域/);
	await page.locator("#events").press("Home");

	// 三个叶节点分别是用户消息、权限申请和读取工具，首个图标不会误取父节点的折叠箭头
	const kinds = ["ask", "write", "read"];
	const shapes = await Promise.all(kinds.map(id => glyph(entity(id))));
	assert.equal(new Set(shapes).size, kinds.length);
	for (const id of kinds) assert.equal((await entity(id).boundingBox())?.height, 24);

	// 悬停审查节点或它的叶子时只标出审查分支，移开后恢复选中的根节点
	await checkGuide("grid", "done");
	const triangle = (await entity("review").locator(".fold svg").boundingBox())!;
	assert.ok(triangle.x > (await guide.boundingBox())!.x + 1);
	for (const id of ["review", "read"]) {
		await entity(id).hover();
		await checkGuide("review", "find");
		await page.getByLabel("筛选活动").hover();
		await checkGuide("grid", "done");
	}
	assert.equal(await entity("grid").getAttribute("aria-selected"), "true");

	// 选中子项后折叠，选择应留在可见的父节点，键盘导航也应恢复对应分支
	await entity("read").click();
	await page.getByLabel("筛选活动").hover();
	await checkGuide("review", "find");
	await entity("review").getByRole("button", { name: "折叠" }).click();
	await entity("read").waitFor({ state: "detached" });
	assert.equal(await entity("review").getAttribute("aria-selected"), "true");
	await checkGuide("grid", "done");
	await entity("review").getByRole("button", { name: "展开" }).click();
	await entity("read").waitFor();
	await checkGuide("review", "find");
	await page.locator("#events").press("Home");
	await checkGuide("grid", "done");

	// 键盘仍可在列表和画布间转移焦点，容器外框不应遮挡内容或改变绘图区高度
	assert.equal(await page.locator("#events:focus-visible").evaluate(el => getComputedStyle(el).outlineStyle), "none");
	const height = await canvas.evaluate(el => el.clientHeight);
	await canvas.focus();
	assert.ok(await canvas.evaluate(el => el.matches(":focus-visible")));
	assert.equal(await canvas.evaluate(el => el.clientHeight), height);

	// 折叠根节点后没有可标出的父组
	await entity("grid").getByRole("button", { name: "折叠" }).click();
	await entity("ask").waitFor({ state: "detached" });
	assert.equal(await guide.count(), 0);
	await entity("grid").getByRole("button", { name: "展开" }).click();
	await entity("ask").waitFor();
	await checkGuide("grid", "done");
	assert.notEqual(await glyph(button("聚焦当前对象")), await glyph(button("返回全局")));
	await checkToggle("标记当前活动", "标记当前活动");

	// 在紧邻的时间轴图标之间移动一次指针，提示应直接切换到当前按钮
	for (const label of ["聚焦当前对象", "返回全局"]) {
		await button(label).hover();
		await page.getByRole("tooltip").filter({ hasText: label }).waitFor();
	}

	// 使用实际屏幕等效的 CSS 视口，核对虚拟列表可读行数
	await page.setViewportSize({ width: 1093, height: 614 });
	await page.waitForFunction(() => {
		const area = document.getElementById("events")!.getBoundingClientRect();
		return Array.from(document.querySelectorAll('[role="treeitem"]')).filter(node => {
			const r = node.getBoundingClientRect();
			return r.top >= area.top - 1 && r.bottom <= area.bottom + 1;
		}).length >= 10;
	});
	await page.setViewportSize({ width: 1366, height: 768 });

	const original = await canvas.screenshot();
	await button("放大").click();
	assert.ok(!original.equals(await canvas.screenshot()));
	await button("返回全局").click();

	// 复测与检查命令重叠，占用两个等高层，主分隔线从标题左端延伸至画布右端
	const track = frame.getByRole("button", { name: "测试命令" });
	const row = track.locator("..");
	const box = (await canvas.boundingBox())!;
	const label = (await track.boundingBox())!;
	const grid = (await row.boundingBox())!;
	assert.equal(grid.x, label.x);
	assert.ok(grid.x + grid.width >= box.x + box.width - 1);
	assert.equal(grid.height, label.height * 2);
	assert.ok(await row.evaluate(el => {
		const style = getComputedStyle(el);
		return style.boxShadow !== "none" && style.backgroundImage !== "none";
	}));

	/** 读取整条轨道的实际底色，避免限定主题色值 */
	const background = () => row.evaluate(el => getComputedStyle(el).backgroundColor);
	const rest = await background();
	await track.hover();
	const hovered = await background();
	assert.notEqual(hovered, rest);

	// 移出子页后还原底色，从画布第二层移入时整行应再次高亮
	await page.mouse.move(box.x, box.y - 2);
	assert.equal(await background(), rest);
	await page.mouse.move(box.x + box.width * .2, grid.y + label.height * 1.5);
	assert.equal(await background(), hovered);

	// 折叠后只占一层，从表格定位第二层应自动恢复轨道
	await track.click();
	assert.equal(await track.getAttribute("aria-expanded"), "false");
	assert.equal((await row.boundingBox())!.height, label.height);
	await entity("lint").click();
	await detail.getByText(/No errors/).first().waitFor();
	assert.equal(await track.getAttribute("aria-expanded"), "true");
	assert.equal((await row.boundingBox())!.height, grid.height);

	// 用户再次收起当前轨道后，重复点击已选中的活动也应重新定位
	await track.click();
	assert.equal(await track.getAttribute("aria-expanded"), "false");
	await entity("lint").click();
	await frame.getByRole("button", { name: "测试命令", expanded: true }).waitFor();

	// 首次失败占用完整时长的 13% 至 29%，按标题中心定位画布中的第一层
	const failure = { x: box.width * .2, y: label.y - box.y + label.height / 2 };
	await canvas.click({ position: failure });
	await detail.getByText(/Expected -2/).first().waitFor();
	assert.equal(await entity("first").getAttribute("aria-selected"), "true");
	await canvas.press("Control+f");
	await page.waitForFunction(() => document.activeElement?.id === "query");

	// 以失败活动内部为缩放中心，使起始定位线在滚轮缩放前后都留在视窗中
	const cursor = frame.locator("#overlays .current");
	const left = await cursor.evaluate(n => n.getBoundingClientRect().left);
	await canvas.hover({ position: failure });
	await page.keyboard.down("Control");
	await page.mouse.wheel(0, -80);
	await page.keyboard.up("Control");
	const chartFrame = page.frames().find(f => f.url().endsWith("/flame/index.html"))!;

	/**
	 * 等待失败命令的定位线随视窗缩放移动，允许恢复时出现亚像素偏差
	 * @param full 是否应恢复到全局位置
	 */
	const waitForMarker = (full: boolean) => chartFrame.waitForFunction(({ x, full }) => {
		const marker = document.querySelector("#overlays .current");
		if (!marker) return false;
		const delta = Math.abs(marker.getBoundingClientRect().left - x);
		return full ? delta < 1 : delta > 1;
	}, { x: left, full });
	await waitForMarker(false);
	await button("返回全局").click();
	await waitForMarker(true);

	// 聚焦失败命令时应放大其所在区间，返回全局后仍定位同一活动
	await button("聚焦当前对象").click();
	await waitForMarker(false);
	await button("返回全局").click();
	await waitForMarker(true);
	assert.equal(await entity("first").getAttribute("aria-selected"), "true");

	// 时间轴中的框选限制分析范围，缩放和恢复全局不应悄悄清除范围
	await page.mouse.move(box.x + box.width * .15, box.y + failure.y);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .46, box.y + failure.y, { steps: 8 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await button("清除分析区间").waitFor();
	await button("放大").click();
	await button("返回全局").click();
	await button("清除分析区间").click();

	// 同一时间只显示一个工具菜单，Esc 关闭后焦点返回对应触发器
	await button("管理轨道").click();
	await button("自定义列").click();
	assert.equal(await page.locator(".popup").count(), 1);
	await page.keyboard.press("Escape");
	await page.locator(".popup").waitFor({ state: "detached" });

	// Radix 在浮层卸载后的下一次调度才归还焦点，等待触发按钮实际获得焦点
	await button("自定义列").and(page.locator(":focus")).waitFor();

	// 从列选择器启用序号，核对升降序和切回层级后的活动身份
	const flatIcon = await glyph(button("切换到逐条时序"));
	await button("自定义列").click();
	await page.getByRole("checkbox", { name: "序号", exact: true }).click();
	await page.keyboard.press("Escape");
	await button("序号").click();
	await button("序号，升序").click();
	assert.equal(await page.locator('#events [data-column="sequence"]').first().textContent(), "16");
	assert.equal(await guide.count(), 0);
	assert.notEqual(await glyph(button("切换到层级视图")), flatIcon);
	await button("切换到层级视图").click();
	assert.equal(await entity("first").getAttribute("aria-selected"), "true");
	await button("自定义列").click();
	await page.getByRole("checkbox", { name: "序号", exact: true }).click();
	await page.keyboard.press("Escape");

	await button("下一项异常").click();
	await detail.getByText(/Expected -2/).first().waitFor();
	await button("设为比较基准").click();
	await tab("证据").click();
	await detail.getByText(/demo\.log/).first().waitFor({ state: "attached" });
	await tab("状态").click();
	await page.getByRole("radio", { name: "事件前", exact: true }).click();
	await tab("证据").click();

	// 搜索命中必须来自真实查询，并在切换选择后保留比较基准
	await page.keyboard.press("Control+f");
	const query = page.getByLabel("筛选活动");
	await query.fill("type:command");
	await entity("ask").waitFor({ state: "detached" });
	await checkGuide("grid", "lint");
	await button("仅看异常").click();
	await entity("second").waitFor({ state: "detached" });

	// 筛选后只剩第一条命令，连接线应当在此收尾
	await checkGuide("grid", "first");
	assert.equal(await query.inputValue(), "type:command");
	await button("仅看异常").click();
	await entity("second").waitFor();
	await query.fill("type:command status:success stage:回归");
	await entity("first").waitFor({ state: "detached" });
	await entity("second").click();
	await detail.getByText(/6 passed/).first().waitFor();
	await button("查看比较").click();
	await detail.getByText(/-570 ms/).first().waitFor();
	await detail.locator(".patch-view .diff").first().waitFor();
	await button("返回证据").click();
	await button("最大化检查器").click();
	await page.locator(".workspace.maximized").waitFor();
	assert.equal((await page.locator(".inspector").boundingBox())!.x, (await page.locator(".activity-bar").boundingBox())!.width);
	await button("插件").click();
	await page.locator(".plugin-panel").waitFor();
	await button("会话").click();
	await button("最大化检查器").click();
	await page.keyboard.press("Control+f");
	await page.waitForFunction(() => document.activeElement?.id === "query");
	await button("最大化检查器").waitFor();
	await tab("详情").click();
	await detail.getByText(/6 passed/).first().waitFor();
	await button("清除基准").click();
	await button("清除筛选").click();
	await tab("对话").click();

	// 定位到执行段时用户提问可能已吸顶，单独核实列表中的原文
	await conversation.getByRole("listitem").getByText(/关卡编辑器在负坐标区域/).waitFor();
	assert.equal(await guide.count(), 0);

	// 已选命令所在执行段自动展开，权限和工具在两个视图仍沿用相同的类别图标
	await entity("second").and(page.locator('[aria-current="true"]')).waitFor();
	assert.deepEqual(await Promise.all(kinds.slice(1).map(id => glyph(entity(id)))), shapes.slice(1));
	await tab("文件").click();
	await page.locator("#events").getByText(/Math\.floor/).first().waitFor();
	const path = page.getByLabel("筛选路径");
	await path.fill("no-such-file.ts");
	await page.getByText("没有匹配的文件").waitFor();
	assert.equal(await page.locator("#events").getByText(/Math\.floor/).count(), 0);
	await path.fill("");
	await page.getByRole("radio", { name: "修改前", exact: true }).click();
	await page.locator("#events").getByText(/Math\.trunc/).first().waitFor();
	await tab("统计").click();
	await page.getByText("区间并集", { exact: true }).waitFor();

	// 命令与图标共用插件面板，重复执行命令时保持展开，按一次 Esc 收起
	await page.keyboard.press("Control+k");
	const command = page.getByPlaceholder("搜索命令、会话、活动和文件");
	await command.fill("插件管理");
	await command.press("Enter");
	await page.locator(".plugins summary:focus").waitFor();
	await page.keyboard.press("Control+k");
	await command.fill("插件管理");
	await command.press("Enter");
	await page.locator(".plugins summary:focus").waitFor();
	assert.equal(await page.getByRole("dialog", { name: "插件管理" }).count(), 0);
	assert.equal(await page.locator(".plugin-panel").count(), 1);
	await page.keyboard.press("Escape");
	await page.locator(".plugin-panel").waitFor({ state: "detached" });
	await button("会话").click();
	await button("设置").click();
	await page.getByRole("menuitem", { name: "切换主题" }).click();
	await page.locator(".shell.light").waitFor();

	// 旧版保存的未固定状态不能覆盖默认展开，主题等其他偏好仍应生效
	await button("关闭会话浏览器").click();
	await page.locator(".library").waitFor({ state: "detached" });
	await page.evaluate(() => {
		const layout = JSON.parse(localStorage.getItem("ai.layout")!);
		localStorage.setItem("ai.layout", JSON.stringify({ ...layout, pinned: false }));
	});
	await page.reload();
	await page.locator(".shell.light").waitFor();
	await page.getByText("区间并集", { exact: true }).waitFor();
	await page.locator(".library").waitFor();

	// 手动关闭后可从快捷键回到搜索框，折叠项目不影响会话计数和当前视图
	await button("关闭会话浏览器").click();
	await page.keyboard.press("Control+p");
	await page.locator("#findSession:focus").waitFor();
	await tab("事件").click();
	await button("切换到层级视图").click();
	await page.locator(".folder").first().click();
	assert.equal(await page.locator(".session").count(), 0);
	assert.equal(await page.locator(".library-head small").textContent(), "1");
	await button("插件").click();
	await page.keyboard.press("Control+p");
	await page.locator("#findSession:focus").waitFor();
	assert.equal(await page.locator(".folder").first().getAttribute("aria-expanded"), "false");
	await page.locator(".folder").first().click();
	await page.locator(".session").first().waitFor();
	await page.locator(".session").first().hover();
	await checkToggle("置顶", "取消置顶");
	await button("关闭会话浏览器").click();
	await button("收起时间轴").click();
	await page.waitForFunction(() => document.querySelector("#overview")!.clientHeight <= 33);

	// 重置操作必须同步已经折叠的面板，同时保留当前浅色主题
	await button("设置").click();
	await page.getByRole("menuitem", { name: "重置布局" }).click();
	await page.waitForFunction(() => document.querySelector("#overview")!.clientHeight > 200);
	await page.locator(".library").waitFor();
	await page.locator(".shell.light").waitFor();
	await tab("顺序轴").click();
	await frame.getByText("测试命令", { exact: true }).first().waitFor();

	// 窄屏浏览时方向键只改变选择，显式打开检查器后 Esc 返回事件树
	await page.setViewportSize({ width: 390, height: 844 });
	const tree = page.getByRole("tree", { name: "事件列表" });
	await tree.press("Home");
	await tree.press("ArrowDown");
	assert.equal(await page.locator(".drawer").count(), 0);
	await tree.press("Enter");
	await page.getByRole("dialog", { name: "检查器", exact: true }).waitFor();
	await page.keyboard.press("Escape");
	await page.waitForFunction(() => document.activeElement?.id === "events");
	await button("会话").click();
	await button("更多筛选").click();
	await page.getByRole("dialog", { name: "更多筛选", exact: true }).waitFor();
	await page.keyboard.press("Escape");

	// 等待筛选浮层把焦点还给触发按钮，确保第二次 Esc 交给外层会话浏览器
	await button("更多筛选").and(page.locator(":focus")).waitFor();
	assert.equal(await page.getByRole("tooltip", { name: "更多筛选" }).count(), 0);
	await page.getByRole("dialog", { name: "会话浏览器", exact: true }).waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".drawer").waitFor({ state: "detached" });
	await button("会话").and(page.locator(":focus")).waitFor();
	await button("收起时间轴").click();
	await page.setViewportSize({ width: 1920, height: 1080 });
	await button("展开时间轴").click();
	await detail.locator("h2").waitFor();
	assert.ok(await page.locator(".event [data-column=start]").first().evaluate(el => el.scrollWidth <= el.clientWidth));

	// 原地点被新内容占用时，旧链接应提示失效，禁止按同一行号误选
	const hash = new URLSearchParams(new URL(page.url()).hash.slice(1));
	assert.ok(hash.get("anchor"));
	hash.set("anchor", "replaced");
	await page.goto(url + "#" + hash);
	await page.getByText(/定位失效，原对象已变化或不存在/).waitFor();
	assert.deepEqual(errors, []);
});

test("时间轴和顺序轴同步滚动轨道、平移和指针缩放，保留独立的分析区间", { timeout: 45_000 }, async t => {
	const url = await startWorkbench(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	// 演示样本切换到顺序轴时重叠层减少，固定较小高度确保两种时钟下都有离屏轨道
	await page.addInitScript(() => localStorage.setItem("ai.layout", JSON.stringify({ height: 150 })));
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const labels = frame.locator("aside section");
	const bar = frame.getByRole("scrollbar", { name: "水平平移" });
	const thumb = bar.locator("span");
	const range = page.getByRole("button", { name: "清除分析区间" });
	const clocks = page.getByRole("tablist", { name: "时钟域" });
	const fit = page.getByRole("button", { name: "返回全局" });
	await canvas.waitFor();
	const chart = page.frames().find(f => f.url().endsWith("/flame/index.html"))!;

	/** 读取滑块相对可移动距离的百分比，便于核对不同画布宽度下的视窗起点 */
	const position = async () => Number(await bar.getAttribute("aria-valuenow"));

	/** 同时记录框选端点、命中数和异常数，区间移出视窗后仍须保留分析结果 */
	const analysis = async () => [await range.innerText(), await page.locator(".match-count").innerText(), await page.locator(".exceptions").innerText()];
	for (const sequence of [false, true]) {
		if (sequence) {
			// 用方向键切换页签后，上一轮保留的局部视窗和框选都应重置
			await clocks.getByRole("tab", { name: "时间轴", selected: true }).press("ArrowRight");
			await range.waitFor({ state: "detached" });
			await frame.getByText("测试命令", { exact: true }).and(frame.locator("span")).waitFor();
		}
		const active = clocks.getByRole("tab", { name: sequence ? "顺序轴" : "时间轴", selected: true });
		await active.waitFor();
		await frame.locator('#scrollbar[aria-disabled="true"]').waitFor();

		// my-agent 只上报输出，两种时钟都应直接显示输出轨，省去不可用的切换操作
		await labels.locator('[data-visual="output"]').getByText("输出 Token", { exact: true }).waitFor();
		assert.equal(await labels.locator('[data-visual="input"], [data-visual="output"] select').count(), 0);

		const box = (await canvas.boundingBox())!;
		const track = (await bar.boundingBox())!;
		assert.ok(Math.abs(track.width - box.width) < 1 && track.y >= box.y + box.height - 1);
		assert.equal((await thumb.boundingBox())!.width, track.width);

		// 滚到底部后点击末轨，时间轴是第 6930 毫秒的权限记录，顺序轴是第 15 项的输出计量
		const top = await labels.evaluate(el => el.getBoundingClientRect().y);
		await canvas.hover();
		await page.mouse.wheel(0, 5000);
		await chart.waitForFunction(() => document.querySelector("aside section")!.getBoundingClientRect().bottom <= document.querySelector("#scrollbar")!.getBoundingClientRect().top);
		const last = (await frame.getByText(sequence ? "输出 Token" : "权限", { exact: true }).boundingBox())!;
		assert.ok(last.y + last.height <= track.y && last.y >= box.y);
		assert.equal((await thumb.boundingBox())!.width, track.width);
		await page.mouse.move(box.x + box.width * (sequence ? 14 / 15 : 6930 / 14320), last.y + last.height / 2);
		await page.locator(".chart-hint").filter({ hasText: sequence ? "汇总验证结果" : "允许修改工作区" }).waitFor();
		await page.mouse.down();
		await page.mouse.up();
		await page.locator(sequence ? '[data-entity="summarize"][aria-selected=true]' : '[data-entity="write"][aria-selected=true]').waitFor();

		// 轨道名称也能滚回第一层，普通滚动不应改变倍率
		await page.mouse.move(last.x + 10, last.y + last.height / 2);
		await page.mouse.wheel(0, -5000);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y === y, top);
		assert.equal((await thumb.boundingBox())!.width, track.width);

		// 时间轴的输出柱在指令下方，按模型开始时刻定位，避免把整段模型耗时当成输出
		if (!sequence) {
			const output = (await frame.getByText("输出 Token", { exact: true }).boundingBox())!;
			const x = box.x + box.width * 12200 / 14320, y = output.y + output.height / 2;
			await page.mouse.move(x, y);
			await page.locator(".chart-hint").filter({ hasText: "汇总验证结果" }).waitFor();
			await page.mouse.click(x, y);
			await page.locator('[data-entity="summarize"][aria-selected=true]').waitFor();
		}

		// 按起点落入半开窗口计数，时间轴起点早于失败命令，顺序轴右端 #10 不计
		const y = box.y + 38;
		await page.mouse.move(box.x + box.width * (sequence ? .15 : .12), y);
		await page.keyboard.down("Shift");
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * .6, y, { steps: 6 });
		await page.mouse.up();
		await page.keyboard.up("Shift");
		const before = await analysis();
		if (sequence) assert.deepEqual(before, ["#3 – #10", "7", "异常 1"]);
		else assert.deepEqual(before.slice(1), ["9", "异常 1"]);

		// 以偏离中心的指针缩放，指针下的原坐标应在滑块中保持同一相对位置
		const anchor = box.x + box.width * .32;
		await page.mouse.move(anchor, y);
		await page.keyboard.down("Control");
		await page.mouse.wheel(0, -180);
		await page.keyboard.up("Control");
		await frame.locator('#scrollbar[aria-disabled="false"]').waitFor();
		const zoom = (await thumb.boundingBox())!;
		assert.ok(zoom.width < track.width && Math.abs(zoom.x + zoom.width * .32 - anchor) < 2);
		const origin = await position();

		// 横向只显示局部时，纵向滚动仍保留视窗起点和跨度
		await page.mouse.wheel(0, 120);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y < y, top);
		assert.equal(await position(), origin);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		await page.mouse.wheel(0, -5000);
		await chart.waitForFunction(y => document.querySelector("aside section")!.getBoundingClientRect().y === y, top);

		// Shift 滚轮、触控板横滑及普通侧拖只移动视窗，保留原选中项
		await page.keyboard.down("Shift");
		await page.mouse.wheel(0, 100);
		await page.keyboard.up("Shift");
		await chart.waitForFunction(x => Number(document.querySelector("#scrollbar")!.getAttribute("aria-valuenow")) > x, origin);
		await page.mouse.wheel(-80, 0);
		await chart.waitForFunction(x => Number(document.querySelector("#scrollbar")!.getAttribute("aria-valuenow")) < x, origin);
		const shifted = await position();
		await page.mouse.down();
		await page.mouse.move(anchor - 60, y, { steps: 5 });
		await page.mouse.up();
		assert.ok(await position() > shifted);
		assert.equal(await labels.evaluate(el => el.getBoundingClientRect().y), top);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("entity"), "summarize");

		// 将滑块拖至右端，反向移动少量距离后应立即离开端点，继续拖至左端
		await thumb.hover();
		await page.mouse.down();
		await page.mouse.move(track.x + track.width - 1, track.y + 4, { steps: 4 });
		assert.equal(await position(), 100);
		await page.mouse.move(track.x + track.width - 6, track.y + 4);
		assert.ok(await position() < 100);
		await page.mouse.move(track.x + 1, track.y + 4, { steps: 4 });
		await page.mouse.up();
		assert.equal(await position(), 0);
		assert.equal((await thumb.boundingBox())!.width, zoom.width);
		assert.deepEqual(await analysis(), before);
		await fit.click();
		assert.deepEqual(await analysis(), before);
		assert.equal((await thumb.boundingBox())!.width, track.width);
		await page.getByRole("button", { name: "放大", exact: true }).click();

		// 重复点击当前页签应保留缩放和分析区间
		await active.click();
		assert.ok((await thumb.boundingBox())!.width < track.width);
		assert.deepEqual(await analysis(), before);
	}

	// 窄屏下同时显示框选区间和工具栏时，两个轴页签仍应完整可见
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator(".library").waitFor({ state: "detached" });
	assert.ok(await clocks.evaluate(el => el.scrollWidth <= el.clientWidth));
	await page.setViewportSize({ width: 1366, height: 768 });
	await page.locator(".library").waitFor();

	// 清除分析区间只解除范围限制，搜索词与异常开关仍由各自的控件维护
	await page.locator("#query").fill("type:command");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	const exceptions = page.getByRole("button", { name: "仅看异常" });
	await exceptions.click();
	await range.click();
	assert.equal(await page.locator("#query").inputValue(), "type:command");
	assert.equal(await exceptions.getAttribute("aria-pressed"), "true");

	// 让所有轨道同时可见，普通滚轮仍不缩放，收起侧栏只改变像素宽度
	const span = (await thumb.boundingBox())!.width / (await bar.boundingBox())!.width;
	const origin = await position();
	await page.setViewportSize({ width: 1600, height: 1080 });
	await page.getByRole("separator", { name: "调整时间轴高度" }).dblclick();
	await chart.waitForFunction(() => document.querySelector("aside section")!.getBoundingClientRect().bottom < document.querySelector("#scrollbar")!.getBoundingClientRect().top);
	const wide = (await bar.boundingBox())!.width;
	await canvas.hover();
	await page.mouse.wheel(0, 120);
	await page.locator("#show-nav").click();

	// 展开轨道和收起侧栏可能连续改变宽度，等最后一次绘制同步滚动条后再比较缩放比例
	await page.locator(".library").waitFor({ state: "detached" });
	await chart.waitForFunction(width => {
		const track = document.querySelector("#scrollbar")!.getBoundingClientRect().width;
		return track > width && Math.abs(track - document.querySelector("#chart")!.getBoundingClientRect().width) < 1;
	}, wide);
	assert.equal(await position(), origin);
	assert.ok(Math.abs((await thumb.boundingBox())!.width / (await canvas.boundingBox())!.width - span) < .001);

	// 顺序轴首尾均可从事件表定位，键盘移开后再次点击同一活动应恢复到末端
	await exceptions.click();
	await page.locator("#query").fill("");
	await page.locator(".match-count").filter({ hasText: /^16$/ }).waitFor();
	await page.locator('#events [data-entity="grid"]').click();
	assert.equal(await position(), 0);
	const end = page.locator('#events [data-entity="done"]');
	await end.click();
	assert.equal(await position(), 100);
	await bar.press("Home");
	assert.equal(await position(), 0);
	await end.click();
	assert.equal(await position(), 100);
	assert.deepEqual(errors, []);
});

test("关闭更新提示后仅提醒新版本，检查失败和快照失效单独提示", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN" });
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
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN" });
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
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1280 } });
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
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 844 } });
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

test("会话目录按产品筛选，切换会话和查看宿主关联时保留桌面列表", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-library-"));
	const cwd = "D:\\demo";
	const codex = "019b6000-1111-7000-8000-000000000001";
	const sessionId = "123e4567-e89b-42d3-a456-426614174000";
	const copilot = "123e4567-e89b-42d3-a456-426614174001";

	/**
	 * 按各插件实际扫描的目录结构写入合成日志
	 * @param path 相对于合成目录根的日志路径
	 * @param rows 按发生顺序排列的 JSON 记录或宿主协议行
	 */
	function write(path: string, rows: unknown[]) {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, rows.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n");
	}

	// 同一项目中保留三种来源，Codex 未报告客户端，Copilot 明确由 VS Code 迁移
	write("codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-" + codex + ".jsonl", [
		{ ordinal: 0, type: "session_meta", payload: { id: codex, cwd } }
	]);
	write("copilot/session-state/" + copilot + "/events.jsonl", [
		{ id: "start", type: "session.start", timestamp: "2026-01-02T03:04:05Z",
			data: { sessionId: copilot, producer: "vscode-copilot-migration", context: { cwd } } },
		{ id: "rename", type: "session.title_changed", timestamp: "2026-01-02T03:04:06Z", data: { title: "demo 标题变更" } }
	]);

	// 用 UED 创建记录核验 Claude 会话的客户端，用相同工具标识关联两侧的读取操作
	write("claude/projects/D--demo/" + sessionId + ".jsonl", [
		{ sessionId, type: "queue-operation", operation: "enqueue", timestamp: "2026-01-02T03:04:01Z" },
		{ sessionId, type: "queue-operation", operation: "dequeue", timestamp: "2026-01-02T03:04:02Z" },
		{ sessionId, type: "user", uuid: "user", cwd, message: { content: "检查配置" } },
		{ sessionId, type: "assistant", uuid: "answer", message: { id: "msg", content: [{ type: "tool_use", id: "read", name: "Read", input: {} }] } }
	]);
	const header = "[10:01:01] [info] [renderer:1] [claude-code#test] ";
	const session = JSON.stringify({ sessionId });
	write("ued/logs/20260102T100101/window-1/acpProtocol.log", [
		header + "→ Request 'session/new' (1) params={}",
		header + "← Response 'session/new' (1) result=" + session,
		header + "→ Request 'session/prompt' (2) params=" + session,
		header + "← Notification 'session/update' params=" + JSON.stringify({ sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: "read", status: "completed", title: "宿主读取配置" } }),
		header + "← Response 'session/prompt' (2) result=" + JSON.stringify({ stopReason: "end_turn" })
	]);

	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const library = page.locator(".library");
	const rows = library.locator(".session");
	const quick = library.locator(".agent-filters button");
	const selected = library.locator(".agent-filters button[aria-pressed=true]");
	const search = library.getByRole("searchbox");
	await page.goto(url);

	// 等全部来源完成发现，核对项目只统计原生会话
	await rows.nth(2).waitFor();
	await rows.locator(".client-badge").filter({ hasText: "UED" }).waitFor();
	assert.equal(await library.locator(".folder small").textContent(), "3");
	assert.equal(await library.getByRole("button", { name: "UED 诊断" }).count(), 0);
	assert.deepEqual((await rows.locator(".agent-badge").allTextContents()).sort(), ["Claude Code", "Codex", "GitHub Copilot"]);
	assert.deepEqual((await rows.locator(".client-badge").allTextContents()).sort(), ["UED", "VS Code"]);
	assert.deepEqual(await quick.allTextContents(), ["Codex", "Claude", "Copilot"]);

	/** 核对桌面和抽屉里的快捷按钮组与搜索框两侧对齐，不占用右侧漏斗的宽度 */
	async function checkFilterWidth() {
		const input = (await library.locator(".filter-box .input").boundingBox())!;
		const buttons = (await library.locator(".agent-filters").boundingBox())!;
		assert.deepEqual([buttons.x, buttons.width], [input.x, input.width]);
	}
	await checkFilterWidth();

	/**
	 * 按插件标识对齐按钮和徽标，避免会话更新时间影响图标和产品色的比对
	 * @param items 三个产品的快捷按钮或会话徽标
	 */
	const products = (items: Locator) => items.evaluateAll(nodes => nodes.map(node => ({
		id: node.getAttribute("data-plugin")!, icon: node.querySelector("svg")!.innerHTML, color: getComputedStyle(node).color
	})).sort((a, b) => a.id.localeCompare(b.id)));

	// 默认状态下每个产品都有独立的图标和颜色，按钮与对应徽标保持一致
	const badges = await products(rows.locator(".agent-badge"));
	assert.equal(new Set(badges.map(item => item.icon)).size, 3);
	assert.equal(new Set(badges.map(item => item.color)).size, 3);
	assert.deepEqual(await products(quick), badges);

	// 拦住旧会话的工具详情，等新会话显示首项后才返回，避免依赖固定延时制造竞态
	const canvas = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	await rows.filter({ hasText: "Claude Code" }).locator(".session-action").click();
	const conversation = page.getByRole("list", { name: "对话内容" });
	await conversation.getByText(/检查配置/).first().waitFor();

	// 同类队列操作在收起时即可区分，从中文名称定位后仍能核对同一份原始证据
	await conversation.locator(".process-toggle").filter({ hasText: "输入入队、输入出队" }).waitFor();
	await page.keyboard.press("Control+k");
	await page.getByPlaceholder("搜索命令、会话、活动和文件").fill("输入出队");
	await page.locator(".commands [cmdk-item]").filter({ hasText: "queue-operation" }).click();
	await conversation.locator('.process-activity[aria-current=true]').filter({ hasText: "输入出队" }).waitFor();
	await page.locator("#detail").getByText("原始操作", { exact: true }).waitFor();
	await page.locator("#detail").getByText("dequeue", { exact: true }).waitFor();
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await page.locator("#detail .proof-address").filter({ hasText: /\.jsonl:2\b/ }).waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	const read = page.getByRole("treeitem").filter({ hasText: "Read" });
	const toolId = await read.getAttribute("data-entity");
	assert.ok(toolId);
	const newTitle = page.locator("#detail h2").filter({ hasText: /^session\.start会话开始$/ });

	// 只延后一次真实响应的交付，不拦截新会话里并发加载的时间轴模块
	await page.evaluate(id => {
		const original = window.fetch;
		window.fetch = async (input, options) => {
			const url = new URL(input instanceof Request ? input.url : input, location.href);
			const response = original.call(window, input, options);
			if (url.pathname !== "/api/inspect" || url.searchParams.get("entity") !== id) return response;
			window.fetch = original;

			// 即使旧请求已经完成网络读取，迟到的正文也不能覆盖下一次选择
			const body = await (await response).text();
			const state = document.documentElement.dataset;
			state.oldDetail = "waiting";
			await new Promise<void>(resolve => document.addEventListener("release-detail", () => resolve(), { once: true }));
			state.oldDetail = options?.signal?.aborted ? "aborted" : "active";
			return new Response(body);
		};
	}, toolId);
	await read.click();
	await page.waitForFunction(() => document.documentElement.dataset.oldDetail === "waiting");

	// 放大多条活动的时间轴，切换会话会重置视窗，旧图表此时仍有待取消的重绘帧
	await canvas.waitFor();
	await page.getByRole("button", { name: "放大", exact: true }).click();
	await rows.filter({ hasText: "GitHub Copilot" }).locator(".session-action").click();

	// 旧详情请求应被取消，旧时间轴销毁后目录、目标事件、详情和新画布都应可用
	await newTitle.waitFor();
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await page.getByRole("treeitem").filter({ hasText: "会话开始" }).waitFor();
	await page.evaluate(() => document.dispatchEvent(new Event("release-detail")));
	assert.equal(await page.evaluate(() => document.documentElement.dataset.oldDetail), "aborted");
	await canvas.waitFor();
	assert.ok(await newTitle.isVisible());
	await page.getByRole("treeitem").filter({ hasText: "session.title_changed" }).click();
	await page.locator("#detail h2").filter({ hasText: "会话标题变更" }).waitFor();
	await page.locator("#detail .context-preview").filter({ hasText: "demo 标题变更" }).waitFor();
	assert.deepEqual(errors, []);
	assert.ok(await library.isVisible());

	// 从快捷键重新打开目录后，切换会话仍保留列表和搜索词
	await library.getByRole("button", { name: "关闭会话浏览器" }).click();
	await page.keyboard.press("Control+p");
	await search.fill("demo");
	await quick.filter({ hasText: "Codex" }).click();
	await rows.locator(".session-action").click();
	await page.locator('#events [data-entity="' + codex + '"]').waitFor();
	assert.equal(await rows.locator(".client-badge").count(), 0);

	// 点击左侧文字只收起已展开的选项，不打开下拉框或关闭整个筛选面板
	const more = library.getByRole("button", { name: "更多筛选" });
	await more.click();
	const filters = page.getByRole("dialog", { name: "更多筛选" });
	const client = filters.getByRole("combobox", { name: "客户端" });
	await client.click();
	assert.ok(await client.evaluate(node => node.matches(":open")));
	for (const name of ["客户端", "Agent", "项目", "时间", "状态"]) {
		await filters.getByText(name, { exact: true }).click();
		assert.equal(await filters.locator("select:open").count(), 0);
	}
	assert.ok(await filters.isVisible());
	assert.equal(await client.inputValue(), "");

	// 快捷按钮与下拉菜单双向同步，选中按钮不再通过内阴影绘制底部高亮线
	const agent = filters.getByRole("combobox", { name: "Agent", exact: true });
	assert.equal(await agent.inputValue(), "codex");
	await agent.selectOption("claude");
	await client.selectOption("UED");
	await page.keyboard.press("Escape");
	await more.and(page.locator(":focus")).waitFor();
	assert.deepEqual(await selected.allTextContents(), ["Claude"]);
	assert.equal(await selected.evaluate(node => getComputedStyle(node).boxShadow), "none");

	// 改选 Copilot 仍受客户端限制，再次点击只清除产品条件
	const copilotButton = quick.filter({ hasText: "Copilot" });
	await copilotButton.click();
	await library.getByText("没有匹配的会话").waitFor();
	await copilotButton.click();
	assert.equal(await selected.count(), 0);
	assert.deepEqual(await rows.locator(".agent-badge").allTextContents(), ["Claude Code"]);
	assert.equal(await search.inputValue(), "demo");

	// 从搜索框切换到 Claude，沿关联跳入宿主后，目录仍展示原生会话
	await search.click();
	await search.press("Enter");
	await rows.locator('.session-action[aria-current=true]').waitFor();
	await conversation.getByText(/检查配置/).first().waitFor();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await page.getByRole("treeitem").filter({ hasText: "Read" }).click();
	await page.getByRole("tab", { name: "关联" }).click();
	await page.locator("#detail .relation").filter({ hasText: "宿主读取配置" }).click();
	await page.locator("#events").getByText("宿主读取配置").waitFor();
	assert.equal(await search.inputValue(), "demo");
	assert.deepEqual(await rows.locator(".agent-badge").allTextContents(), ["Claude Code"]);

	// 从插件面板返回时仍保留原生会话的搜索和筛选，不能根据当前 UED 记录进入已移除的分类浏览
	const beforePanel = page.url();
	await page.getByRole("button", { name: "插件", exact: true }).click();
	await page.locator(".plugin-panel").waitFor();
	await page.keyboard.press("Control+p");
	await search.and(page.locator(":focus")).waitFor();
	assert.equal(page.url(), beforePanel);
	assert.equal(await search.inputValue(), "demo");
	assert.deepEqual(await rows.locator(".agent-badge").allTextContents(), ["Claude Code"]);
	await library.getByRole("button", { name: "关闭会话浏览器" }).click();
	await page.keyboard.press("Control+p");
	await library.getByTitle("清除会话筛选").click();
	await rows.nth(2).waitFor();
	assert.equal(await library.getByRole("combobox", { name: "诊断类别" }).count(), 0);

	// 窄屏主动打开会话抽屉，成功切换后让出分析区，返回桌面后恢复展开
	await page.setViewportSize({ width: 390, height: 844 });
	await library.waitFor({ state: "detached" });
	await page.getByRole("button", { name: "会话", exact: true }).click();
	await quick.filter({ hasText: "Codex" }).click();
	await checkFilterWidth();
	await rows.locator(".session-action").click();
	await page.locator('#events [data-entity="' + codex + '"]').waitFor();
	await page.locator(".drawer").waitFor({ state: "detached" });

	// 窄栏占用 46 像素，旧断点的 901 像素仍不足以容纳三栏
	await page.setViewportSize({ width: 901, height: 844 });
	await page.getByRole("button", { name: "会话", exact: true }).click();
	await page.locator(".drawer.nav").waitFor();
	await page.setViewportSize({ width: 946, height: 844 });
	await page.locator(".drawer.nav").waitFor();
	await page.setViewportSize({ width: 947, height: 844 });
	await page.locator("#catalog .library").waitFor();
	await library.locator('.session-action[aria-current=true]').waitFor();
	assert.equal(await search.inputValue(), "demo");
	assert.deepEqual(await selected.allTextContents(), ["Codex"]);
	assert.deepEqual(errors, []);
});

test("Claude 搜索保留对话和事件上下文，组合命中按视图分别统计实体和操作", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-search-"));
	const project = join(root, "claude", "projects", "D--demo");
	mkdirSync(project, { recursive: true });
	const sessionId = "123e4567-e89b-42d3-a456-426614174009";
	const lines: object[] = [{ type: "user", uuid: "q", message: { content: "核对工具输出" } }];

	// 两处关键词分别藏在同次调用的长命令和输出末尾，另一次输出专供排除错误组合
	for (let i = 0; i < 16; i++) {
		const id = "call-" + i;
		const command = i === 7 ? "echo " + "prefix ".repeat(60) + "needle-request" : "echo " + i;
		const output = i === 7 ? "line ".repeat(80) + "needle-result" : i === 8 ? "another-result" : "done " + i;
		lines.push({ type: "assistant", uuid: id, message: { id, content: [
			{ type: "tool_use", id, name: "Bash", input: { command, description: "核对样例 " + i } }
		] } }, { type: "user", uuid: "reply-" + i, sourceToolAssistantUUID: id, toolUseResult: { stdout: output, exitCode: 0 },
			message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } });
	}
	writeFileSync(join(project, sessionId + ".jsonl"), lines.map(row => JSON.stringify({ sessionId, ...row })).join("\n") + "\n");
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 980 } });
	page.setDefaultTimeout(6000);
	await page.goto(url);
	await page.locator("article.message.user").filter({ hasText: "核对工具输出" }).waitFor();
	const query = page.locator("#query");
	const count = page.locator(".match-count");
	const hits = page.locator("#events [data-search=hit]");
	const gap = page.locator("#events .search-gap").first();
	const clear = page.getByRole("button", { name: "清除筛选", exact: true });

	// 只输入关键词不浏览，清空后应回到原先展开的长段末尾
	const list = page.locator("#events");
	await list.locator(".process-toggle").last().click();
	await list.locator(".process-activity").first().waitFor();
	await list.evaluate(el => {el.scrollTop = el.scrollHeight;});
	const last = list.locator(".process-activity").filter({ hasText: "done 15" });
	await last.waitFor();
	const before = await list.evaluate(el => el.scrollTop);
	assert.ok(before > 0);
	await query.fill("needle");
	await count.filter({ hasText: /^2$/ }).waitFor();
	await clear.click();
	await last.waitFor();
	assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - before) <= 1);
	await list.evaluate(el => {el.scrollTop = 0;});
	await list.locator('.process-toggle[aria-expanded="true"]').click();

	// 搜索临时展开命中段，两个窗口重叠时只保留四个未命中的邻居
	await query.fill("needle");
	await count.filter({ hasText: /^2$/ }).waitFor();
	assert.deepEqual(await hits.locator(".match-excerpt mark").allTextContents(), ["needle", "needle"]);
	assert.equal(await hits.locator(".activity-preview").count(), 2);
	assert.equal(await page.locator(".process-activity[data-search=near]").count(), 4);
	await gap.click();
	await page.locator("#events .search-gap[aria-expanded=true]").first().click();
	await query.press("Enter");
	await count.filter({ hasText: /^1 \/ 2$/ }).waitFor();
	await query.press("Shift+Enter");
	await count.filter({ hasText: /^2 \/ 2$/ }).waitFor();

	// 工具结果直接呈现请求参数和返回值，原始类型仍在证据中可核对
	const result = page.locator(".process-activity[aria-current=true]");
	assert.equal(await result.locator(".activity-source").innerText(), "Bash");
	const detail = page.locator("#detail");
	await detail.locator("h2").filter({ hasText: /Bash\s*执行命令结果/ }).waitFor();
	const input = detail.locator('.block[open][data-preview="command"]').first();
	await input.filter({ hasText: "needle-request" }).filter({ hasText: "核对样例 7" }).waitFor();
	await detail.locator(".block[open]").filter({ hasText: "needle-result" }).first().waitFor();
	assert.doesNotMatch(await detail.innerText(), /tool_result/);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await detail.getByText("tool_result", { exact: true }).first().waitFor();
	const id = await result.getAttribute("data-entity");
	assert.ok(id);
	await clear.click();
	await hits.first().waitFor({ state: "detached" });
	await result.waitFor();
	assert.equal(await result.getAttribute("data-entity"), id);
	await query.fill("needle-request another-result");
	await count.filter({ hasText: /^0$/ }).waitFor();
	await query.fill("needle-request needle-result");

	// 对话按两份真实记录导航，切换操作清单才按单一主请求分页
	await count.filter({ hasText: /^2 \/ 2$/ }).waitFor();
	await hits.first().click();
	await page.getByRole("button", { name: "下一处命中", exact: true }).click();
	await result.filter({ hasText: "needle-result" }).waitFor();

	// 操作清单、层级视图和逐条时序保留匹配两端，清空后继续显示主动定位的结果
	await page.keyboard.press("Alt+2");
	await page.locator(".event[data-search=hit]").last().waitFor();
	await count.filter({ hasText: /^1$/ }).waitFor();
	assert.deepEqual(await list.locator(".match-excerpt mark").allTextContents(), ["needle-request", "needle-result"]);
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	assert.deepEqual(await hits.locator(".match-excerpt mark").allTextContents(), ["needle-request", "needle-result"]);
	assert.equal(await count.innerText(), "2 / 2");
	await page.getByRole("button", { name: "切换到逐条时序" }).click();
	await page.getByRole("button", { name: "切换到层级视图" }).waitFor();
	await gap.click();
	await page.locator("#events .search-gap[aria-expanded=true]").first().click();
	await clear.click();
	await hits.first().waitFor({ state: "detached" });
	const selected = page.locator('.event[aria-selected=true]');
	await selected.waitFor();
	assert.equal(await selected.getAttribute("data-entity"), id);
	assert.equal(await selected.locator(".match-excerpt").count(), 0);
	assert.ok(await selected.evaluate(el => {
		const box = el.getBoundingClientRect();
		const list = el.closest("#events")!.getBoundingClientRect();
		return box.top >= list.top && box.bottom <= list.bottom;
	}));
});

test("Claude 同次失败保留两份证据，读取不生成修改版本，累计耗时采用起止区间", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-read-"));
	const project = join(root, "claude", "projects", "D--demo");
	mkdirSync(project, { recursive: true });
	const sessionId = "123e4567-e89b-42d3-a456-426614174002";
	const filePath = "D:\\demo\\price.ts";

	// 两次调用共用声明行，读取成功，搜索失败，回执耗时均短于实际起止间隔
	const lines = [
		{ type: "user", uuid: "q", message: { content: [{ type: "text", text: "核对价格" }, { type: "image", source: "遮盖的图片" },
			{ type: "text", text: "检查小数" }] }, timestamp: "2026-01-02T03:04:00Z" },
		{ type: "assistant", uuid: "a", timestamp: "2026-01-02T03:04:01Z", message: { id: "response", content: [
			{ type: "tool_use", id: "read", name: "Read", input: { file_path: filePath } },
			{ type: "tool_use", id: "grep", name: "Grep", input: { pattern: "price" } }
		] } },
		{ type: "user", sourceToolAssistantUUID: "a", timestamp: "2026-01-02T03:04:02Z",
			toolUseResult: { file: { filePath, startLine: 1, numLines: 3, totalLines: 9 }, durationMs: 700 },
			message: { content: [{ type: "tool_result", tool_use_id: "read", content: "读取完成" }] } },
		{ type: "user", sourceToolAssistantUUID: "a", timestamp: "2026-01-02T03:04:03Z", toolUseResult: { durationMs: 900 },
			message: { content: [{ type: "tool_result", tool_use_id: "grep", content: "搜索中断", is_error: true }] } },
		{ type: "assistant", uuid: "partial", timestamp: "2026-01-02T03:04:04Z", message: { id: "end", usage: { output_tokens: 2 }, content: [] } },
		{ type: "assistant", uuid: "b", timestamp: "2026-01-02T03:04:04Z", message: { id: "end", usage: { output_tokens: 4 }, stop_reason: "end_turn", content: [{ type: "text", text: "已读取" }] } }
	];
	writeFileSync(join(project, sessionId + ".jsonl"), lines.map(row => JSON.stringify({ sessionId, ...row })).join("\n") + "\n");
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 980 } });
	page.setDefaultTimeout(8_000);
	await page.goto(url);
	await page.locator("footer").filter({ hasText: "1 次异常 · 2 条记录" }).waitFor();
	await page.locator("footer").filter({ hasText: "0 条诊断 · 1 条提示" }).waitFor();

	// 图文混排只生成一条用户发言，标题展示数量，正文保留前后两段
	const question = page.locator("article.message.user");
	await question.locator(".message-title").getByText("1 张图片", { exact: true }).waitFor();
	assert.equal(await question.count(), 1);
	assert.match(await question.innerText(), /核对价格\s*检查小数/);
	assert.doesNotMatch(await question.innerText(), /遮盖的图片/);
	await page.locator(".process-error").filter({ hasText: "1 次异常 · 2 条记录" }).click();
	await page.locator("#detail h2").filter({ hasText: "Grep" }).waitFor();

	// 标题使用调用至返回的时间跨度，两种计时的毫秒值均可核对
	await page.locator("#detail .identity").getByText("2 s", { exact: true }).waitFor();
	await page.locator("#detail").getByText("900 ms", { exact: true }).waitFor();
	await page.locator("#detail").getByText("2,000 ms", { exact: true }).waitFor();
	await page.getByRole("button", { name: "仅看异常" }).click();
	await page.locator(".match-count").filter({ hasText: /^2$/ }).waitFor();
	await page.getByRole("button", { name: "仅看异常" }).click();

	// 选区覆盖两次调用，缩短两端空白区间不应改变累计值
	await page.getByRole("tab", { name: "统计", exact: true }).click();
	const total = page.locator(".numbers>div").filter({ hasText: "累计耗时" }).locator("b");
	await total.filter({ hasText: /^3 s$/ }).waitFor();

	// 同一响应的用量更新折叠为信息提示，展开仍能反查该次采样所属的模型活动
	const notice = page.locator(".stats details").filter({ hasText: "同一响应的用量发生更新" });
	assert.equal(await notice.getAttribute("open"), null);
	await notice.locator("summary").click();
	await notice.getByRole("button", { name: /模型响应/ }).waitFor();
	const canvas = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	const box = await canvas.boundingBox();
	assert.ok(box);
	await page.mouse.move(box.x + box.width * .1, box.y + 35);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .9, box.y + 35, { steps: 10 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await page.getByRole("button", { name: "清除分析区间" }).waitFor();
	assert.equal(await total.innerText(), "3 s");
	await page.getByRole("tab", { name: "文件", exact: true }).click();
	const reads = page.getByLabel("读取记录");
	await reads.getByText("文件共 9 行", { exact: true }).waitFor();
	await reads.getByText("读取 3 行", { exact: true }).click();
	await page.locator("#detail h2").filter({ hasText: "Read" }).waitFor();
	assert.equal(await page.locator(".version-tools").count(), 0);
	await page.getByRole("tab", { name: "关联", exact: true }).click();
	await page.locator(".relation").filter({ hasText: "读取文件 · 已确认" }).click();
	await page.getByRole("button", { name: "定位读取活动" }).click();
	await page.getByRole("treeitem", { selected: true }).filter({ hasText: "读取文件" }).waitFor();
});

test("Copilot 本地聊天按用途分轨，索引、中间状态和卡片可以独立定位", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-activity-"));
	const scope = join(root, "Code", "User", "workspaceStorage", "sample");
	const chat = join(scope, "chatSessions");
	mkdirSync(chat, { recursive: true });

	// 工作台索引只说明保存时的状态，不能把最近一次请求的时间作为索引活动的坐标
	const start = Date.UTC(2026, 0, 2, 3, 4, 5);
	const index = { sessionId: "demo", title: "活动回放", lastResponseState: 1, hasPendingEdits: false, lastMessageDate: start,
		timing: { created: start - 1000, lastRequestStarted: start, lastRequestEnded: start + 5000 } };
	const db = new DatabaseSync(join(scope, "state.vscdb"));
	try {
		db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
		db.prepare("INSERT INTO ItemTable VALUES (?,?)").run("chat.ChatSessionStore.index", Buffer.from(JSON.stringify({ version: 1, entries: { demo: index } })));
	} finally {
		db.close();
	}

	// 同一等待状态写入两次，随后恢复。工具范围仅出现在模型提议，命令和代理没有独立计时
	const request = { requestId: "r1", timestamp: start, modelState: { value: 0 }, message: { text: "核对价格" }, response: [], promptTokens: 120,
		variableData: { variables: [{ kind: "image", isPasted: true, name: "private-image", value: "private-content" }] } };
	const uri = "file:///d:/src/price.ts";
	const range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 };
	const edits = [{ range, text: '{"token":"synthetic"}' }];
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", startedAt: start + 200, completedAt: start + 263 };
	const args = { filePath: "src/price.ts", startLine: 1, endLine: 40 };
	const round = { id: "round", timestamp: start + 100, toolCalls: [{ id: "read__vscode-1", name: "read_file", arguments: JSON.stringify(args) }] };
	const state = ["requests", 0, "modelState"];
	const question = { kind: "questionCarousel", resolveId: "ask", questions: [{ id: "q", title: "是否继续核对" }] };
	const ask = { kind: "toolInvocationSerialized", toolId: "vscode_askQuestions", toolCallId: "ask" };
	const rows = [
		{ kind: 0, v: { version: 3, sessionId: "demo", requests: [request], pendingRequests: [] } },
		{ kind: 1, k: state, v: { value: 4 } },
		{ kind: 1, k: state, v: { value: 4 } },
		{ kind: 2, k: ["requests", 0, "response"], v: [ask, question] },
		{ kind: 1, k: state, v: { value: 0 } },
		{ kind: 2, k: ["requests", 0, "response"], i: 0, v: [ask, { ...question, isUsed: true, data: { q: { freeformValue: "private-answer" } } }] },
		{ kind: 2, k: ["pendingRequests"], v: [{ kind: "steering", message: { text: "未发送的草稿" } }] },
		{ kind: 2, k: ["pendingRequests"], i: 0 },
		{ kind: 2, k: ["requests", 0, "response"], v: [{ kind: "mcpServersStarting" }, card,
			{ kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "run", toolSpecificData: { kind: "terminal", commandLine: { original: "pnpm test" } } },
			{ kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "agent", toolSpecificData: { kind: "subagent", description: "复核价格" } },
			{ value: "查看" }, { kind: "inlineReference", inlineReference: { name: "price", location: { uri } } }, { value: "示例" },
			{ value: "\n```\n" }, { kind: "undoStop", id: "u" }, { kind: "codeblockUri", uri, isEdit: true },
			{ kind: "textEditGroup", uri, edits: [edits, []], done: true }, { value: "\n```\n" }] },
		{ kind: 1, k: ["requests", 0, "result"], v: { metadata: { toolCallRounds: [round] } } },
		{ kind: 1, k: state, v: { value: 1, completedAt: start + 5000 } }
	];
	writeFileSync(join(chat, "demo.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));

	// 依次插入敏感字段、增加普通文字、仅替换敏感值，验证文件正文和版本比较的边界
	const edit = join(scope, "chatEditingSessions", "demo");
	mkdirSync(edit, { recursive: true });
	const secretRange = { ...range, endColumn: '新价{"token":"synthetic"}原价'.length + 1 };
	const timeline = { currentEpoch: 5, fileBaselines: [[uri + "::r1", { uri, requestId: "r1", epoch: 1, content: "原价" }]],
		operations: [{ type: "textEdit", uri, requestId: "r1", epoch: 2, edits },
			{ type: "textEdit", uri, requestId: "r1", epoch: 3, edits: [{ range, text: "新价" }] },
			{ type: "textEdit", uri, requestId: "r1", epoch: 4, edits: [{ range: secretRange, text: '新价{"token":"replacement"}原价' }] }] };
	writeFileSync(join(edit, "state.json"), JSON.stringify({ version: 2, timeline }));
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 980 } });
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	page.setDefaultTimeout(10_000);
	await page.goto(url);
	const conversation = page.getByRole("list", { name: "对话内容" });
	const detail = page.locator("#detail");
	await conversation.getByText("核对价格", { exact: true }).first().waitFor();
	assert.equal(await conversation.locator(".process-activity").count(), 0);

	// 行内引用连接前后正文，编辑围栏和续段都不应额外占用助手消息
	const assistant = conversation.locator("article.message.assistant");
	await assistant.locator("code").filter({ hasText: "price" }).waitFor();
	assert.equal(await assistant.count(), 1);
	assert.match(await assistant.textContent() ?? "", /查看price示例/);

	// 通过协议名打开索引，时间使用本地日期，复制仍指向原始毫秒数
	await page.keyboard.press("Control+k");
	const search = page.getByPlaceholder("搜索命令、会话、活动和文件");
	await search.fill("chat.ChatSessionStore.index");
	await page.locator(".commands [cmdk-item]").filter({ hasText: "工作台索引" }).click();
	await detail.getByText("索引时间 · 本地时间").waitFor();
	assert.match(await detail.innerText(), /无待处理编辑/);
	assert.match(await detail.locator('span[title="' + start + '"]').first().innerText(), /2026\/01\/\d\d \d\d:\d\d:\d\d\.000/);

	// 直接跳转至收起组内的历史活动，原行与下一次恢复保持独立
	await page.keyboard.press("Control+k");
	await search.fill("modelState");
	const transitions = page.locator(".commands [cmdk-item]").filter({ hasText: "modelState" });
	await transitions.first().waitFor();
	assert.equal(await transitions.count(), 2);
	await transitions.locator(".activity-title").filter({ hasText: /^等待输入$/ }).click();
	const selected = conversation.locator('.process-activity[aria-current=true]');
	await selected.filter({ hasText: "等待输入" }).waitFor();
	const id = await selected.getAttribute("data-entity");
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await detail.locator(".proof-address").filter({ hasText: /demo\.jsonl:2\b/ }).waitFor();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	await page.locator('[role=treeitem][aria-selected=true][data-entity="' + id + '"]').waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();
	await page.getByRole("treeitem").filter({ hasText: "mcpServersStarting" }).click();
	await detail.locator("h2").filter({ hasText: "正在启动 MCP 服务器" }).waitFor();

	// 卡片带有 63 毫秒的计时，提议带有行号范围。推断关系不能复制任一侧的属性
	await page.getByRole("treeitem").filter({ hasText: "copilot_readFile" }).click();
	await detail.getByText("63 ms", { exact: true }).first().waitFor();
	assert.doesNotMatch(await detail.innerText(), /第 1–40 行|模型工具提议/);
	await page.getByRole("treeitem").filter({ hasText: "read_file" }).click();
	await detail.locator(".context-preview").filter({ hasText: "src/price.ts · 第 1–40 行" }).waitFor();
	assert.match(await detail.innerText(), /模型工具提议/);
	assert.doesNotMatch(await detail.innerText(), /63 ms/);
	assert.doesNotMatch(await page.locator("#events").innerText(), /未发送的草稿|private-image|private-content/);

	// 队列变化只保留数量与投递方式，重写后的提问仍能反查首次出现位置
	await page.keyboard.press("Control+k");
	await search.fill("pendingRequests");
	const queue = page.locator(".commands [cmdk-item]").filter({ hasText: "pendingRequests" });
	await queue.filter({ hasText: "请求入队" }).waitFor();
	assert.equal(await queue.count(), 2);
	await queue.filter({ hasText: "待处理请求减少" }).click();
	await detail.locator(".context-preview").filter({ hasText: "补充输入 · 1 → 0" }).waitFor();
	await page.keyboard.press("Control+k");
	await search.fill("questionCarousel");
	await page.locator(".commands [cmdk-item]").filter({ hasText: "questionCarousel" }).click();
	await detail.locator(".context-preview").filter({ hasText: "1 条答复记录" }).waitFor();
	await detail.locator(".block").filter({ hasText: "private-answer" }).first().waitFor();
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await detail.locator(".proof").filter({ hasText: "private-answer" }).waitFor();
	await detail.getByRole("button", { name: "下一条证据" }).click();
	await detail.locator(".proof-address").filter({ hasText: /demo\.jsonl:4\b/ }).waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 图片只保留用途，文件地址与修改数均可通过原始事件名定位
	for (const [keyword, expected] of [["图片附件", "图片附件"], ["codeblockUri", "编辑目标文件"], ["textEditGroup", "1 处修改"]] as const) {
		await page.keyboard.press("Control+k");
		await search.fill(keyword);
		await page.locator(".commands [cmdk-item]").filter({ hasText: keyword }).first().click();
		await detail.getByText(expected, { exact: false }).first().waitFor();
		assert.doesNotMatch(await detail.innerText(), /private-image|private-content/);
	}

	// 顺序轴覆盖没有时刻的命令、代理和工作台索引
	await page.getByRole("tab", { name: "顺序轴", exact: true }).click();
	const tracks = page.frameLocator('iframe[title="执行轨道"]').locator("aside");
	for (const label of ["观察", "工具", "命令", "代理", "事件"]) await tracks.getByText(label, { exact: true }).waitFor();

	// 可读的字段名和普通文本仍参与差异，只有敏感值不显示
	await page.getByRole("tab", { name: "文件", exact: true }).click();
	const files = page.locator(".file-content");
	await files.getByText("v1", { exact: true }).waitFor();
	await files.getByText("v2", { exact: true }).click();
	const visible = '{"token":"〔内容已遮盖〕"}原价';
	await files.locator(".patch-view").filter({ hasText: visible }).waitFor();
	assert.doesNotMatch(await files.innerText(), /synthetic/);
	await page.getByRole("radio", { name: "修改前", exact: true }).click();
	await files.getByText("原价", { exact: true }).waitFor();
	await files.getByText("v3", { exact: true }).click();
	await files.getByText(visible, { exact: true }).waitFor();
	await page.getByRole("radio", { name: "差异", exact: true }).click();
	await files.locator(".patch-view").filter({ hasText: "新价" + visible }).waitFor();
	await files.getByText("文件证据 1", { exact: true }).click();
	assert.doesNotMatch(await files.innerText(), /内容一致|synthetic/);

	// 两次遮盖得到相同文本，不足以证明两个版本的原始秘密相同
	await files.getByText("v4", { exact: true }).click();
	await files.getByText("可见部分相同，已遮盖的值无法比较", { exact: true }).waitFor();
	assert.doesNotMatch(await files.innerText(), /内容一致|synthetic|replacement/);
	assert.deepEqual(errors, []);
});

test("从 Copilot 事件定位时间轴时保留缩放，工具卡片和模型提议只累计一次耗时", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-timing-"));
	const chat = join(root, "Code", "User", "workspaceStorage", "sample", "chatSessions");
	mkdirSync(chat, { recursive: true });

	// 轮次在全局的 60%，工具在 70%，连续放大三次后只有轮次位于视窗内
	const start = Date.UTC(2026, 0, 2, 3, 4, 5);
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read",
		invocationMessage: "读取配置", startedAt: start + 7000, completedAt: start + 7063 };
	const round = { id: "r1", timestamp: start + 6000, toolCalls: [{ id: "read__vscode-7", name: "read_file", arguments: "{}" }] };

	// 相邻轮次只有记录时刻，密集排列后应形成上下边缘平整的短刻线
	const points = Array.from({ length: 7 }, (_, i) => ({ id: "r" + (i + 2), timestamp: start + 6020 + i * 20 }));
	// 时钟范围由明确的完成时点决定，单独上报的耗时不能代替真实终点
	const request = { timestamp: start, elapsedMs: 10000, modelState: { completedAt: start + 10000 }, message: { text: "检查配置" }, response: [card],
		result: { metadata: { toolCallRounds: [round, ...points] } } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ version: 3, sessionId: "demo", requests: [request] }));
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 880 }, deviceScaleFactor: 1.375 });
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	await page.goto(url);
	await page.getByRole("list", { name: "对话内容" }).getByText(/检查配置/).first().waitFor();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "逐条时序", exact: true }).click();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	await canvas.waitFor();
	const model = page.getByRole("treeitem").filter({ hasText: "模型轮次 1" });
	const proposal = page.getByRole("treeitem").filter({ hasText: "read_file" });
	const current = frame.locator("#overlays .current");
	const mark = frame.locator("#overlays .mark");
	const zoom = page.getByRole("button", { name: "放大", exact: true });

	// 唯一有计时的对象是宿主工具卡片，模型轮次和提议均无独立耗时
	await model.click();
	await page.locator("#detail").getByText("记录时间", { exact: true }).waitFor();
	assert.equal(await model.locator('[data-column="duration"]').innerText(), "—");
	const observed = page.getByRole("treeitem").filter({ hasText: "读取配置" });
	assert.equal(await proposal.locator('[data-column="duration"]').innerText(), "—");
	assert.equal(await proposal.locator('[data-column="start"]').innerText(), "—");
	assert.equal(await observed.locator('[data-column="duration"]').innerText(), "63 ms");
	assert.match(await observed.locator('[data-column="start"]').innerText(), /:12\.000$/);

	// 只采样 60% 附近的密集轮次，避开相邻轨道 70% 处的工具柱，以行间空隙扣除竖直网格线
	const track = await frame.locator("aside").getByText("模型", { exact: true }).boundingBox();
	const top = track!.y - (await canvas.boundingBox())!.y;
	const [upper, middle, lower, gap] = await canvas.evaluate((element, [y, h]) => {
		const node = element as HTMLCanvasElement;
		const ctx = node.getContext("2d")!;
		const first = Math.round(y * devicePixelRatio);
		const end = Math.round((y + h) * devicePixelRatio);
		return [first + 1, Math.floor((first + end) / 2), end - 3, end - 1].map(row => {
			const pixels = ctx.getImageData(Math.floor(node.width * .55), row, Math.ceil(node.width * .1), 1).data;
			return pixels.filter((alpha, index) => index % 4 === 3 && alpha > 0).length;
		});
	}, [top, track!.height] as const);
	assert.ok(middle! > gap!);
	assert.equal(upper, gap);
	assert.equal(lower, gap);
	await page.getByRole("button", { name: "标记当前活动", exact: true }).click();
	for(let i = 0; i < 3; i++) await zoom.click();

	// 标记与定位线相距一秒，比较平移前后这一秒在可见窗口中的占比
	const before = await mark.evaluate(el => parseFloat((el as HTMLElement).style.left));
	assert.ok(before > 80 && before < 90);
	await observed.click();
	await page.locator("#detail").getByText("63 ms", { exact: true }).first().waitFor();
	const position = await current.evaluate(el => parseFloat((el as HTMLElement).style.left));
	const after = await mark.evaluate(el => parseFloat((el as HTMLElement).style.left));
	assert.ok(position > 47 && position < 50);
	assert.ok(Math.abs((position - after) - (before - 50)) < 0.01);

	// 手动移开后再次点击相同事件，仍能恢复定位并展开概览
	await page.getByRole("button", { name: "返回全局" }).click();
	for(let i = 0; i < 3; i++) await zoom.click();
	await current.waitFor({ state: "detached" });
	await page.getByRole("button", { name: "收起时间轴" }).click();
	await observed.click();
	await page.getByRole("button", { name: "收起时间轴" }).waitFor();
	assert.equal(await current.evaluate(el => parseFloat((el as HTMLElement).style.left)), position);

	// 累计值包含请求的十秒和工具的 63 毫秒，不会因模型提议再加 63 毫秒
	await page.getByRole("tab", { name: "统计", exact: true }).click();
	assert.equal(await page.locator(".numbers>div").filter({ hasText: "累计耗时" }).locator("b").innerText(), "10.06 s");
	assert.deepEqual(errors, []);
});

/**
 * 写入包含连续上下文、同毫秒消息、子代理和长执行段的 Codex 合成日志
 * @param root 与工作台共享的隔离目录根
 * @returns 按写入时的原始序号生成的活动标识，用于核对跨视图定位
 */
function writeConversation(root: string) {
	const thread = "019b6000-1111-7000-8000-000000000001";
	const child = "019b6000-1111-7000-8000-000000000002";
	const folder = join(root, "codex", "sessions", "2026", "01", "02");
	const start = Date.UTC(2026, 0, 2, 3, 4, 5);
	const rows: string[] = [];

	/**
	 * 追加一行主线程记录，保留无时间戳的样本
	 * @param type 顶层记录类型
	 * @param payload 对应类型的原生字段
	 * @param offset 从本轮起点开始的毫秒数
	 */
	function append(type: string, payload: object, offset?: number) {
		const ordinal = rows.length;
		const timestamp = offset === undefined ? undefined : new Date(start + offset).toISOString();
		rows.push(JSON.stringify({ ordinal, type, payload, timestamp }));
		return thread + "/" + ordinal;
	}

	/**
	 * 生成有独立计时和输出的执行条目，退出码用于区分失败与成功
	 * @param command 显示在折叠行和检查器中的命令
	 * @param offset 相对轮次起点的毫秒数
	 * @param status 命令执行结果
	 * @param output 命令输出
	 * @param itemId 来源的执行项标识，同一命令的两次执行故意复用此标识
	 */
	function run(command: string, offset: number, status: "completed" | "failed" | "denied", output?: string, itemId = "cmd_" + rows.length) {
		return append("event_msg", { type: "item_completed", turn_id: "main", started_at_ms: start + offset, completed_at_ms: start + offset + 15,
			item: { type: "CommandExecution", id: itemId, command, status, aggregated_output: output,
				exit_code: status === "denied" ? undefined : status === "failed" ? 1 : 0 } }, offset + 15);
	}

	// 项目规则带有需遮盖的合成字段且末尾超过列表预览长度，环境说明和用户提问还共享角色
	append("session_meta", { id: thread, cwd: "D:\\demo" }, 0);
	append("event_msg", { type: "task_started", turn_id: "main", started_at: start / 1000 }, 0);
	const tools = append("response_item", { type: "additional_tools", role: "developer", tools: [
		{ type: "namespace", name: "functions", description: "hidden-namespace", tools: [
			{ type: "function", name: "exec", description: "hidden-description", parameters: { examples: ["hidden-arguments"] } },
			{ type: "function", name: "wait", description: "hidden-description" }
		] },
		{ type: "function", name: "read_labels", description: "hidden-description" }
	] }, 10);
	const project = append("response_item", { type: "message", role: "user", content: [{ type: "input_text",
		text: "# AGENTS.md instructions for D:\\demo\n\n<INSTRUCTIONS>\nsecret=fixture-hidden-value\n"
			+ "保留原有文本。".repeat(48) + "\n核对模板引用后再修改。\n</INSTRUCTIONS>" }] }, 11);
	append("response_item", { type: "message", role: "user", content: [{ type: "input_text",
		text: "<environment_context>\n<cwd>D:\\demo</cwd>\n<shell>powershell</shell>\n</environment_context>" }] }, 12);

	// 将可核对的结束语放到列表预览之外，验证原来按来源隐藏的指令能在详情中完整读取
	const instruction = "检查所有文本标识的引用。\n".repeat(24) + "按文件汇总缺失的模板引用";
	const developer = append("response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: instruction }],
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["generic.developer_instructions"] } }, 13);
	const snapshot = append("world_state", { full: true, state: { cwd: "D:\\demo", model: { model: "demo-model" },
		command_sessions: { sessions: { "1234": { status: "Running", in_use: false } } } } }, 14);
	const update = append("world_state", { full: false, state: { current_date: "2026-01-02",
		command_sessions: { sessions: { "1234": { status: "Exited" } } } } }, 15);

	// 同一提问分别使用模型消息和客户端条目标识，与第一条进度共用全局 100 秒的四分之一处
	const ask = append("response_item", { type: "message", id: "msg_request", role: "user", content: [{ type: "input_text", text: "检查复用文本标识" }],
		internal_chat_message_metadata_passthrough: { turn_id: "main", content_item_kinds: ["user.text"] } }, 25_000);
	append("event_msg", { type: "item_completed", turn_id: "main", thread_id: thread, item: {
		type: "UserMessage", id: "123e4567-e89b-42d3-a456-426614174000", content: [{ type: "text", text: "检查复用文本标识" }]
	} }, 25_000);
	const progress = append("response_item", { type: "message", role: "assistant", phase: "commentary", content: "我先检查模板引用" }, 25_000);
	const failure = run("pnpm test labels", 26_000, "failed", "模板引用断言失败", "cmd_labels");
	const retry = run("pnpm test labels", 27_000, "completed", "重试通过", "cmd_labels");
	append("response_item", { type: "message", role: "assistant", phase: "commentary", content: "接下来核对全部文本" }, 30_000);
	append("event_msg", { type: "item_completed", turn_id: "main", item: { type: "SubAgentActivity", kind: "started", agent_thread_id: child } }, 31_000);

	// 子代理收到的派发输入不能在主对话中冒充用户要求
	const branch = [
		{ type: "session_meta", payload: { id: child, parent_thread_id: thread } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "sub", root_turn_id: "main" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: "子代理专属输入" } },
		{ type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: "子代理专属回复" } },
		{ type: "event_msg", payload: { type: "task_complete", turn_id: "sub" } }
	];

	// 双写用户消息合并为一项，两条结束通知并入轮次，预留主线程末尾两项后合计恰好 5,000 项
	const count = 5_000 - (rows.length - 1) - (branch.length - 1) - 2;
	for (let i = 0; i < count; i++) {
		// 交错执行的批次包含一次拒绝和十五次失败，加上首次失败，共十七项异常
		run("check-batch " + i + (i === 11 ? " local-marker" : ""), 32_000 + i * 10, i === 0 ? "denied" : i % 320 === 0 ? "failed" : "completed");
	}
	const tail = run("check-batch last-marker", 90_000, "completed", "末项输出");
	const answer = append("response_item", { type: "message", role: "assistant", phase: "final_answer", content: "文本标识检查已完成" });
	append("event_msg", { type: "task_complete", turn_id: "main", completed_at: start / 1000 + 100 }, 100_000);

	// 通过内置插件完成目录发现、父子线程验证和索引构建
	mkdirSync(folder, { recursive: true });
	const stem = "rollout-2026-01-02T03-04-05-";
	writeFileSync(join(folder, stem + thread + ".jsonl"), rows.join("\n") + "\n");
	writeFileSync(join(folder, stem + child + ".jsonl"), branch.map((row, ordinal) => JSON.stringify({ ordinal, ...row })).join("\n") + "\n");
	return { tools, project, developer, instruction, snapshot, update, ask, progress, failure, retry, tail, answer };
}

test("五千项 Codex 活动从对话和时间轴定位原记录，展开异常保留详情与阅读位置", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-conversation-"));
	const ids = writeConversation(root);
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	const inspected = new Set<string>();
	page.on("pageerror", error => errors.push(error.message));
	page.on("request", req => {
		const endpoint = new URL(req.url());
		if (endpoint.pathname === "/api/inspect") inspected.add(endpoint.searchParams.get("entity")!);
	});
	const chat = page.getByRole("list", { name: "对话内容" });
	const detail = page.locator("#detail");
	const directory = page.getByRole("dialog", { name: "消息目录" });

	/**
	 * 按插件实体标识查找聊天正文或展开后的执行行
	 * @param id 主线程活动标识
	 */
	const activity = (id: string) => chat.locator('[data-entity="' + id + '"]');

	/**
	 * 核对主线消息和执行行的选中状态
	 * @param id 应与检查器同步的活动标识
	 */
	const selected = (id: string) => activity(id).and(page.locator('[aria-current="true"]'));

	/**
	 * 大入口检查器先给出摘要，展开后再核对正文与证据
	 * @param id 当前阅读的实体
	 */
	async function readFull(id: string) {
		await page.locator('#detail[data-ready-entity="' + id + '"] [data-load-full]').click();
		await page.locator('#detail[data-ready-entity="' + id + '"]:not([data-compact])').waitFor();
	}

	/**
	 * 核对同一条项目指令的文字层次，事件页优先展示用途和摘要
	 * @param row 包含项目指令的活动行或命令搜索结果
	 * @param event 是否使用事件表专属的阅读样式
	 */
	async function checkContextCaption(row: Locator, event = false) {
		const caption = row.locator('.activity-caption[data-kind=context]');
		await caption.filter({ hasText: "AGENTS.md" }).waitFor();
		const sizes = await caption.evaluate(node => ["source", "title", "preview", "protection"].map(part => {
			const element = node.querySelector(".activity-" + part);
			return element && getComputedStyle(element).fontSize;
		}));
		assert.deepEqual(sizes, event ? ["12px", "12px", "11px", "10px"] : ["12px", "11px", "10px", "9px"]);
		if (event) assert.equal(await caption.locator(".activity-source").evaluate(node => getComputedStyle(node).order), "1");
	}

	// 首次进入仅显示对话和摘要，前置上下文、失败命令和子代理输入均不占用正文行
	const opened = performance.now();
	await page.goto(url);
	await selected(ids.ask).filter({ hasText: "检查复用文本标识" }).waitFor();
	const ready = performance.now() - opened;
	await activity(ids.progress).filter({ hasText: "我先检查模板引用" }).waitFor();
	await chat.locator(".message").filter({ hasText: "接下来核对全部文本" }).waitFor();
	assert.equal(await chat.locator(".process-activity").count(), 0);
	assert.doesNotMatch(await chat.innerText(), /子代理专属输入|检查所有文本标识/);
	assert.match(await page.locator("footer").innerText(), /5,?000 项活动/);
	assert.match(await page.locator("footer").innerText(), /17 项异常/);
	assert.ok(await chat.locator(".process-toggle").filter({ hasText: /pnpm|labels/ }).count() > 0);

	// 一次提问只占一行，两条原始记录仍可从同一检查器逐条访问
	assert.equal(await chat.locator(".message").filter({ hasText: "检查复用文本标识" }).count(), 1);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	const proof = detail.locator(".proof");
	const positionList = proof.getByRole("combobox", { name: "证据位置" });
	await positionList.waitFor();
	assert.equal(await positionList.locator("option").count(), 2);
	assert.match(await positionList.getAttribute("title") ?? "", /\.jsonl:9\b/);
	assert.match(await proof.innerText(), /msg_request/);
	await proof.getByRole("button", { name: "下一条证据" }).click();
	await proof.filter({ hasText: "123e4567-e89b-42d3-a456-426614174000" }).waitFor();
	assert.match(await positionList.getAttribute("title") ?? "", /\.jsonl:10\b/);
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 同一毫秒的两条消息必须可以分别选择，候选文字要能区分具体发言
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const track = (await frame.locator("aside").getByText("消息", { exact: true }).boundingBox())!;
	const bounds = (await canvas.boundingBox())!;
	const position = { x: bounds.width / 4, y: track.y - bounds.y + track.height / 2 };
	await canvas.hover({ position });
	await page.locator(".chart-hint").filter({ hasText: "检查复用文本标识" }).waitFor();
	await canvas.click({ position });
	const cluster = page.getByRole("dialog", { name: /选择活动/ });
	await cluster.getByRole("button").filter({ hasText: /用户.*检查复用文本标识/ }).waitFor();
	await cluster.getByRole("button").filter({ hasText: /助手.*我先检查模板引用/ }).click();
	await selected(ids.progress).waitFor();

	// 展开后活动和组头都占满整行，连续三条活动按隔行相同的方式交替底色
	const preparation = chat.locator(".process-toggle").first();
	await preparation.click();
	const groupWidth = await preparation.evaluate(node => node.clientWidth);
	assert.equal(groupWidth, await chat.evaluate(node => node.clientWidth));
	const stripes = await chat.locator(".process-activity").evaluateAll(nodes => nodes.slice(0, 3).map(node => ({
		width: node.clientWidth, background: getComputedStyle(node).backgroundColor
	})));
	assert.equal(stripes.length, 3);
	assert.ok(stripes.every(row => row.width === groupWidth));
	assert.equal(stripes[0]!.background, stripes[2]!.background);
	assert.notEqual(stripes[0]!.background, stripes[1]!.background);

	// 声明列表只显示名称和本地用途，原始描述与示例仍可从证据中核对
	await activity(ids.tools).filter({ hasText: "附加工具声明" }).click();
	await readFull(ids.tools);
	await detail.locator(".tool-declarations > .tool-line").filter({ hasText: "read_labels" }).waitFor();
	assert.match(await detail.locator(".tool-declarations h3").innerText(), /3 项工具/);
	const group = detail.locator(".tool-group").filter({ hasText: "functions" });
	await group.locator(":scope > summary").click();
	await group.locator(".tool-line").filter({ hasText: /exec.*运行 JavaScript/ }).waitFor();
	await group.locator(".tool-line").filter({ hasText: /wait.*等待代码/ }).waitFor();
	assert.doesNotMatch(await detail.textContent() ?? "", /hidden-(namespace|description|arguments)/);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await proof.filter({ hasText: "hidden-namespace" }).filter({ hasText: "hidden-description" }).filter({ hasText: "hidden-arguments" }).waitFor();
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 项目约定末尾须可查阅，不能把列表中的短预览误当成全文
	await activity(ids.project).filter({ hasText: "AGENTS.md" }).click();
	await readFull(ids.project);
	await checkContextCaption(activity(ids.project));
	await detail.filter({ hasText: "核对模板引用后再修改" }).waitFor();
	assert.doesNotMatch(await detail.textContent() ?? "", /fixture-hidden-value/);

	// 仅截获测试页的复制，核对正文包含末尾换行和结束标签，投影证据也要遮盖同一字段
	await page.evaluate(() => {
		navigator.clipboard.writeText = async text => sessionStorage.setItem("project", text);
	});
	await detail.getByRole("button", { name: "复制正文", exact: true }).click();
	const copied = await page.evaluate(() => sessionStorage.getItem("project"));
	assert.ok(copied && copied.endsWith("保留原有文本。".repeat(48) + "\n核对模板引用后再修改。\n</INSTRUCTIONS>"));
	assert.match(copied, /secret=〔内容已遮盖〕/);
	assert.doesNotMatch(copied, /fixture-hidden-value/);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await proof.locator(".proof-address").filter({ hasText: /\.jsonl:4\b.*\/payload\/content\/0/ }).waitFor();
	await proof.getByText("部分值已遮盖", { exact: true }).waitFor();
	assert.match(await proof.innerText(), /核对模板引用后再修改/);
	assert.doesNotMatch(await proof.textContent() ?? "", /fixture-hidden-value/);

	// 指令行仅说明用途，详情、复制和证据都能核对超出列表预览的正文
	await activity(ids.developer).filter({ hasText: "开发者指令" }).click();
	await readFull(ids.developer);
	await detail.filter({ hasText: "按文件汇总缺失的模板引用" }).waitFor();
	assert.doesNotMatch(await activity(ids.developer).innerText(), /受保护|检查所有文本标识/);
	assert.equal(await activity(ids.developer).locator(".activity-protection").count(), 0);
	await detail.getByRole("button", { name: "复制正文", exact: true }).click();
	assert.equal(await page.evaluate(() => sessionStorage.getItem("project")), ids.instruction);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await proof.filter({ hasText: "按文件汇总缺失的模板引用" }).waitFor();
	assert.doesNotMatch(await proof.innerText(), /受保护|已遮盖/);

	// 从快照核对嵌套模型属性，局部更新只显示本次实际变更的命令会话状态
	await activity(ids.snapshot).filter({ hasText: "环境状态快照" }).click();
	await readFull(ids.snapshot);
	await detail.locator(".world-row").filter({ hasText: "demo-model" }).waitFor();
	await activity(ids.update).filter({ hasText: "环境状态更新" }).click();
	await readFull(ids.update);
	await detail.filter({ hasText: "2026-01-02" }).waitFor();
	const change = detail.locator('.world-row[data-action="change"]').filter({ hasText: "#1234" });
	assert.equal(await change.locator(".world-old").innerText(), "Running");
	assert.equal(await change.locator(".world-new").innerText(), "Exited");

	// 全文筛选可以命中指令尾段，选中项被过滤时不突出同组的其他活动
	const query = page.getByLabel("筛选活动");
	await query.fill("按文件汇总缺失的模板引用");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await activity(ids.developer).waitFor();
	assert.equal(await chat.locator(".process[data-current=true]").count(), 0);
	await query.fill("");
	await selected(ids.update).waitFor();

	// 事件树中协议原名、语义标题和本次更新的预览分别展示
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	const item = page.locator('#events [data-entity="' + ids.update + '"][aria-selected=true]');
	assert.equal(await item.locator(".activity-source").innerText(), "world_state");
	assert.equal(await item.locator(".activity-title").innerText(), "环境状态更新");
	assert.match(await item.locator(".activity-preview").innerText(), /#1234.*Running.*Exited/);
	await checkContextCaption(page.locator('#events [data-entity="' + ids.project + '"]'), true);

	// 命令面板复用相同的上下文说明，退出后仍能返回先前选中的状态更新
	await page.keyboard.press("Control+k");
	const search = page.getByPlaceholder("搜索命令、会话、活动和文件");
	await search.fill("AGENTS.md");
	await checkContextCaption(page.locator(".commands [cmdk-item]").filter({ hasText: "AGENTS.md 项目指令" }));
	await page.keyboard.press("Escape");
	await search.waitFor({ state: "detached" });
	await page.getByRole("tab", { name: "对话", exact: true }).click();
	await selected(ids.update).waitFor();

	// 选中段尾活动时组头同步高亮，收起后由组头接替当前位置，检查器和定位链接保持不变
	const currentHeader = chat.locator('.process[data-current=true] .process-toggle');
	const updateAddress = page.url();
	await currentHeader.filter({ hasText: "additional_tools" }).waitFor();
	assert.equal(await preparation.getAttribute("aria-current"), "false");
	const expandedColor = await preparation.evaluate(node => getComputedStyle(node).backgroundColor);
	await preparation.click();
	await activity(ids.update).waitFor({ state: "detached" });
	assert.equal(await preparation.getAttribute("aria-current"), "true");
	assert.equal(await chat.locator('[aria-current=true]').count(), 1);
	assert.equal(page.url(), updateAddress);
	assert.equal(await change.locator(".world-new").innerText(), "Exited");

	// 已手动收起时再次切页仍停在原组头，选中项继续由检查器展示
	await page.keyboard.press("Alt+2");
	await item.waitFor();
	await page.keyboard.press("Alt+1");
	await preparation.and(page.locator('[aria-expanded="false"][aria-current="true"]')).waitFor();
	await preparation.press("ArrowRight");
	await selected(ids.update).waitFor();
	assert.equal(await preparation.getAttribute("aria-current"), "false");
	await preparation.press("ArrowLeft");
	await chat.press("ArrowDown");
	await selected(ids.ask).waitFor();
	assert.equal(await currentHeader.count(), 0);

	// 失败和成功的命令文字相同，跨页签、后退和重开链接时都要指向失败的那次
	await chat.locator(".process-error").filter({ hasText: "pnpm test labels" }).click();
	await selected(ids.failure).waitFor();
	await readFull(ids.failure);
	await currentHeader.filter({ hasText: "pnpm test labels" }).waitFor();
	assert.equal(await currentHeader.count(), 1);
	assert.equal(await preparation.getAttribute("aria-current"), "false");
	assert.notEqual(await preparation.evaluate(node => getComputedStyle(node).backgroundColor), expandedColor);
	await detail.filter({ hasText: "模板引用断言失败" }).waitFor();
	const address = page.url();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.locator('#events [data-entity="' + ids.failure + '"][aria-selected=true]').waitFor();
	await page.goBack();
	await selected(ids.failure).waitFor();
	assert.equal(page.url(), address);
	await page.reload();
	await selected(ids.failure).waitFor();
	await readFull(ids.failure);
	await detail.filter({ hasText: "模板引用断言失败" }).waitFor();

	// 同名且共享原生执行项标识的两次记录仍对应不同的输出和物理行
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await proof.locator(".proof-address").filter({ hasText: /\.jsonl:12\b/ }).waitFor();
	assert.match(await proof.innerText(), /模板引用断言失败/);
	await activity(ids.retry).click();
	await selected(ids.retry).waitFor();
	await readFull(ids.retry);
	await detail.filter({ hasText: "重试通过" }).waitFor();
	assert.doesNotMatch(await detail.innerText(), /模板引用断言失败/);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await proof.locator(".proof-address").filter({ hasText: /\.jsonl:13\b/ }).waitFor();
	assert.match(await proof.innerText(), /重试通过/);

	// 长执行段只加载当前页，展开后只渲染视口附近的活动，禁止逐条请求详情
	const expand = performance.now();
	const nextError = chat.locator(".process-error").filter({ hasText: "check-batch" });
	await nextError.click();
	const active = chat.locator('.process-activity[aria-current=true]');
	await active.filter({ hasText: "check-batch 0" }).waitFor();
	const expanded = performance.now() - expand;
	const mounted = await chat.locator(".process-activity").count();
	assert.ok(mounted < 100);
	assert.equal(inspected.has(ids.tail), false);
	assert.match(await page.locator("footer").innerText(), /17 项异常/);

	// 跨页继续定位同一执行段中的下一项失败，略过两次异常之间的成功记录
	await page.getByRole("button", { name: "下一项异常", exact: true }).click();
	await active.filter({ hasText: "check-batch 320" }).waitFor();
	await page.getByRole("button", { name: "上一项异常", exact: true }).click();
	await active.filter({ hasText: "check-batch 0" }).waitFor();

	// 目录只列真实发言，进度按需显示，最终回复没有时间戳也必须可定位
	await page.getByRole("button", { name: "消息目录", exact: true }).click();
	await directory.locator("[data-message]").filter({ hasText: "检查复用文本标识" }).waitFor();
	assert.doesNotMatch(await directory.innerText(), /子代理专属|我先检查模板引用|AGENTS\.md/);
	await directory.getByRole("checkbox", { name: "包含进度" }).check();
	await directory.locator("[data-message]").filter({ hasText: "我先检查模板引用" }).waitFor();
	const jump = performance.now();
	await directory.locator("[data-message]").filter({ hasText: "文本标识检查已完成" }).click();
	await selected(ids.answer).waitFor();
	const located = performance.now() - jump;
	await page.locator(".chart-hint").filter({ hasText: "顺序轴" }).waitFor();

	// 缺少时刻的回复在顺序轴仍有单独的坐标，切换时钟不应换成相邻的命令
	await page.getByRole("tab", { name: "顺序轴", exact: true }).click();
	await frame.locator("#overlays .current").waitFor();
	await selected(ids.answer).waitFor();
	await page.getByRole("tab", { name: "时间轴", exact: true }).click();

	// 从搜索结果跳到长段末尾，正文按需读取，筛选不应把目标切回事件树
	await query.fill("last-marker");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await query.press("Enter");
	await selected(ids.tail).waitFor();
	await readFull(ids.tail);
	await detail.filter({ hasText: "末项输出" }).waitFor();
	assert.ok(inspected.has(ids.tail));
	assert.ok(inspected.size < 20);

	// 窄屏下用键盘直接查看对话中的执行结果，退出抽屉后仍停留在命中行
	await page.setViewportSize({ width: 390, height: 844 });
	await detail.waitFor({ state: "detached" });
	await chat.press("Enter");
	await readFull(ids.tail);
	await page.getByRole("dialog", { name: "检查器", exact: true }).filter({ hasText: "末项输出" }).waitFor();
	await page.keyboard.press("Escape");
	await page.waitForFunction(() => document.activeElement?.id === "events");
	await selected(ids.tail).waitFor();

	// 空结果下仍可从目录定位消息，目标临时可见且不增加当前查询的命中数
	await page.setViewportSize({ width: 1440, height: 900 });
	await detail.waitFor();
	await query.fill("no-such-step");
	await chat.getByText("没有匹配的活动", { exact: true }).waitFor();
	await page.locator(".match-count").filter({ hasText: /^0$/ }).waitFor();
	await page.getByRole("button", { name: "消息目录", exact: true }).click();
	await directory.getByLabel("搜索消息预览").fill("检查复用文本标识");
	await directory.locator("[data-message]").click();
	await selected(ids.ask).waitFor();
	await page.locator(".browser").getByText("筛选外", { exact: true }).first().waitFor();
	assert.equal(await query.inputValue(), "no-such-step");
	assert.equal(await page.locator(".match-count").innerText(), "0");
	assert.equal(await chat.locator(".process-toggle").count(), 0);
	await page.getByRole("button", { name: "清除筛选", exact: true }).click();
	await page.locator(".match-count").filter({ hasText: /^5,?000$/ }).waitFor();
	await selected(ids.ask).waitFor();

	// 第二段批处理仅统计本页的一次拒绝，手动收起时不改变原提问与全局异常总数
	await page.keyboard.press("Alt+2");
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	const events = page.getByRole("tree", { name: "事件列表" });
	const context = page.locator(".reading-context").filter({ hasText: "接下来核对全部文本" });
	await events.evaluate(el => {el.scrollTop = 1400;});
	await context.filter({ hasText: "检查复用文本标识" }).waitFor();
	assert.equal(await context.locator(".failed").innerText(), "1");
	await context.locator(".section-toggle").click();
	const progress = events.getByRole("treeitem").filter({ hasText: "接下来核对全部文本" });
	await progress.locator('.section-toggle[aria-expanded="false"]').waitFor();
	assert.equal(await events.getByText("check-batch 0", { exact: true }).count(), 0);
	assert.equal(await page.locator(".exceptions").innerText(), "异常 17");
	await progress.locator(".section-toggle").click();
	await events.getByText("check-batch 0", { exact: true }).waitFor();
	assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("entity"), ids.ask);

	// 已读页中过滤掉两条发言仍能看到前文，倒序时只标注首行并保留真实命中数
	await query.fill("local-marker");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await context.filter({ hasText: "检查复用文本标识" }).waitFor();
	assert.equal(await context.locator(".section-toggle").count(), 0);
	const start = page.locator('.grid-head [data-column="start"]');
	await start.click();
	await start.click();
	await page.getByRole("button", { name: "开始，降序" }).waitFor();
	await context.getByText("首行", { exact: true }).waitFor();
	await page.keyboard.press("Alt+1");
	await chat.locator(".process-activity").filter({ hasText: "check-batch 11 local-marker" }).waitFor();
	assert.equal(await page.locator(".match-count").innerText(), "1");
	assert.ok(inspected.size < 20);
	t.diagnostic("五千项活动首次显示提问 " + ready.toFixed(1) + " ms，展开异常 " + expanded.toFixed(1) + " ms，目录定位 " + located.toFixed(1)
		+ " ms，挂载执行行 " + mounted + " 条，累计请求详情的不同活动 " + inspected.size + " 项");
	assert.deepEqual(errors, []);
});

test("对话在同一条长回复内按标题切换摘要，回到原文和筛选结果时不遮挡正文", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-pinned-"));
	const thread = "019b6000-1111-7000-8000-000000000004";
	const folder = join(root, "codex", "sessions", "2026", "01", "02");

	// 长消息超过多个视口，测试期间不依赖虚拟列表切换到下一行来更新摘要
	const rows = [
		{ type: "session_meta", payload: { id: thread, cwd: "D:\\demo" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: "定位路径问题" } },
		{ type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary",
			content: "逐条核对命令输出\n\n" + "检查分隔符。\n\n".repeat(80) + "已核对完毕" } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "t1", item: {
			type: "CommandExecution", id: "check", command: "verify-path", status: "completed", exit_code: 0
		} } },
		{ type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "t2" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: "继续检查文件" } },
		...Array.from({ length: 16 }, (_, i) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: "检查文件 " + i } }))
	];
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "rollout-2026-01-02T03-04-05-" + thread + ".jsonl"), rows.map((row, ordinal) => JSON.stringify({ ordinal, ...row })).join("\n") + "\n");
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(5000);
	await page.goto(url);
	const chat = page.getByRole("list", { name: "对话内容" });
	const question = chat.locator(".message.user").filter({ hasText: "定位路径问题" });
	const reply = chat.locator(".message.commentary");
	const user = chat.locator(".reading-message").filter({ hasText: "定位路径问题" });
	const assistant = chat.locator(".reading-message").filter({ hasText: "逐条核对命令输出" });
	await reply.locator(".more-message").click();
	await reply.filter({ hasText: "已核对完毕" }).waitFor();
	const link = page.url();

	// 标题刚好滚到用户摘要下方时前后移动两个像素，正文只移动相同距离
	const edge = await reply.locator(".message-title").evaluate(el => {
		const list = el.closest("#events")!;
		return Math.ceil(el.getBoundingClientRect().bottom - list.getBoundingClientRect().top + list.scrollTop -
			parseFloat(getComputedStyle(list).getPropertyValue("--row-height")));
	});
	await chat.evaluate((el, y) => {el.scrollTop = y;}, edge - 1);
	await user.waitFor();
	await assistant.waitFor({ state: "detached" });
	const before = (await reply.boundingBox())!.y;
	await chat.evaluate((el, y) => {el.scrollTop = y;}, edge + 1);
	await assistant.waitFor();
	assert.ok(Math.abs(before - (await reply.boundingBox())!.y - 2) < 1);
	await chat.evaluate((el, y) => {el.scrollTop = y;}, edge - 1);
	await assistant.waitFor({ state: "detached" });

	// 同一条消息填满窗口时点击摘要仍要露出原始标题，单纯滚动不改选详情
	await chat.evaluate((el, y) => {el.scrollTop = y;}, edge + 400);
	await assistant.waitFor();
	assert.equal(page.url(), link);
	await assistant.click();
	await assistant.waitFor({ state: "detached" });
	await user.waitFor();
	assert.ok(await reply.locator(".message-title").evaluate(el => {
		const title = el.getBoundingClientRect();
		const bar = document.querySelector(".chat-reading .reading-context")!.getBoundingClientRect();
		return title.top >= bar.bottom && title.top - bar.bottom < 12;
	}));
	await chat.evaluate((el, y) => {el.scrollTop = y;}, edge + 1400);
	await assistant.waitFor();
	await user.click();
	await question.and(page.locator('[aria-current="true"]')).waitFor();
	await user.waitFor({ state: "detached" });

	// 后退恢复刚才阅读的长回复，滚入下一轮时旧提问和助手进度一起撤下
	await page.goBack();
	await assistant.waitFor();
	await reply.filter({ hasText: "已核对完毕" }).waitFor();
	await page.waitForFunction(y => Math.abs(document.getElementById("events")!.scrollTop - y) < 2, edge + 1400);
	const next = chat.locator(".message.user").filter({ hasText: "继续检查文件" });
	await next.evaluate(el => el.scrollIntoView({ block: "start" }));
	await user.waitFor({ state: "detached" });
	await assistant.waitFor({ state: "detached" });
	await page.goForward();
	await question.and(page.locator('[aria-current="true"]')).waitFor();

	// 窄屏下筛选掉两条原消息，仍能在首条结果上方查阅前文，不改变命中数
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator("#query").fill("type:command");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await user.waitFor();
	await assistant.waitFor();
	assert.equal(await chat.locator(".reading-line").count(), 2);
	assert.ok(await chat.locator(".process-toggle").first().evaluate(el => {
		const bar = document.querySelector(".chat-reading .reading-context")!.getBoundingClientRect();
		return el.getBoundingClientRect().top >= bar.bottom && bar.width <= el.closest("#events")!.clientWidth;
	}));
	await assistant.click();
	await reply.filter({ hasText: "已核对完毕" }).waitFor();
	assert.equal(await page.locator(".match-count").innerText(), "1");
	assert.equal(await page.locator("#query").inputValue(), "type:command");
});

test("两轮对话切页跟随正在阅读的正文，保留离屏的第一轮失败和各自的历史位置", { timeout: 45_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-reading-"));
	const thread = "019b6000-1111-7000-8000-000000000003";
	const folder = join(root, "codex", "sessions", "2026", "01", "02");
	const rows: string[] = [];
	const second: string[] = [];
	let failure = "";
	let call = "";
	let result = "";

	/**
	 * 用原始序号标识合成记录，方便跨视图核对同一条命令
	 * @param type Codex 日志记录类别，如 `event_msg`
	 * @param payload 当前轮次、发言或命令的原生字段
	 */
	function append(type: string, payload: object) {
		const ordinal = rows.length;
		rows.push(JSON.stringify({ ordinal, type, payload }));
		return thread + "/" + ordinal;
	}

	// 两轮都超过多个视口，分别移动两边的列表后，历史返回和普通切页应落到不同位置
	append("session_meta", { id: thread, cwd: "D:\\demo" });
	for (const turn of [1, 2]) {
		const turnId = "turn_" + turn;
		append("event_msg", { type: "task_started", turn_id: turnId });
		append("response_item", { type: "message", role: "user", content: turn === 1 ? "核对模板改名" : "检查校验读取的键" });
		append("response_item", { type: "message", role: "assistant", phase: "commentary", content: turn === 1 ? "正在核对模板" : "正在比对两个键" });
		for (let i = 0; i < 96; i++) {
			// 真实包含关系让工具返回紧跟父调用，切页时须给吸顶父项留出一行
			if (turn === 2 && i === 21) {
				call = append("response_item", { type: "function_call", name: "exec", call_id: "call_labels", arguments: JSON.stringify({ cmd: "pnpm test labels" }) });
				result = append("response_item", { type: "function_call_output", call_id: "call_labels", output: "核对工具返回" });
			}
			const failed = turn === 1 && i === 4;
			const id = append("event_msg", { type: "item_completed", turn_id: turnId, item: {
				type: "CommandExecution", id: "cmd_" + turn + "_" + i, command: "verify-" + turn + " " + i,
				status: failed ? "failed" : "completed", exit_code: failed ? 1 : 0, aggregated_output: failed ? "第一轮模板断言失败" : "通过"
			} });
			if (failed) failure = id;
			if (turn === 2) second.push(id);
		}
		append("event_msg", { type: "task_complete", turn_id: turnId });
	}
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "rollout-2026-01-02T03-04-05-" + thread + ".jsonl"), rows.join("\n") + "\n");
	const url = await startWorkbench(t, root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(8_000);
	const chat = page.getByRole("list", { name: "对话内容" });
	const events = page.getByRole("tree", { name: "事件列表" });
	const detail = page.locator("#detail").filter({ hasText: "第一轮模板断言失败" });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));

	/**
	 * 滚到第二轮并记录视口中间实际可读的命令，避开两端预先挂载的行
	 * @param list 当前对话或事件列表
	 * @param ratio 滚动位置占可滚动距离的比例，取值为 0 到 1
	 */
	async function readSecond(list: Locator, ratio: number) {
		await list.evaluate((el, r) => {el.scrollTop = (el.scrollHeight - el.clientHeight) * r;}, ratio);
		const visible = await page.waitForFunction(ids => {
			const bounds = document.getElementById("events")!.getBoundingClientRect();
			const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
			const id = hit?.closest<HTMLElement>("[data-entity]")?.dataset.entity;
			return id && ids.includes(id) ? id : undefined;
		}, second);
		return (await visible.jsonValue())!;
	}

	/**
	 * 确认目标行没有被固定行遮住，离屏的失败命令仍是详情和地址栏的选择
	 * @param list 切换后应显示的列表
	 * @param id 上一视图中实际读到的命令标识
	 */
	async function checkPosition(list: Locator, id: string) {
		await list.waitFor();
		await page.waitForFunction(entity => {
			const row = document.querySelector('#events [data-entity="' + entity + '"]');
			if (!row) return false;
			const bounds = row.getBoundingClientRect();
			return row.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
		}, id);
		await detail.waitFor();
		assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("entity"), failure);
	}

	// 从对话定位工具返回，跨页后核对行中心没有被吸顶父项盖住，窄屏仍可见调用参数
	await page.goto(url);
	await chat.locator(".process-toggle").filter({ hasText: "verify-2" }).click();
	await chat.evaluate(el => {el.scrollTop = 750;});
	await chat.locator('[data-result="' + result + '"]').click();
	await page.keyboard.press("Alt+2");
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	const parent = events.locator('[data-entity="' + call + '"]');
	const child = events.locator('[data-entity="' + result + '"][aria-selected=true]');
	await child.waitFor();
	await page.setViewportSize({ width: 390, height: 844 });

	// 等待事件表的尺寸观察器切换到紧凑列，再核对实际留给命令参数的宽度
	await page.locator('.grid-head [data-column="start"]').waitFor({ state: "detached" });
	await parent.locator(".activity-preview").filter({ hasText: "pnpm test labels" }).waitFor();
	assert.ok(await parent.locator(".activity-preview").evaluate(el => el.clientWidth > 36));
	assert.equal(await parent.locator('[data-column="outcome"]').innerText(), "未知");
	assert.ok(await child.evaluate(el => {
		const rect = el.getBoundingClientRect();
		return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
	}));
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.keyboard.press("Alt+1");
	await chat.evaluate(el => {el.scrollTop = 0;});

	// 从第一轮异常入口定位失败，随后只滚动正文，不重新选择
	await chat.locator(".process-error").filter({ hasText: "verify-1" }).click();
	await checkPosition(chat, failure);
	const chatRead = await readSecond(chat, 0.66);
	await chat.locator(".reading-context").filter({ hasText: "检查校验读取的键" }).filter({ hasText: "正在比对两个键" }).waitFor();
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await checkPosition(events, chatRead);
	await page.locator(".reading-context").filter({ hasText: "检查校验读取的键" }).waitFor();
	await page.locator(".reading-context").filter({ hasText: "正在比对两个键" }).waitFor();

	// 切换插件与会话面板不会清空离屏选择，也不会重新定位正文
	await page.getByRole("button", { name: "插件", exact: true }).click();
	await page.locator(".plugin-panel").waitFor();
	await checkPosition(events, chatRead);
	await page.getByRole("button", { name: "会话", exact: true }).click();
	await checkPosition(events, chatRead);

	// 快捷键接着读事件页的新位置，后退与前进则恢复各页离开时的位置
	const eventRead = await readSecond(events, 0.80);
	await page.keyboard.press("Alt+1");
	await checkPosition(chat, eventRead);
	const later = await readSecond(chat, 0.95);
	assert.notEqual(later, eventRead);
	await page.goBack();
	await checkPosition(events, eventRead);
	await page.goForward();
	await checkPosition(chat, later);

	// 命令面板和标签采用相同的定位方式，筛选为空时切页不能重新带回原选择
	await page.keyboard.press("Control+k");
	await page.locator(".commands [cmdk-item]").filter({ hasText: "切换至事件" }).click();
	await checkPosition(events, later);

	// 从顺序轴圈住第一轮失败，缩放平移只改变可见区间，再次定位同一异常应滚回原命令
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + box.width * .01, box.y + 40);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * .92, box.y + 40, { steps: 5 });
	await page.mouse.up();
	await page.keyboard.up("Shift");
	const range = page.getByRole("button", { name: "清除分析区间" });
	await range.waitFor();
	const interval = await range.innerText();
	assert.match(interval, /^#/);
	await page.locator(".exceptions").filter({ hasText: "异常 1" }).waitFor();
	await page.getByRole("button", { name: "放大", exact: true }).click();
	const bar = frame.locator('#scrollbar[aria-disabled="false"]');
	await bar.press("End");
	await frame.locator('#scrollbar[aria-valuenow="100"]').waitFor();

	// 返回会话要保留时间轴和实际阅读位置，不能滚回离屏的第一轮失败
	const reading = await readSecond(events, .9);
	const offset = await events.evaluate(el => el.scrollTop);
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByRole("menuitem", { name: "打开设置…" }).click();
	await page.getByRole("button", { name: "关闭设置" }).click();
	await checkPosition(events, reading);
	assert.equal(await events.evaluate(el => el.scrollTop), offset);
	assert.equal(await range.innerText(), interval);
	assert.equal(await bar.getAttribute("aria-valuenow"), "100");

	// 显式定位异常后再核对详情证据
	await page.getByRole("button", { name: "下一项异常" }).click();
	await checkPosition(events, failure);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await page.locator("#detail .proof").filter({ hasText: "第一轮模板断言失败" }).waitFor();
	assert.equal(await range.innerText(), interval);
	await range.click();
	await page.getByRole("tab", { name: "详情", exact: true }).click();

	// 空结果不会因切页又带回先前的选中项
	await page.getByLabel("筛选活动").fill("no-such-reading-step");
	await events.getByText("没有匹配的活动", { exact: true }).waitFor();
	await page.keyboard.press("Alt+1");
	await chat.getByText("没有匹配的活动", { exact: true }).waitFor();
	assert.equal(await page.locator(".match-count").innerText(), "0");
	await detail.waitFor();
	assert.deepEqual(errors, []);
});

test("十万条活动的真实分页、虚拟列表与时间轴交互", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-browser-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "scale-test", version: "1.0.0",
		agentInsights: { id: "scale-test", apiVersion: 2, entry: "index.ts" } }));

	// 首个 200 条窗口内保留两级分支、足以跨屏的子树和末尾的独立根项，余下 499 页检验全局定位
	writeFileSync(join(root, "index.ts"), `export default {
		id:"scale-test",name:"大规模样本",apiVersion: 2,version:"1.0.0",source:{
			async *discover(){yield {id:"scale",label:{raw:"十万条合成记录"},entries:[{id:"large"}]};},
			async *open() {
				const scope = { stream: "batch", segment: "current", history: "current" };
				for(let batch=0;batch<100;batch++){
					const entities=[];
					for(let j=0;j<1000;j++){
						const i=batch*1000+j;
						entities.push({id:"e"+i,type:"span",kind:"command",label:{raw:"检查 "+i},scope,
							sequence:i,start:1000000+i*8,end:1000043+i*8,duration:43,status:i===1?"denied":i%97===0?"failed":"success",evidence:[]});
					}
					const relations=batch===0?entities.slice(1,160).map((e,i)=>({
						from:{type:"entity",id:i>=32&&i<63?"e32":i>=64&&i<95?"e64":i>=128?"e128":"e0"},to:{type:"entity",id:e.id},basis:"nativeReference",kind:"contains",confidence:"confirmed"
					})):[];
					yield {entities,relations};
				}
			}
		}
	}`);
	const url = await startCliServer(t, ["plugin", "dev", root, "--root", root], root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const pages: URL[] = [];
	page.on("response", res => {if (res.url().includes("/api/events?")) pages.push(new URL(res.url()));});
	await page.goto(url);
	await page.locator("#detail h2").filter({ hasText: /^检查 0$/ }).waitFor();
	assert.equal(pages.length, 1);
	assert.equal(pages[0]!.searchParams.get("limit"), "200");
	assert.equal(await page.getByRole("spinbutton", { name: "跳转页码" }).getAttribute("max"), "500");
	await page.getByRole("button", { name: "操作清单", pressed: true }).waitFor();
	const mounted = await page.getByRole("treeitem").count();
	assert.ok(mounted > 0 && mounted < 80);
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	assert.ok(await page.getByRole("treeitem").count() < 80);

	// 指针停在同一位置，滚动后应从根分支切到子分支，移出后恢复选中根项的参考线
	const list = page.locator("#events");
	const line = list.locator(".tree-guide");
	const first = list.locator('[data-entity="e0"]');
	const sticky = list.locator('[role="treeitem"].sticky');
	const height = (await first.boundingBox())!.height;
	assert.equal(await sticky.count(), 0);
	await list.locator('[data-entity="e2"]').hover();
	const rootLine = (await line.boundingBox())!;
	await list.evaluate((el, h) => {el.scrollTop = 32 * h;}, height);
	await first.and(sticky).waitFor();
	await list.locator('[data-entity="e34"]').waitFor();
	const nestedLine = (await line.boundingBox())!;
	assert.equal(nestedLine.x - rootLine.x, 24);
	assert.equal(nestedLine.height, 31 * height - 9);
	await page.mouse.move(0, 0);
	assert.equal((await line.boundingBox())!.height, rootLine.height);

	// 滚到各分支中段，祖父和父项应依次占据前两行，原实体不能额外渲染副本
	const top = (await list.boundingBox())!.y;
	for (const parent of [32, 64]) {
		await list.evaluate((el, y) => {el.scrollTop = y;}, (parent + 16) * height);
		await list.locator('[data-entity="e' + (parent + 20) + '"]').waitFor();
		for (const [level, index] of [0, parent].entries()) {
			const row = list.locator('[data-entity="e' + index + '"]');
			await row.and(sticky).waitFor();
			assert.equal(await row.count(), 1);
			assert.equal((await row.boundingBox())!.y, top + level * height);
		}
		assert.equal(await sticky.count(), 2);
	}

	// 点击吸顶父项仍可查看对应详情，后退还原滚动位置和之前的选中项
	await list.locator('.sticky[data-entity="e64"]').click();
	await page.locator("#detail h2").filter({ hasText: /^检查 64$/ }).waitFor();
	await page.goBack();
	await page.locator("#detail h2").filter({ hasText: /^检查 0$/ }).waitFor();
	await page.waitForFunction(y => document.getElementById("events")!.scrollTop === y, 80 * height);
	await first.and(sticky).waitFor();
	assert.equal(await first.getAttribute("aria-selected"), "true");

	// 键盘上移到吸顶区域内原本被遮住的子项时，目标应完整露在父项下方
	await list.locator('[data-entity="e82"]').click();
	await list.press("ArrowUp");
	const previous = list.locator('[data-entity="e81"][aria-selected="true"]');
	await previous.waitFor();
	assert.equal((await previous.boundingBox())!.y, top + 2 * height);

	// 从吸顶行收起当前分支后，选择留在原父项，仍可在同一位置展开
	const branch = list.locator('[data-entity="e64"]');
	await branch.getByRole("button", { name: "折叠" }).click();
	await branch.getByRole("button", { name: "展开" }).waitFor();
	assert.equal(await branch.getAttribute("aria-selected"), "true");
	assert.equal((await branch.boundingBox())!.y, top + height);
	await branch.getByRole("button", { name: "展开" }).click();

	// 父项与祖父项同时到达子树末尾，父项应先被下一棵树推走，祖父项最后离开
	await list.evaluate((el, y) => {el.scrollTop = y;}, 158.5 * height);
	const lastParent = list.locator('.sticky[data-entity="e128"]');
	await lastParent.waitFor();
	assert.equal((await lastParent.boundingBox())!.y, top + height / 2);
	await list.evaluate((el, y) => {el.scrollTop = y;}, 159 * height);
	await lastParent.waitFor({ state: "detached" });
	assert.equal(await sticky.count(), 1);
	assert.equal(await sticky.getAttribute("data-entity"), "e0");
	await list.evaluate((el, y) => {el.scrollTop = y;}, 160 * height);
	await sticky.waitFor({ state: "detached" });

	// 逐条时序不固定祖先，先选中首条再切回层级，避免跟随离屏的第 64 项
	await page.getByRole("button", { name: "切换到逐条时序" }).click();
	await list.evaluate((el, h) => {el.scrollTop = 80 * h;}, height);
	await list.locator('[data-entity="e84"]').waitFor();
	assert.equal(await sticky.count(), 0);
	await list.press("Home");
	await first.and(page.locator('[aria-selected="true"]')).waitFor();
	await page.getByRole("button", { name: "切换到层级视图" }).click();
	await first.getByRole("button", { name: "折叠" }).waitFor();
	assert.equal(await sticky.count(), 0);

	// 连续改变可见区间，测量动画帧间隔，选中延迟单独计到检查器实际显示
	const chart = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	const fps = await chart.evaluate(async canvas => {
		const bar = canvas.ownerDocument.querySelector<HTMLElement>("#scrollbar")!;
		const thumb = bar.querySelector("span")!;
		const result = { zoom: 0, pan: 0 };
		for (const pan of [false, true]) {
			// 缩放往返后可能已回到全局，触控板水平平移采样前先缩短可见区间
			if (pan) canvas.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -240, bubbles: true, composed: true, cancelable: true }));

			// 交替改变方向，记录中间帧的滑块宽度或位置，避免空转也测出流畅帧率
			const frames = 180;
			let low = Infinity, high = -Infinity;
			const start = await new Promise<number>(resolve => requestAnimationFrame(resolve));
			let end = start;
			for(let i = 0; i < frames; i++) {
				const delta = i % 10 < 5 ? -1 : 1;
				canvas.dispatchEvent(new WheelEvent("wheel", {
					ctrlKey: !pan, deltaX: pan ? -delta * 20 : 0, deltaY: pan ? 0 : delta * 80,
					clientX: 600, bubbles: true, composed: true, cancelable: true
				}));
				end = await new Promise<number>(resolve => requestAnimationFrame(resolve));
				const value = pan ? Number(bar.getAttribute("aria-valuenow")) : parseFloat(thumb.style.width);
				low = Math.min(low, value);
				high = Math.max(high, value);
			}
			if (!(high > low)) throw new Error(pan ? "采样期间视窗未平移" : "采样期间视窗未缩放");
			result[pan ? "pan" : "zoom"] = frames * 1000 / (end - start);
		}
		return result;
	});
	const p95 = await page.evaluate(async () => {
		const samples: number[] = [];
		for(let i = 0; i < 24; i++) {
			const index = 1 + i % 6;
			const row = document.querySelector<HTMLElement>('[data-entity="e' + index + '"]')!;
			const at = performance.now();
			row.click();
			while(document.querySelector("#detail h2")?.textContent !== "检查 " + index){
				if(performance.now() - at > 5000) throw new Error("检查器未切换");
				await new Promise<number>(resolve => requestAnimationFrame(resolve));
			}
			samples.push(performance.now() - at);
		}
		return samples.sort((a, b) => a - b)[22]!;
	});
	t.diagnostic("浏览器选择至详情 P95 " + p95.toFixed(1) + " ms，连续缩放 " + fps.zoom.toFixed(1) + " FPS，连续平移 " + fps.pan.toFixed(1) + " FPS");
	await page.locator("#events").press("End");
	await page.locator("#detail h2").filter({ hasText: /^检查 99999$/ }).waitFor();
	assert.equal(pages.at(-1)?.searchParams.get("offset"), "99800");

	// 失败与拒绝均为异常，筛选和跳转使用相同口径
	await page.getByRole("button", { name: "仅看异常" }).click();
	await page.locator('.page-nav[aria-busy="false"]').waitFor();
	await page.locator("#events").press("Home");
	await page.getByRole("button", { name: "下一项异常" }).click();
	await page.locator("#detail h2").filter({ hasText: /^检查 1$/ }).waitFor();
	assert.deepEqual(errors, []);
});

test("浏览器语言、扩展词典与稳定链接共用会话定位，离线切换时保留原文和筛选", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "en-GB", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const failures: string[] = [];
	page.on("pageerror", e => failures.push(e.message));
	page.on("request", request => {
		if (!request.url().startsWith(url) && !request.url().startsWith("data:")) failures.push(request.url());
	});

	// 只给扩展词典提供一个按钮名称，其他项目必须逐项使用英语
	await page.route("**/api/languages*", route => route.fulfill({ json: [
		{ name: "Français", locale: "fr", messages: { "web.settings": "Paramètres" } }
	] }));
	await page.goto(url);
	const frame = page.frameLocator("iframe");
	const text = /关卡编辑器在负坐标区域/;
	await page.getByRole("list", { name: "Conversation messages" }).getByText(text).waitFor();
	await frame.locator("canvas").first().waitFor();
	await frame.locator("aside").getByText("Test commands · Execution attempt", { exact: true }).waitFor();
	await page.getByRole("tab", { name: "Events", exact: true }).click();
	const query = page.locator("#query");
	await query.fill("type:message.user");
	const current = page.locator('#events [data-entity="ask"][aria-selected="true"]');
	await current.waitFor();
	const hash = new URL(page.url()).hash;
	assert.match(hash, /tab=events/);

	// 同一标签页内即时切换语言，旧的文档和选中对象不应失效
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("menuitem", { name: "Display language" }).click();
	await page.getByRole("menuitemradio", { name: "简体中文" }).click();
	await page.getByRole("tab", { name: "事件", selected: true }).waitFor();
	await frame.locator("aside").getByText("测试命令 · 执行尝试", { exact: true }).waitFor();
	assert.equal(await query.inputValue(), "type:message.user");
	assert.match(await current.innerText(), text);
	assert.equal(new URL(page.url()).hash, hash);
	await page.getByRole("button", { name: "设置", exact: true }).click();
	await page.getByRole("menuitem", { name: "显示语言" }).click();
	await page.getByRole("menuitemradio", { name: "Français" }).click();
	await page.getByRole("button", { name: "Paramètres", exact: true }).waitFor();
	await page.getByRole("tab", { name: "Events", selected: true }).waitFor();

	// 刷新后仍使用显式偏好，链接始终以稳定视图标识定位同一条证据
	const linked = new URLSearchParams(hash.slice(1));
	assert.equal(linked.get("tab"), "events");
	linked.set("inspect", "evidence");
	await page.goto("about:blank");
	await page.goto(url + "#" + linked);
	await page.getByRole("button", { name: "Paramètres", exact: true }).waitFor();
	await page.getByRole("tab", { name: "Evidence", selected: true }).waitFor();
	await current.waitFor();
	assert.match(await current.innerText(), text);
	assert.deepEqual(failures, []);
});

test("并行同名代理在合并、展开和反向定位时保留真实调用，切换输入和输出后堆叠柱可选中原响应", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "insights-parallel-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "parallel-test", version: "1.0.0",
		agentInsights: { id: "parallel-test", apiVersion: 2, entry: "index.ts" } }));

	// 两个同名代理同时执行 Read，只有第二个失败，子调用与派发均给出同钟真实终点
	writeFileSync(join(root, "index.ts"), `export default {
		id: "parallel-test", name: "并行派发", apiVersion: 2, version: "1.0.0",
		messages: { input: { args: {}, defaultMessage: "Input", context: "Input tokens", translations: { zh: "输入" } },
			output: { args: {}, defaultMessage: "Output", context: "Output tokens", translations: { zh: "输出" } } },
		contributes: { metrics: [
			{ id: "tokens.input", label: { key: "input" }, mode: "delta", unit: "token", aggregation: "sum" },
			{ id: "tokens.output", label: { key: "output" }, mode: "delta", unit: "token", aggregation: "sum" }
		] },
		source: {
			async *discover() { yield { id: "parallel", label: { raw: "并行回归" }, entries: [{ id: "pair" }] }; },
			async *open(ctx) {
				await ctx.json("package.json");
				const ref = ctx.evidence("package.json");
				const dispatch = (id, start, end) => ({ evidence: [ref], facts: [{
					id: "dispatch-" + id, role: "execution", unit: "task", lifecycle: "ended", evidence: [0],
					action: { kind: "agent.delegate" }, start: { clock: "unix", ms: start }, end: { clock: "unix", ms: end }
				}] });
				const scope = { stream: "batch", segment: "current", history: "current" };
				const rows = [
					["start", "event", "开始", 0], ["a", "agent", "Explore", 1000, 7000],
					["b", "agent", "Explore", 1500, 7500], ["ra", "tool", "Read", 2500, 3500],
					["rb", "tool", "Read", 2500, 3500], ["main", "message.assistant", "主线响应", 5000],
					["child", "message.assistant", "并行响应", 5000], ["end", "event", "结束", 10000]
				];
				yield {
					entities: rows.map(([id, kind, title, start, end], sequence) => ({ id, kind, label: { raw: title }, scope, sequence, start, ...(end && { end }),
						type: end ? "span" : "event", status: id === "rb" ? "failed" : "success", ...(kind === "agent" ? dispatch(id, start, end) : { evidence: [] }) })),
					relations: [["a", "ra"], ["b", "rb"], ["b", "child"]].map(([from, to]) => ({ from: { type: "entity", id: from },
						to: { type: "entity", id: to }, basis: "nativeReference", kind: "contains", confidence: "confirmed" })),
					measurements: ["main", "child"].flatMap((subject, i) => [
						{ id: "input-" + i, subject, scope: subject, metric: "tokens.input", value: i ? 321 : 654, mode: "delta", unit: "token" },
						{ id: "output-" + i, subject, scope: subject, metric: "tokens.output", value: i ? 44 : 249, mode: "delta", unit: "token" }
					])
				};
			}
		}
	}`);
	const url = await startCliServer(t, ["plugin", "dev", root, "--root", root], root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(5000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const frame = page.frameLocator("iframe");
	const agent = frame.locator('[data-visual="agent"]');
	const canvas = frame.locator("canvas");
	const toggle = agent.getByRole("button");
	const bar = frame.locator("#scrollbar");
	await toggle.waitFor();
	assert.equal(await toggle.getAttribute("aria-expanded"), "false");
	assert.ok(await agent.evaluate(row => row.classList.contains("error")));

	/**
	 * 按时间轴上可见条带的相对位置点击，避开轨道文字和边框
	 * @param row 目标轨道
	 * @param x 全局时间占比
	 * @param y 轨道内部高度占比
	 */
	async function point(row: Locator, x: number, y: number) {
		const line = (await row.boundingBox())!, box = (await canvas.boundingBox())!;
		await page.mouse.click(box.x + x * box.width, line.y + y * line.height);
	}

	/**
	 * 从实际选中行核对调用身份，同名时不能单凭详情标题判断
	 * @param id 合成样本的原始标识
	 */
	const selected = (id: string) => page.locator('#events [data-entity="' + id + '"][aria-selected=true]').waitFor();

	// 紧凑时先点第一个调用，再点右端的 +1 展开，第二行应能独立选中
	await point(agent, .30, .5);
	await selected("ra");
	await point(agent, .965, .5);
	await frame.locator('div[data-visual="agent"] button[aria-expanded="true"]').waitFor();
	await point(agent, .30, .75);
	await selected("rb");
	await page.getByRole("button", { name: "还原时间轴面板" }).click();
	await point(agent, .60, .5);
	await selected("b");
	await page.locator('#events [data-entity="ra"]').click();
	await point(agent, .60, .5);
	await selected("a");
	assert.equal(await bar.getAttribute("aria-disabled"), "true");
	await page.locator(".exceptions").filter({ hasText: "异常 1" }).waitFor();

	// 在相同的时间区间切换指标，检查悬浮合计和候选读数均未复用另一指标的缓存
	const dialog = page.getByRole("dialog", { name: /选择活动/ });
	for (const [mode, tip, main, child, id] of [
		["input", /输入 Token.*975 Token.*654.*321$/, 654, 321, "main"],
		["output", /输出 Token.*293 Token.*249.*44$/, 249, 44, "child"]
	] as const) {
		if (mode === "output") await frame.locator('[data-visual="input"] select').selectOption(mode);
		const usage = frame.locator('[data-visual="' + mode + '"]');
		const area = (await usage.boundingBox())!, box = (await canvas.boundingBox())!;
		await canvas.hover({ position: { x: box.width * .51, y: area.y - box.y + area.height / 2 } });
		await frame.locator("#tooltip").filter({ hasText: tip }).waitFor();
		await point(usage, .51, .5);
		const primary = dialog.getByText("主助手 " + main + " Token", { exact: true });
		const delegated = dialog.getByText("子代理 " + child + " Token", { exact: true });
		await primary.waitFor();
		await delegated.waitFor();
		await (id === "main" ? primary : delegated).click();
		await selected(id);
	}
	assert.deepEqual(errors, []);
});

test("视窗边缘按实际成员命中重叠条，离屏输出不参与点击，键盘定位保留倍率", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ viewport: { width: 1000, height: 260 } });
	await page.goto(url + "flame/index.html");
	const canvas = page.locator("canvas");
	await page.evaluate(() => {
		const api = (window as typeof window & TFlameWindow).flame;

		// 前七层占满窗口，第八层两项重叠，前一项和两次模型读数均落在窗口左侧
		const busy = Array.from({ length: 7 }, (_, id) => ({ id: "task-" + id, title: "任务", start: 0, end: 1000 }));
		const samples = [599.8, 599.9].map(start => ({ id: "m-" + start, title: "响应", start, end: start, value: 10 }));
		api.mount({ full: [0, 1000], sequence: false, tracks: [
			{ key: "output", title: "输出", visual: "output", entries: samples },
			{ key: "command", title: "任务", visual: "command", entries: [...busy,
				{ id: "early", title: "先结束", start: 0, end: 400 },
				{ id: "late", title: "后结束", start: 300, end: 1000 }] },
		] }, {
			/**
			 * 记录点选的唯一活动
			 * @param id 命中的活动标识
			 */
			select(id) { document.body.dataset.selection = id; },

			/**
			 * 记录重叠候选，便于区分误命中与单选
			 * @param ids 同一指针位置命中的活动标识
			 */
			cluster(ids) { document.body.dataset.selection = ids.join(","); },

			/**
			 * 记录键盘定位产生的视窗
			 * @param view 当前时钟的可见区间
			 */
			window(view) { document.body.dataset.view = view.join(","); },

			/** 测试不放大面板 */
			expand() {},

			/** 测试不请求预览 */
			hover() {},

			/** 测试不框选区间 */
			range() {}
		});
		api.setState({ light: true, expanded: false, marks: [], selected: "", window: [600, 900] });
	});
	const box = (await canvas.boundingBox())!;
	const output = (await page.locator('[data-visual="output"]').boundingBox())!;
	const commands = (await page.locator('[data-visual="command"]').boundingBox())!;
	const result = page.locator("body");
	await canvas.click({ position: { x: 1, y: output.y + output.height / 2 } });
	assert.equal(await result.getAttribute("data-selection"), null);
	await canvas.click({ position: { x: box.width / 2, y: commands.y + commands.height * 15 / 16 } });
	assert.equal(await result.getAttribute("data-selection"), "late");
	await canvas.press("End");
	assert.equal(await result.getAttribute("data-view"), "150,450");
});
