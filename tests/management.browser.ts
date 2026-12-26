import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import type { Route } from "playwright-core";
import { create } from "tar";
import { managedServer } from "./managed-server.js";
import { openPage } from "./browser.js";

test("管理中心在真实浏览器中上传、授权、卸载、恢复、切换语言并检查更新", { timeout: 60_000 }, async t => {
	const { url, root, cli } = await managedServer(t);
	const file = join(root, "example.tgz");
	await create({ file, cwd: "examples/my-agent", gzip: true, prefix: "package/" }, ["index.ts", "package.json"]);
	const page = await openPage(t, { locale: "en-US" });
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

	// 卸载全部预装插件，构造没有可用会话的实例
	for (const id of ["codex", "claude", "copilot", "ued"]) {
		const item = panel.locator('[data-id="' + id + '"]');
		await item.getByText("Uninstall", { exact: true }).click();
		await item.waitFor({ state: "detached" });
	}
	await page.reload();

	// 首次读取实例配置失败时仍能打开设置和切换主题，重试后显示真实的更新选项
	await page.route("**/api/management*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("menuitem", { name: "Open Settings…" }).click();
	const updates = page.locator("#settings-updates");
	await updates.getByRole("alert").waitFor();
	await page.locator("#settings-common-theme").selectOption("light");
	await page.locator(".shell.light").waitFor();
	await updates.getByRole("button", { name: "Retry" }).click();
	await page.locator("#settings-check:enabled").waitFor();

	// 暂扣上一次进入设置时的响应，切回时应立即读取 CLI 的修改，迟到的旧值不能覆盖新值
	const sessionTab = page.getByRole("tab", { name: "Session Analysis" });
	const settingsTab = page.getByRole("tab", { name: "Settings", exact: true });
	await sessionTab.click();
	let capture!: (route: Route) => void;
	const pending = new Promise<Route>(resolve => {capture = resolve;});
	await page.route("**/api/management*", capture, { times: 1 });
	await settingsTab.click();
	const route = await pending;
	const previous = await route.fetch();
	await sessionTab.click();
	cli("settings", "languages", "on");
	await settingsTab.click();
	try {
		await page.locator("#settings-languages:enabled:checked").waitFor();
	} finally {
		await route.fulfill({ response: previous });
	}
	assert.ok(await page.locator("#settings-languages").isChecked());
	assert.equal(await updates.getByRole("alert").count(), 0);

	// 再次进入时断网，最后确认的值应保留且不可写，重试成功后恢复编辑
	await sessionTab.click();
	await page.route("**/api/management*", request => request.fulfill({ status: 503, json: {} }), { times: 1 });
	await settingsTab.click();
	await updates.getByRole("alert").waitFor();
	await page.locator("#settings-languages:disabled:checked").waitFor();
	await updates.getByRole("button", { name: "Retry" }).click();
	await page.locator("#settings-languages:enabled:checked").waitFor();
	await page.getByRole("button", { name: "Close Settings" }).click();

	// 空白工作台仍可通过管理中心恢复预装插件
	await page.locator("#show-plugin").click();
	await page.locator(".manage-open").click();
	await button("Marketplace").click();
	await panel.locator("article").filter({ hasText: "Codex" }).getByText("Restore bundled version").click();
	await panel.locator('[data-id="codex"]').waitFor();

	// 安装语言包后从管理中心跳到设置，往返时保留未提交的包名与市场搜索词
	await panel.getByLabel("npm package").fill("@example/draft");
	await button("Marketplace").click();
	await panel.getByRole("searchbox").fill("日本語");
	await panel.locator("article").filter({ hasText: "日本語" }).getByText("Install", { exact: true }).click();
	await panel.getByText(/Installed · 0\.2\.1/).waitFor();
	await button("Languages").click();
	assert.equal(await panel.getByRole("combobox").count(), 0);

	// 四种内置语言没有启停和卸载按钮，额外安装的同名日语包仍可独立管理
	const builtins = panel.locator("article").filter({ hasText: "Built-in" });
	assert.deepEqual((await builtins.locator("strong").allTextContents()).sort(), ["English", "日本語", "简体中文", "한국어"]);
	assert.equal(await builtins.getByRole("button").count(), 0);

	// 本地导入的第二个包与市场日语并存，优先级、停用及卸载都会更新可核对的生效来源
	const addon = { id: "addon", locale: "ja", version: "1.0.0", name: "日本語補足", messages: { "web.operationList": "操作リスト" } };
	await panel.locator('input[type="file"][accept=".json"]').setInputFiles({
		name: "addon.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(addon)),
	});
	const row = panel.locator('[data-pack="ja:addon"]');
	const base = panel.locator('[data-pack="ja:lang-ja"]');
	const conflict = panel.locator('[data-conflict="web.operationList"]');
	await panel.locator(".manage-conflicts summary").click();
	await conflict.filter({ hasText: "Active source addon" }).waitFor();
	assert.match(await conflict.innerText(), /Overridden lang-ja/);
	await base.getByRole("spinbutton").fill("10");
	await base.getByRole("button", { name: "Apply" }).click();
	await conflict.filter({ hasText: "Active source lang-ja" }).waitFor();
	await base.getByRole("button", { name: "Disable" }).click();
	await conflict.waitFor({ state: "detached" });
	await base.getByRole("button", { name: "Enable" }).click();
	await panel.locator(".manage-conflicts summary").click();
	await conflict.filter({ hasText: "Active source lang-ja" }).waitFor();
	await row.getByRole("button", { name: "Uninstall" }).click();
	await row.waitFor({ state: "detached" });
	await conflict.waitFor({ state: "detached" });
	await button("Set display language").click();
	const language = page.locator("#settings-display-language");
	await language.and(page.locator(":focus")).waitFor();
	assert.equal(await language.locator('option[value="ja"]').count(), 1);
	await language.selectOption("ja");
	await page.locator("#settings-language").getByRole("button", { name: "言語パックを管理" }).click();
	await panel.getByRole("button", { name: "言語", pressed: true }).waitFor();
	await button("インストール済み").click();
	assert.equal(await panel.getByLabel("npm パッケージ名").inputValue(), "@example/draft");
	await button("マーケット").click();
	assert.equal(await panel.getByRole("searchbox").inputValue(), "日本語");
	await button("言語").click();

	// 旧包与内置日语对卸载按钮的译法不同，借此核实启停后的实际来源和移除后的偏好
	await base.getByRole("button", { name: "削除" }).waitFor();
	await base.getByRole("button", { name: "無効にする" }).click();
	await base.getByRole("button", { name: "アンインストール" }).waitFor();
	await base.getByRole("button", { name: "有効にする" }).click();
	await base.getByRole("button", { name: "削除" }).click();
	await base.waitFor({ state: "detached" });
	await button("表示言語を設定").click();
	await language.and(page.locator(":focus")).waitFor();
	assert.equal(await language.inputValue(), "ja");
	await language.selectOption("zh-CN");

	// 手动检查仍在管理中心，定向打开更新设置时应解除遮挡目标的筛选
	const search = page.locator("#settings-search");
	await search.fill("主题");
	await page.locator(".manage-open").click();
	await button("更新").click();
	await button("检查更新").click();
	await panel.getByText("尚未检查").waitFor({ state: "detached" });
	assert.equal(await panel.getByRole("checkbox").count(), 0);
	assert.equal(await panel.getByRole("alert").count(), 0);
	await button("配置自动更新").click();
	await page.locator("#settings-check:focus").waitFor();
	assert.equal(await search.inputValue(), "");
	assert.equal(await updates.getByRole("checkbox").count(), 4);

	// 只提交本次变动，CLI 能读到已保存的开关，关闭自动检查后仍应保留子项偏好
	const request = page.waitForRequest(url + "api/settings");
	await page.locator("#settings-plugins").click();
	assert.deepEqual((await request).postDataJSON(), { action: "save", settings: { plugins: true } });
	await page.locator("#settings-plugins:enabled:checked").waitFor();
	assert.equal(JSON.parse(cli("settings")).plugins, true);
	await page.locator("#settings-check").click();
	await page.locator("#settings-check:enabled:not(:checked)").waitFor();
	assert.equal(await updates.locator("input:disabled").count(), 3);
	assert.ok(await page.locator("#settings-plugins").isChecked());
	await page.locator("#settings-check").click();
	await page.locator("#settings-plugins:enabled:checked").waitFor();

	// 模拟一次被拒绝的写入，错误应保留到显式重试，不能把失败的值显示为已保存
	await page.route(url + "api/settings", route => route.fulfill({ status: 400, json: { error: "模拟保存失败" } }), { times: 1 });
	await page.locator("#settings-plugins").click();
	await updates.getByRole("alert").filter({ hasText: "模拟保存失败" }).waitFor();
	assert.ok(await page.locator("#settings-plugins").isChecked());
	await updates.getByRole("button", { name: "重试" }).click();
	await updates.getByRole("alert").waitFor({ state: "hidden" });
	await page.locator("#settings-plugins:enabled:checked").waitFor();
	assert.equal(JSON.parse(cli("settings")).plugins, true);
	assert.deepEqual(errors, []);
});
