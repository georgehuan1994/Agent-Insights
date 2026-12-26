import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchBrowser } from "./browser.js";
import { createActivitySession } from "./fixtures/activity.js";
import { managedServer } from "./managed-server.js";

test("对话合并逆序回执，按原始 ID 跳转并按需展开辅助记录和命令", { timeout: 45_000 }, async t => {
	const { url, root } = await managedServer(t);
	const { reference, example, command } = createActivitySession(root);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1840, height: 1280 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	const chat = page.locator("#events");
	await chat.locator(".process-toggle").filter({ hasText: "verification.md" }).click();

	// 同一目录前缀超过属性截断长度，回执先后顺序与两个调用相反
	const reads = chat.locator(".operation").filter({ hasText: "读取文件" });
	await reads.nth(1).waitFor();
	assert.deepEqual(await reads.locator(".file-path").allTextContents(), [reference, example]);
	assert.match(await reads.first().locator(".operation-result").innerText(), /第 1–49 行/);
	assert.match(await reads.last().locator(".operation-result").innerText(), /第 1–37 行/);
	const first = reads.first();
	const request = await first.locator(".operation-title").getAttribute("data-request");
	const result = await first.locator(".operation-result").getAttribute("data-result");
	assert.ok(request && result && request !== result);
	await first.locator(".operation-result").click();
	await page.locator("#detail h2").filter({ hasText: "读取文件结果" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), result);
	await page.keyboard.press("Alt+2");
	await page.locator('.event[aria-selected=true][data-entity="' + result + '"]').waitFor();
	await page.keyboard.press("Alt+1");
	await first.locator(".operation-title").click();
	await page.locator("#detail h2").filter({ hasText: "读取文件" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), request);

	// 左右键切换同一行的查看目标，回车不能被原先有焦点的标题按钮抢走
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("Enter");
	await page.locator("#detail h2").filter({ hasText: "读取文件结果" }).waitFor();
	assert.equal(await first.getAttribute("data-entity"), result);
	await page.keyboard.press("ArrowLeft");
	await first.and(page.locator('[data-entity="' + request + '"]')).waitFor();

	// 统计来自提醒本身，折叠不影响检索，定位命中后仍可核对源记录
	const group = chat.locator(".auxiliary-toggle").filter({ hasText: "辅助记录 3 条" });
	await group.filter({ hasText: "14,964,070" }).waitFor();
	assert.equal(await group.getAttribute("aria-expanded"), "false");
	await group.click();
	const marker = chat.locator(".process-activity").filter({ hasText: "atis-latch" });
	await marker.waitFor();
	await group.click();
	await marker.waitFor({ state: "detached" });
	const query = page.locator("#query");
	await query.fill("atis-latch");
	await marker.and(page.locator('[data-search="hit"]')).waitFor();
	await page.getByRole("button", { name: "清除筛选", exact: true }).click();
	await marker.waitFor({ state: "detached" });

	// 长脚本通过独立按钮获取完整原文，过程中保留原始选择和链接
	const script = chat.locator(".operation").filter({ hasText: "Agent 说明 · 核对回顾任务的配置引用" });
	const toggle = script.locator(".expand-command");
	await toggle.waitFor();
	const link = page.url();
	const code = script.locator("code");
	assert.notEqual(await code.textContent(), command);
	await toggle.click();
	await code.filter({ hasText: command }).waitFor();
	assert.equal(page.url(), link);
	await toggle.click();
	assert.equal(await toggle.getAttribute("aria-expanded"), "false");
	assert.equal(await first.getAttribute("data-entity"), request);
	await query.fill("verification.md");
	await reads.last().locator(".file-path mark").waitFor();
	assert.deepEqual(await reads.locator(".file-path mark").allTextContents(), ["verification.md", "verification.md"]);
	assert.equal(await reads.locator('.operation-result[data-search="hit"]').count(), 2);
	assert.equal(await reads.locator(".match-excerpt").count(), 0);
	assert.deepEqual(errors, []);
});

