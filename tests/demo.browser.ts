import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { openPage } from "./browser.js";
import { startWorkbench } from "./cli-server.js";

test("演示工作台区分会话客户端，展示 UED 关联和 VS Code 聊天的文件修改", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t, ["--demo"]);
	const screenshot = process.env.INSIGHTS_SCREENSHOT;

	// 文档截图为上下文占用、压缩和轮次留出整行，在压缩后的修改活动上展示测试失败和代码变更
	const page = await openPage(t, { locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1680, height: screenshot ? 1004 : 940 },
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

	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1366, height: 768 } });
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

	// 关闭会话浏览器只影响本页，刷新后重新展开并保留主题
	await button("关闭会话浏览器").click();
	await page.locator(".library").waitFor({ state: "detached" });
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

test("浏览器语言、扩展词典与稳定链接共用会话定位，离线切换时保留原文和筛选", { timeout: 30_000 }, async t => {
	const url = await startWorkbench(t);
	const page = await openPage(t, { locale: "en-GB", viewport: { width: 1366, height: 768 } });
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
