import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { openPage } from "./browser.js";
import { startWorkbench } from "./cli-server.js";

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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1366, height: 768 } });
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
	for (const name of ["客户端", "代理", "项目", "时间", "状态"]) {
		await filters.getByText(name, { exact: true }).click();
		assert.equal(await filters.locator("select:open").count(), 0);
	}
	assert.ok(await filters.isVisible());
	assert.equal(await client.inputValue(), "");

	// 快捷按钮与下拉菜单双向同步，选中按钮不再通过内阴影绘制底部高亮线
	const agent = filters.getByRole("combobox", { name: "代理", exact: true });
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 980 } });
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 980 } });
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
	await page.locator('#detail [data-endpoint="receipt"]').getByText("上报耗时 900 ms", { exact: true }).waitFor();
	await page.locator('#detail [data-endpoint="invocation"]').getByText("响应耗时 2,000 ms", { exact: true }).waitFor();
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1680, height: 980 } });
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1440, height: 880 }, deviceScaleFactor: 1.375 });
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
