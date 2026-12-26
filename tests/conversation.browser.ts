import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import type { Locator } from "playwright-core";
import { openPage } from "./browser.js";
import { startWorkbench } from "./cli-server.js";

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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1440, height: 900 } });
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

	// 首次打开需要发现目录并索引五千项活动，单独等待快照发布，避免占用后续界面交互的等待时间
	const opened = performance.now();
	const [snapshot] = await Promise.all([
		page.waitForResponse("**/api/open?*", { timeout: 30_000 }),
		page.goto(url),
	]);
	if (!snapshot.ok()) assert.fail("打开会话失败 " + await snapshot.text());

	// 首次进入仅显示对话和摘要，前置上下文、失败命令和子代理输入均不占用正文行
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

	// 目录先显示当前页的发言，等末页回复出现再核对完整目录，避免漏检异步补入的子代理消息
	await page.getByRole("button", { name: "消息目录", exact: true }).click();
	const answer = directory.locator('[data-message="' + ids.answer + '"]').filter({ hasText: "文本标识检查已完成" });
	await answer.waitFor();
	await directory.locator("[data-message]").filter({ hasText: "检查复用文本标识" }).waitFor();
	assert.doesNotMatch(await directory.innerText(), /子代理专属|我先检查模板引用|AGENTS\.md/);

	// 进度按需显示，最终回复没有时间戳也必须可定位
	await directory.getByRole("checkbox", { name: "包含进度" }).check();
	await directory.locator("[data-message]").filter({ hasText: "我先检查模板引用" }).waitFor();
	const jump = performance.now();
	await answer.click();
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1440, height: 900 } });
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
	const page = await openPage(t, { locale: "zh-CN", viewport: { width: 1440, height: 900 } });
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
