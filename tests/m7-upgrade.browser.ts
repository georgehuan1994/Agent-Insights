import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { launchBrowser } from "./browser.js";
import { startCliServer } from "./cli-server.js";
import { copilotV5 } from "./fixtures/m0/copilot.js";

test("M7 旧安装启动时保留 VS Code 会话置顶和用户选择，暂停不兼容的外部模块", { timeout: 35_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m7-pins-"));
	const home = join(root, "profile");
	const vscode = join(root, "vscode");
	const data = copilotV5();
	for (const [key, content] of Object.entries(data)) {
		const file = join(vscode, key);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	}

	// 旧外部插件已启用且原摘要仍正确，启动与列举都必须在导入前阻止执行
	const marker = join(root, "unexpected");
	const code = 'import {writeFileSync} from "node:fs";writeFileSync(' + JSON.stringify(marker) + ',"loaded")';
	const digest = createHash("sha256").update(code).digest("hex");
	const module = join(home, "plugins", "legacy-" + digest + ".mjs");
	mkdirSync(dirname(module), { recursive: true });
	writeFileSync(module, code);
	const prior = JSON.stringify([
		{ id: "legacy", name: "legacy", apiVersion: 1, version: "1.0.0", source: "local", module, digest, enabled: true },
		{ id: "codex", name: "@agent-insights/plugin-codex", apiVersion: 1, version: "1.0.0", source: "official",
			module: "old", digest: "", bundled: true, enabled: false },
		{ id: "claude", name: "@agent-insights/plugin-claude-code", apiVersion: 1, version: "1.0.0", source: "official",
			module: "old", digest: "", bundled: true, enabled: false, removed: true },
	]);
	const settings = JSON.stringify({ locale: "en", check: false, app: false, plugins: true, languages: false });
	writeFileSync(join(home, "plugins.json"), prior);
	writeFileSync(join(home, "settings.json"), settings);
	const url = await startCliServer(t, [], root, {
		...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: resolve("market.json"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), UED_HOME: join(root, "ued"),
		COPILOT_HOME: join(root, "copilot"), VSCODE_USER_HOME: vscode,
	});

	// 旧版以各数据根的真实目录构造入口键，少数摘要以十六进制保存
	const id = "workspaceStorage/demo/v5";
	const key = createHash("sha256").update(JSON.stringify(["copilot", vscode, id, id])).digest();
	const other = createHash("sha256").update("another session").digest("base64url");
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "en-US", viewport: { width: 1520, height: 920 } });
	page.setDefaultTimeout(8000);
	await page.addInitScript(pins => {
		if (!localStorage.getItem("ai.pins")) localStorage.setItem("ai.pins", JSON.stringify(pins));
	}, [key.toString("hex"), other]);
	await page.goto(url);
	const pinned = page.locator(".sessions .folder").filter({ hasText: "Pinned" });
	await pinned.waitFor();
	assert.equal(await page.locator(".session [data-entry]").first().getAttribute("data-entry"), key.toString("base64url"));
	assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("ai.pins")!)), [key.toString("base64url"), other]);
	await page.reload();
	await pinned.waitFor();

	// 界面给出升级说明，官方禁用与卸载仍生效，整个浏览过程不改写旧配置或会话
	await page.locator("#show-plugin").click();
	await page.locator(".manage-open").click();
	const panel = page.locator(".manage");
	await panel.locator('[data-id="legacy"]').filter({ hasText: /API 2/ }).waitFor();
	assert.ok(await panel.locator('[data-id="codex"]').getByText("Disabled", { exact: true }).isVisible());
	assert.equal(await panel.locator('[data-id="claude"]').count(), 0);
	assert.equal(existsSync(marker), false);
	assert.equal(readFileSync(join(home, "settings.json"), "utf8"), settings);
	assert.equal(readFileSync(join(home, "plugins.json"), "utf8"), prior);
	for (const [key, content] of Object.entries(data)) assert.equal(readFileSync(join(vscode, key), "utf8"), content);
});
