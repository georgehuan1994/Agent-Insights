import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { create } from "tar";
import { managedServer } from "./managed-server.js";

test("管理中心在真实浏览器中上传、授权、卸载、恢复、切换语言并检查更新", { timeout: 60_000 }, async t => {
	const executablePath = [
		process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
		"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium",
		"/usr/bin/google-chrome", chromium.executablePath(),
	].find(file => file && existsSync(file));
	assert.ok(executablePath);
	const { url, root, cli } = await managedServer(t);
	const file = join(root, "example.tgz");
	await create({ file, cwd: "examples/my-agent", gzip: true, prefix: "package/" }, ["index.ts", "package.json"]);
	const browser = await chromium.launch({ executablePath });
	t.after(() => browser.close());
	const page = await browser.newPage({ locale: "en-US" });
	page.setDefaultTimeout(6500);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	page.on("dialog", dialog => {
		if (dialog.message().includes("SHA-256")) assert.match(dialog.message(), /my-agent@0.1.0[\s\S]*[a-f0-9]{64}/);
		void dialog.accept();
	});
	await page.goto(url);
	await page.locator("#show-plugin").click();
	await page.locator(".manage-open").click();
	const panel = page.locator(".manage");

	/**
	 * 通过本地化名称选择管理动作
	 * @param name 按钮可见文本
	 */
	const button = (name: string) => panel.getByRole("button", { name, exact: true });
	await panel.locator("article").first().waitFor();
	assert.equal(await panel.locator("article").count(), 4);
	await panel.locator("input[type=file]").setInputFiles(file);
	const example = panel.locator('[data-id="my-agent"]');
	await example.getByText("Enable", { exact: true }).click();
	await example.getByText("Disable", { exact: true }).waitFor();
	assert.match(cli("--lang", "en", "plugin", "list"), /my-agent Enabled/);
	await example.getByText("Uninstall", { exact: true }).click();
	await example.waitFor({ state: "detached" });

	// 全部预装插件卸载后，刷新页面仍须能通过管理入口恢复
	for (const id of ["codex", "claude", "copilot", "ued"]) {
		const item = panel.locator('[data-id="' + id + '"]');
		await item.getByText("Uninstall", { exact: true }).click();
		await item.waitFor({ state: "detached" });
	}
	await page.reload();
	await page.locator("#show-plugin").click();
	await page.locator(".manage-open").click();
	await button("Marketplace").click();
	await panel.locator("article").filter({ hasText: "Codex" }).getByText("Restore bundled version").click();
	await panel.locator('[data-id="codex"]').waitFor();
	await button("Marketplace").click();
	await panel.locator("article").filter({ hasText: "日本語" }).getByText("Install", { exact: true }).click();
	await panel.getByText(/Installed · 0.1.0/).waitFor();
	await button("Languages").click();
	await panel.locator("select").selectOption("ja");
	await button("インストール済み").waitFor();
	await panel.locator("select").selectOption("zh-CN");
	await button("更新").click();
	await button("检查更新").click();
	await panel.getByText("尚未检查").waitFor({ state: "detached" });
	await panel.getByText("自动更新官方插件", { exact: true }).click();
	await panel.locator('fieldset:not([disabled])').waitFor();
	assert.equal(JSON.parse(cli("settings")).plugins, true);
	assert.equal(await panel.getByRole("alert").count(), 0);
	assert.deepEqual(errors, []);
});