test("Codex 命令和脚本分别显示用途，正文预览两行，选中时展开并保留手动选择", { timeout: 45_000 }, async t => {
	const { url, root } = await managedServer(t);
	const folder = join(root, "codex", "sessions", "2026", "01", "02");
	const thread = "019b6000-1111-7000-8000-000000000021";

	// 解释器路径本身已超过列表预览上限，必须先提取脚本才能看见实际命令
	const executable = "C:\\Program Files\\WindowsApps\\" + "DemoRuntime_1.0.0_x64\\".repeat(10) + "pwsh.exe";
	const command = [executable, "-NoProfile", "-Command", [
		"Get-ChildItem -Path .\\src -Recurse |",
		"  Where-Object Extension -eq '.ts' |",
		"  Sort-Object LastWriteTime -Descending |",
		"  Select-Object -First 10 FullName"
	].join("\n")];

	// exec 的末行在预览之外，执行项也有独立标识，不应合并为同一条活动
	const input = [
		"const matches = ALL_TOOLS.filter(t =>",
		'  t.name.endsWith("read_thread") ||',
		'  t.name.endsWith("set_thread_title")',
		")",
		'const note = "' + "long-script-".repeat(14) + '"',
		"text(matches)"
	].join("\n");

	// 这段单行脚本短于摘要上限，窄栏恰好折为三行，加宽后只占两行
	const single = 'text("' + "preview ".repeat(16) + '")';

	// 脚本中的命令和相邻的实际执行没有关联键，故意使用两个不同的 Git 操作以区分各自的用途
	const submitted = 'text(await tools.exec_command({cmd:"git status"}))';
	const observed = ["pwsh", "-Command", "git remote -v"];
	const rows = [
		{ type: "session_meta", payload: { id: thread, cwd: "D:\\demo" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "main" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: "检查工具和源文件" } },
		{ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "wrap", input } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "main", item: {
			type: "CommandExecution", id: "list", command, status: "completed", exit_code: 0
		} } },
		{ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "wrap", output: "完成" } },
		{ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "single", input: single } },
		{ type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "status", input: submitted } },
		{ type: "event_msg", payload: { type: "item_completed", turn_id: "main", item: {
			type: "CommandExecution", id: "remote", command: observed, status: "completed", exit_code: 0
		} } },
		{ type: "response_item", payload: { type: "custom_tool_call_output", call_id: "status", output: "完成" } },
		{ type: "event_msg", payload: { type: "task_complete", turn_id: "main" } }
	];
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "rollout-2026-01-02T03-04-05-" + thread + ".jsonl"), rows.map((row, ordinal) => JSON.stringify({ ordinal, ...row })).join("\n") + "\n");
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1060, height: 1100 } });
	page.setDefaultTimeout(8000);
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	const list = page.locator("#events");
	await list.locator(".process-toggle").last().click();
	const bodies = list.locator(".command-body");
	const script = bodies.filter({ hasText: "const matches" });
	const shell = bodies.filter({ hasText: "Get-ChildItem" });
	const wrapped = bodies.filter({ hasText: single });

	// 窄栏按实际显示行数截断，保留脚本缩进，不能靠压成一行或横向溢出隐藏正文
	await shell.waitFor();
	await script.waitFor();
	await wrapped.getByRole("button", { name: "展开脚本" }).waitFor();
	assert.doesNotMatch(await shell.innerText(), /pwsh\.exe/);
	assert.ok((await script.locator("code").textContent())?.startsWith(input.split("\n").slice(0, 2).join("\n")));
	assert.deepEqual(await shell.or(script).or(wrapped).locator("code").evaluateAll(nodes => nodes.map(node =>
		node.clientHeight === 2 * parseFloat(getComputedStyle(node).lineHeight) && node.scrollWidth <= node.clientWidth + 1)), [true, true, true]);

	// 仅因自然折行产生的第三行也要能手动展开，不应改变选中项
	const link = page.url();
	await wrapped.getByRole("button", { name: "展开脚本" }).click();
	assert.ok(await wrapped.locator("code").evaluate(node => node.clientHeight === 3 * parseFloat(getComputedStyle(node).lineHeight)));
	assert.equal(page.url(), link);
	await wrapped.getByRole("button", { name: "收起脚本" }).click();

	// 手动收起当前选中项后，改变面板宽度不应使其重新展开，切走再用方向键选回才自动展开
	await shell.locator("code").click();
	await shell.locator("code").filter({ hasText: "pwsh.exe" }).waitFor();
	assert.equal(await shell.locator("code").textContent(), command.join(" "));
	await shell.getByRole("button", { name: "收起命令" }).click();
	await page.setViewportSize({ width: 1720, height: 1100 });
	await wrapped.getByRole("button", { name: "展开脚本" }).waitFor({ state: "detached" });
	assert.ok(await wrapped.locator("code").evaluate(node => node.clientHeight === 2 * parseFloat(getComputedStyle(node).lineHeight)));
	await shell.getByRole("button", { name: "展开命令" }).waitFor();
	await script.locator("code").click();
	await script.locator("code").filter({ hasText: "text(matches)" }).waitFor();
	assert.equal(await script.locator("code").textContent(), input);
	await list.press("ArrowDown");
	await shell.locator("code").filter({ hasText: "pwsh.exe" }).waitFor();

	// 键盘选择未显式传入主事实，点击同一标题补齐标识时仍应尊重本次手动收起
	const selected = list.locator('.operation-main[aria-current="true"]');
	await shell.getByRole("button", { name: "收起命令" }).click();
	await selected.locator(".operation-title").click();
	await shell.getByRole("button", { name: "展开命令" }).waitFor();
	await list.press("ArrowUp");
	await script.getByRole("button", { name: "收起脚本" }).waitFor();
	await list.press("ArrowDown");
	await shell.locator("code").filter({ hasText: "pwsh.exe" }).waitFor();

	// 上一项已自动收起，单独点击其展开按钮不改选，再切到提问时仅保留手动展开的脚本
	await script.getByRole("button", { name: "展开脚本" }).click();
	await script.locator("code").filter({ hasText: "text(matches)" }).waitFor();
	await selected.filter({ hasText: "pwsh.exe" }).waitFor();
	await list.locator(".message.user").click();
	await shell.getByRole("button", { name: "展开命令" }).waitFor();
	assert.equal(await script.locator("code").textContent(), input);

	// 脚本用途来自明确的字符串参数，独立的执行项仍按自己的原生命令翻译和展开
	const call = list.locator(".operation-main").filter({ hasText: submitted });
	const run = list.locator(".operation-main").filter({ hasText: "git remote -v" });
	assert.equal(await call.locator(".activity-title").textContent(), "执行脚本 · 查看工作区和暂存区状态");
	assert.equal(await run.locator(".activity-title").textContent(), "查看远程仓库地址");
	await call.locator(".operation-title").click();
	assert.equal(await selected.locator("code").textContent(), submitted);
	await run.locator(".operation-title").click();
	await selected.locator("code").filter({ hasText: "pwsh" }).waitFor();
	assert.equal(await selected.locator("code").textContent(), observed.join(" "));

	// 各模式交替选择调用和执行，平铺执行只列实际尝试，不额外生成脚本执行行
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	for (const [mode, button, body, original] of [
		["operations", "操作清单", script, input],
		["sequence", "逐条时序", shell, command.join(" ")],
		["tree", "切换到层级视图", script, input],
		["execution", "平铺执行", shell, command.join(" ")]
	] as const) {
		if (mode !== "operations") await page.getByRole("button", { name: button, exact: true }).click();
		await page.locator('.grid-wrap[data-mode="' + mode + '"]').waitFor();
		await body.locator("code").click();
		const code = list.locator('.event[aria-selected="true"] .command-body[data-expanded="true"] code');
		await code.filter({ hasText: original }).waitFor();
		assert.equal(await code.textContent(), original);
	}
	assert.equal(await script.count(), 0);
	assert.equal(await bodies.filter({ hasText: submitted }).count(), 0);
	assert.equal(await bodies.count(), 2);
});

