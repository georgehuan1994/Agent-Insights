import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { entryKey } from "../packages/engine/workspace.js";
import { launchBrowser } from "./browser.js";
import { managedServer } from "./managed-server.js";

test("个人服务器按可见范围显示会话图片，收起工具组时只统计回执中的图片", { timeout: 45_000 }, async t => {
	const { url, root } = await managedServer(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1620, height: 1100 } });
	page.setDefaultTimeout(8000);

	// 用真实 PNG 检查浏览器解码、适应窗口和原始尺寸，宽度特意超过工作台视口
	const png = await page.evaluate(() => {
		const canvas = document.createElement("canvas");
		canvas.width = 2048;
		canvas.height = 900;
		const context = canvas.getContext("2d")!;
		context.fillStyle = "#49b";
		context.fillRect(0, 0, 2048, 900);
		return canvas.toDataURL("image/png");
	});
	const image = { type: "input_image", image_url: png };
	const clipboard = join(tmpdir(), "codex-clipboard-" + randomUUID() + ".png");
	writeFileSync(clipboard, Buffer.from(png.split(",")[1]!, "base64"), { flag: "wx" });
	t.after(() => unlinkSync(clipboard));
	const id = "019b6000-3333-7000-8000-000000000003";
	const dir = join(root, "codex", "sessions", "2026", "01", "02");
	mkdirSync(dir, { recursive: true });

	// 回执中的同图两次使用是两个真实位置，不能因操作合并显示四次或按文件内容去重
	const rows = [
		{ type: "session_meta", payload: { id, cwd: "D:\\demo", originator: "Codex Desktop" } },
		{ type: "event_msg", payload: { type: "task_started", turn_id: "turn-main" } },
		{ type: "response_item", payload: { type: "message", role: "user", content: [
			{ type: "input_text", text: "# Files mentioned by the user:\n\n## screenshot.png: D:/demo/screenshot.png\nImage attachment: true\n\n# My request:\n请检查截图并生成结果图" }, image,
			{ type: "input_image", image_url: "https://example.invalid/missing.png" },
			{ type: "local_image", path: clipboard }
		] } },
		{ type: "response_item", payload: { type: "function_call", name: "screenshot", call_id: "tool-1", arguments: "{}" } },
		{ type: "response_item", payload: { type: "function_call_output", call_id: "tool-1", output: [image, image] } },
		...Array.from({ length: 25 }, (_, index) => ({ type: "response_item",
			payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "进度 " + index }] } })),
		{ type: "response_item", payload: { type: "image_generation_call", id: "generated", status: "completed", result: png.split(",")[1] } },
		{ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-main" } }
	];
	writeFileSync(join(dir, "rollout-2026-01-02T03-04-05-" + id + ".jsonl"), rows.map((row, ordinal) =>
		JSON.stringify({ ...row, ordinal, timestamp: new Date(Date.UTC(2026, 0, 2, 3, 4, 5 + ordinal)).toISOString() })).join("\n") + "\n");

	// 只有可见的用户消息允许发起请求，折叠工具及远处的助手生图暂不加载
	const requests: string[] = [], errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	page.on("request", request => {
		const target = new URL(request.url());
		if (target.hostname === "example.invalid") errors.push(target.href);
		if (target.pathname === "/api/image") {
			if (request.headers()["x-agent-insights"] !== "1") errors.push("missing header");
			requests.push(target.searchParams.get("entity") + "/" + target.searchParams.get("index"));
		}
	});
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	const chat = page.locator("#events");
	const user = chat.locator(".message.user");
	const thumb = user.locator(".session-thumbnail button").first();
	await thumb.waitFor();

	// 界面保留 Desktop 已写入正文的附件说明，读取图片只依赖结构化图片块
	const message = await user.innerText();
	assert.ok(message.includes("screenshot.png: D:/demo/screenshot.png"));
	assert.ok(message.includes("Image attachment: true"));
	assert.doesNotMatch(message, /内容已遮盖|data:image/);
	await user.locator(".session-thumbnail").filter({ hasText: "图片不可用" }).waitFor();
	await user.locator(".image-source").filter({ hasText: "当前文件" }).waitFor();
	const group = chat.locator(".process-toggle").filter({ hasText: "2 张图片" });
	assert.equal(await group.getAttribute("aria-expanded"), "false");
	const owner = await user.getAttribute("data-entity");
	assert.deepEqual(requests.sort(), [owner + "/0", owner + "/1", owner + "/2"]);
	assert.equal(await thumb.locator("img").evaluate(async (el: HTMLImageElement) => {
		await el.decode();
		return el.naturalWidth;
	}), 320);

	// 切换大图尺寸时复用缓存，关闭后回到原缩略图且不改变当前活动或阅读位置
	const before = await chat.evaluate(el => el.scrollTop);
	const link = page.url();
	await thumb.click();
	const viewer = page.getByRole("dialog", { name: "查看图片" });
	const full = viewer.locator("img");
	const dimensions = await full.evaluate(async (el: HTMLImageElement) => {
		await el.decode();
		return { width: el.width, natural: el.naturalWidth };
	});
	assert.equal(dimensions.natural, 2048);
	assert.ok(dimensions.width < dimensions.natural);
	await viewer.getByRole("button", { name: "原始尺寸" }).click();
	assert.equal(await full.evaluate((el: HTMLImageElement) => el.width), 2048);
	await page.keyboard.press("Escape");
	await viewer.waitFor({ state: "detached" });
	await user.locator(".session-thumbnail button:focus").waitFor();
	assert.equal(await chat.evaluate(el => el.scrollTop), before);
	assert.equal(page.url(), link);
	assert.equal(requests.length, 3);

	// 工具结果只出现一组图片，事件详情可独立查看且不会重复下载同一活动
	await group.click();
	const operation = chat.locator(".operation").filter({ has: page.locator(".session-thumbnail") });
	await operation.locator(".session-thumbnail button").nth(1).waitFor();
	assert.equal(await operation.locator(".session-thumbnail").count(), 2);
	const result = operation.locator(".operation-result");
	const receipt = await result.getAttribute("data-result");
	assert.deepEqual(requests.slice(3).sort(), [receipt + "/0", receipt + "/1"]);
	await result.click();
	await page.keyboard.press("Alt+2");
	await page.locator("#detail .session-thumbnail button").nth(1).waitFor();
	assert.equal(requests.length, 5);
	await page.keyboard.press("Alt+1");
	await group.click();
	await operation.waitFor({ state: "detached" });

	// 助手生成图直到滚动到底部才被请求
	await chat.evaluate(el => { el.scrollTop = el.scrollHeight; });
	const generated = chat.locator(".message:not(.user)").filter({ has: page.locator(".session-thumbnail button") });
	await generated.waitFor();
	const generatedId = await generated.getAttribute("data-entity");

	// 不可用的图片在切回对话时允许重试，不影响已缓存原图的下载次数
	assert.deepEqual(requests.slice(5).filter(key => key !== owner + "/1"), [generatedId + "/0"]);
	assert.deepEqual(errors, []);
});

