import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";
import { compactionLog, compactionSession } from "./fixtures/compaction.js";

/**
 * 在隔离的 Claude 目录打开指定的压缩样本
 * @param t 用于回收会话目录和本机服务的测试上下文
 * @param log 仅包含合成记录的 JSONL 文本
 */
function openCompactionSession(t: TestContext, log: string) {
	const root = mkdtempSync(join(tmpdir(), "ai-compaction-web-"));
	const project = join(root, "claude", "projects", "D--demo");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, compactionSession + ".jsonl"), log);
	return startCliServer(t, [], root, {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "insights"), VSCODE_USER_HOME: join(root, "Code", "User"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
		COPILOT_HOME: join(root, "copilot"), UED_HOME: join(root, "ued")
	});
}

test("Codex 演示会话从压缩区间打开检查器，估算读数不显示精确降幅", { timeout: 30_000 }, async t => {
	const url = await startCliServer(t, ["--demo"]);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(7000);
	await page.goto(url);
	await page.locator("#catalog .session-action").filter({ hasText: "消除阴影级联切换亮边" }).click();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	await frame.locator('[data-track-part="context"]').waitFor();
	assert.equal(await frame.locator('[data-track-part="cumulative"]').count(), 0);

	// 同一条压缩有开始、检查点和完成通知，事件列表与时间轴都应指向可阅读的检查点
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await frame.getByRole("button", { name: "定位下一次压缩" }).click();
	const detail = page.locator("#detail .compaction-details");
	await detail.locator(".compaction-summary pre").filter({ hasText: "ShadowResolve.cpp" }).waitFor();
	const facts = await detail.locator(".compaction-facts").innerText();
	assert.match(facts, /约 1,860/);
	assert.match(facts, /耗时 6 s/);
	assert.doesNotMatch(facts, /%|释放/);
	await detail.locator(".retained-list summary").click();
	await detail.locator(".retained-message pre").filter({ hasText: "相机沿栈桥" }).waitFor();
	await page.locator('#events [aria-selected="true"][data-kind="compaction"]').waitFor();
	if (process.env.INSIGHTS_CODEX_COMPACTION_SCREENSHOT) await page.screenshot({ path: process.env.INSIGHTS_CODEX_COMPACTION_SCREENSHOT });
});

test("压缩活动默认展开摘要，保留清单按需读取并可跳到原消息", { timeout: 30_000 }, async t => {
	const url = await openCompactionSession(t, compactionLog());
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai", viewport: { width: 1680, height: 940 } });
	page.setDefaultTimeout(6500);
	const errors: string[] = [];
	const requests: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	page.on("request", request => {
		if (request.url().includes("retainedOffset=")) requests.push(request.url());
	});

	// 从默认操作清单选择同一条压缩，确保它没有进入辅助记录折叠组
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	const activity = page.locator('#events [data-entity][data-kind="compaction"]');
	await activity.filter({ hasText: "75%" }).click();
	assert.equal(await activity.count(), 1);
	const detail = page.locator("#detail");
	const summary = detail.locator(".compaction-summary pre");
	await summary.waitFor();
	assert.match(await summary.innerText(), /已经定位重复点击。\n下一步检查焦点。/);
	assert.doesNotMatch(await detail.innerText(), /sample-secret-value/);
	assert.match(await detail.locator(".compaction-change").innerText(), /释放 144,000 Token（75%）/);
	assert.equal(requests.length, 0);

	// 压缩前的回复没有列入保留清单，点击第二条应回到原提问
	await detail.locator(".retained-list summary").click();
	const messages = detail.locator(".retained-message");
	await messages.nth(1).waitFor();
	assert.equal(requests.length, 1);
	assert.deepEqual(await messages.locator("pre").allInnerTexts(), ["检查菜单关闭行为", "保留键盘操作"]);
	if (process.env.INSIGHTS_COMPACTION_SCREENSHOT) await page.screenshot({ path: process.env.INSIGHTS_COMPACTION_SCREENSHOT });
	await messages.nth(1).getByRole("button", { name: "定位原活动" }).click();
	await detail.locator(".compaction-details").waitFor({ state: "detached" });
	await page.locator('#events [aria-selected="true"]').filter({ hasText: "保留键盘操作" }).first().waitFor();
	assert.deepEqual(errors, []);
});

test("同一时刻的压缩候选逐页补读，末页能打开独立摘要", { timeout: 30_000 }, async t => {
	// 让候选数超过单次查询上限，只有最后一个边界带有可追溯的摘要
	const records = [
		{ type: "user", uuid: "q", cwd: "D:\\demo", timestamp: "2026-01-02T03:04:00Z", message: { content: "验证压缩定位" } },
		...Array.from({ length: 225 }, (_, i) => ({
			type: "system", uuid: "mark-" + i, subtype: "compact_boundary", timestamp: "2026-01-02T03:04:01Z",
			compactMetadata: { preTokens: 10_000 + i, postTokens: 100 + i, preservedSegment: { anchorUuid: "summary-" + i } }
		})),
		{ type: "user", uuid: "summary-224", timestamp: "2026-01-02T03:04:02Z", isCompactSummary: true,
			message: { content: "候选列表末项摘要" } }
	];
	const log = records.map(row => JSON.stringify({ sessionId: compactionSession, ...row })).join("\n") + "\n";
	const url = await openCompactionSession(t, log);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "zh-CN" });
	page.setDefaultTimeout(7000);
	const offsets: string[] = [];
	page.on("request", request => {
		const query = new URL(request.url()).searchParams;
		if (query.get("tokenView") === "members") offsets.push(query.get("offset") ?? "");
	});

	// 每次展开只读取尚未显示的候选，选中最后一项时不能误开第一条聚合代表
	await page.goto(url);
	await page.getByRole("tab", { name: "事件", exact: true }).click();
	await page.frameLocator('iframe[title="执行轨道"]').getByRole("button", { name: "定位下一次压缩" }).click();
	const picker = page.getByRole("dialog", { name: /选择压缩活动/ });
	const members = picker.locator("button.stretch");
	for (const size of [80, 160]) {
		await members.nth(size - 1).waitFor();
		assert.equal(await members.count(), size);
		await picker.getByRole("button", { name: "显示更多" }).click();
	}
	await members.nth(224).click();
	await page.locator("#detail .compaction-summary pre").filter({ hasText: "候选列表末项摘要" }).waitFor();
	assert.deepEqual(offsets, ["0", "80", "160"]);
});