test("正文和命令只遮盖凭据值，展开、复制、证据和搜索保留上下文", { timeout: 35_000 }, async t => {
	const { url, root } = await managedServer(t);
	const project = join(root, "claude", "projects", "D--demo");
	mkdirSync(project, { recursive: true });

	// 命令刻意短于列表预览上限，展开后仍要保留命令内的连续空格
	const sessionId = "123e4567-e89b-42d3-a456-426614174057";
	const question = "检查 api_key=fixture-body 之后的 public-question 配置";
	const command = "example-cli  password=fixture-command  --mode public-request";
	const output = "received secret=fixture-result status=public-result";
	const rows = [
		{ type: "user", uuid: "question", message: { content: question } },
		{ type: "assistant", uuid: "call", message: { id: "call", content: [
			{ type: "tool_use", name: "Bash", id: "check", input: { command, description: "保留普通选项" } }
		] } },
		{ type: "user", uuid: "reply", sourceToolAssistantUUID: "call", toolUseResult: { stdout: output, exitCode: 0 },
			message: { content: [{ type: "tool_result", tool_use_id: "check", content: output }] } }
	];
	writeFileSync(join(project, sessionId + ".jsonl"), rows.map(row => JSON.stringify({ sessionId, ...row })).join("\n") + "\n");
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1720, height: 1100 } });
	page.setDefaultTimeout(8000);
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);

	// 只拦截测试页内的复制，比较每处完整可见文字，不修改系统剪贴板
	await page.evaluate(() => {
		navigator.clipboard.writeText = async text => sessionStorage.setItem("copy", text);
	});
	const chat = page.locator("#events");
	const detail = page.locator("#detail");
	const body = question.replace("fixture-body", "〔内容已遮盖〕");
	const visible = command.replace("fixture-command", "〔内容已遮盖〕");
	const hidden = /fixture-(?:body|command|result)/;
	await chat.locator(".message.user").filter({ hasText: body }).click();
	await detail.getByRole("button", { name: "复制正文", exact: true }).click();
	assert.equal(await page.evaluate(() => sessionStorage.getItem("copy")), body);

	// 命令预览、原文、复制和证据都应保留凭据后的选项
	await chat.locator(".process-toggle").last().click();
	const operation = chat.locator(".operation").filter({ hasText: "public-request" });
	await operation.locator(".expand-command").click();
	await page.waitForFunction(expected => document.querySelector("#events .command-body code")?.textContent === expected, visible);
	await operation.locator(".operation-title").click();
	await detail.getByRole("button", { name: "查看command原文", exact: true }).click();
	assert.equal(await detail.locator("pre.raw-value").textContent(), visible);
	await detail.getByRole("button", { name: "复制command", exact: true }).click();
	assert.equal(await page.evaluate(() => sessionStorage.getItem("copy")), visible);
	await page.getByRole("tab", { name: "证据", exact: true }).click();
	await detail.locator(".proof").filter({ hasText: "public-request" }).waitFor();
	await detail.getByRole("button", { name: "复制证据正文" }).click();
	const evidence = await page.evaluate(() => sessionStorage.getItem("copy"));
	assert.ok(evidence && evidence.includes(visible));
	assert.doesNotMatch(evidence, hidden);
	assert.doesNotMatch(await page.locator("body").textContent() ?? "", hidden);

	// 已遮盖值不能反向检索，但同一字段末尾的普通文字仍可命中
	const query = page.locator("#query");
	const count = page.locator(".match-count");
	for (const [publicTerm, secret] of [["public-question", "fixture-body"], ["public-request", "fixture-command"], ["public-result", "fixture-result"]] as const) {
		await query.fill(publicTerm);
		await chat.locator("mark").filter({ hasText: publicTerm }).first().waitFor();
		await query.fill(secret);
		await count.filter({ hasText: /^0$/ }).waitFor();
	}
});