test("UED 只有宿主观察记录时从事件详情查看图片", { timeout: 35_000 }, async t => {
	const { url, root } = await managedServer(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "en", viewport: { width: 1440, height: 960 } });
	page.setDefaultTimeout(8000);

	// UED 不生成主线发言，直接用已发现的外层会话入口打开，不依赖原生产品会话
	const data = await page.evaluate(() => document.createElement("canvas").toDataURL("image/png").split(",")[1]);
	const sessionId = "fixture";
	const id = "claude~" + sessionId;
	const dir = join(root, "ued", "logs", "20260201T020304", "window-1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "acpProtocol.log"), "[00:01:02] [info] [renderer:test] [claude-code#fixture] → Request 'session/prompt' (1) params="
		+ JSON.stringify({ sessionId, prompt: [{ type: "image", mimeType: "image/png", data }] }) + "\n");
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url + "#entry=" + entryKey("ued", join(root, "ued"), id, id));

	// 切到详情仍能查看图片，关闭按钮应将焦点交回事件图片
	const thumb = page.locator("#detail .session-thumbnail button");
	await thumb.click();
	const viewer = page.getByRole("dialog", { name: "Image preview" });
	await viewer.locator(".image-surface img").waitFor();
	await viewer.getByRole("button", { name: "Close", exact: true }).click();
	await page.locator("#detail .session-thumbnail button:focus").waitFor();
});

test("重读同一快照更新当前文件，切换会话取消旧图片请求", { timeout: 35_000 }, async t => {
	const { url, root } = await managedServer(t);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1620, height: 1100 } });
	page.setDefaultTimeout(8000);

	// 两个会话同序号的消息引用同一张本机图片，切换前只改文件，不改会话记录
	const [first, second, third] = await page.evaluate(() => [100, 180, 90].map(width => {
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = 64;
		return canvas.toDataURL("image/png").split(",")[1]!;
	}));
	const clipboard = join(tmpdir(), "codex-clipboard-" + randomUUID() + ".png");
	writeFileSync(clipboard, Buffer.from(first!, "base64"), { flag: "wx" });
	t.after(() => unlinkSync(clipboard));
	const dir = join(root, "codex", "sessions", "2026", "01", "02");
	mkdirSync(dir, { recursive: true });
	for (const i of [1, 2]) {
		const id = "019b6000-3333-7000-8000-00000000000" + i;
		const rows = [
			{ type: "session_meta", payload: { id, cwd: "D:\\demo", originator: "Codex Desktop" } },
			{ type: "response_item", payload: { type: "message", role: "user", content: [
				{ type: "input_text", text: "相同图片 " + i }, { type: "local_image", path: clipboard }
			] } }
		];
		writeFileSync(join(dir, "rollout-2026-01-02T03-04-0" + i + "-" + id + ".jsonl"), rows.map(row =>
			JSON.stringify({ ...row, timestamp: "2026-01-02T03:04:0" + i + ".000Z" })).join("\n") + "\n");
	}

	/** 从命令面板重新打开当前快照，模拟用户查看已修改的文件 */
	async function reloadSnapshot() {
		await page.keyboard.press("Control+k");
		const command = page.getByPlaceholder("搜索命令、会话、活动和文件");
		await command.fill("重新读取快照");
		await command.press("Enter");
	}

	// 索引可复用时快照标识相同，也要重新读取并更新预览
	const requests: string[] = [];
	page.on("request", request => {
		const target = new URL(request.url());
		if (target.pathname === "/api/image") requests.push(target.searchParams.get("snapshot")!);
	});
	await page.request.get(url + "api/catalog?refresh=1", { headers: { "x-agent-insights": "1" } });
	await page.goto(url);
	const preview = "#events .session-thumbnail img";
	await page.waitForFunction(selector => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 100, preview);
	writeFileSync(clipboard, Buffer.from(second!, "base64"));
	await reloadSnapshot();
	await page.waitForFunction(selector => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 180, preview);
	assert.equal(requests.length, 2);
	assert.equal(requests[0], requests[1]);

	// 挂起旧图的响应，切换会话后即使服务返回旧字节也不能影响新会话
	const pending = await page.evaluateHandle(() => {
		let release!: () => void, received!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const ready = new Promise<void>(resolve => { received = resolve; });
		let signal: AbortSignal | null | undefined;
		const read = window.fetch;
		window.fetch = async (input, init) => {
			if (!String(input).startsWith("/api/image?")) return read(input, init);
			window.fetch = read;

			// 保留真实取消信号用于断言，模拟网络层在取消前已经收到旧响应
			signal = init?.signal;
			const response = await read(input, { ...init, signal: null });
			received();
			await gate;
			return response;
		};
		return {
			ready, release,

			/** 检查组件是否取消了仍在等待的原始请求 */
			get aborted() { return signal?.aborted; }
		};
	});
	await reloadSnapshot();
	await pending.evaluate(task => task.ready);
	writeFileSync(clipboard, Buffer.from(third!, "base64"));
	await page.locator('#catalog .session-action[data-entry]:not([aria-current="true"])').click();
	await page.waitForFunction(selector => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 90, preview);
	assert.equal(await pending.evaluate(task => {
		task.release();
		return task.aborted;
	}), true);
	assert.notEqual(requests.at(-1), requests[0]);
	assert.equal(await page.locator(preview).evaluate((img: HTMLImageElement) => img.naturalWidth), 90);
});
