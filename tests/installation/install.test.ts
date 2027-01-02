import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../browser.js";
import { onCleanup, startCliServer } from "../cli-server.js";

test("空目录安装候选包，以公开契约接入批次快照和独立日语包", { timeout: 180_000 }, async t => {
	const source = process.env.AGENT_INSIGHTS_PACK_DIR;
	assert.ok(source, "请将 AGENT_INSIGHTS_PACK_DIR 指向 pack-release.mjs 的输出目录");
	const directory = resolve(source);
	const artifacts = readdirSync(directory);
	const cwd = mkdtempSync(join(tmpdir(), "ainsights-install-"));
	onCleanup(t, () => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
	const home = join(cwd, "home");
	const none = join(cwd, "absent");
	mkdirSync(home);
	writeFileSync(join(home, "settings.json"), JSON.stringify({ check: false }));
	const env: NodeJS.ProcessEnv = {
		...process.env, AGENT_INSIGHTS_HOME: home, LC_ALL: "en_US.UTF-8", NODE_PATH: "", NODE_OPTIONS: "",
		CODEX_HOME: none, CLAUDE_CONFIG_DIR: none, COPILOT_HOME: none, VSCODE_USER_HOME: none, UED_HOME: none,
	};
	delete env.AGENT_INSIGHTS_MARKET;

	// CLI、SDK 和测试工具都通过刚打出的 tgz 安装，npm 只需从仓库获取外部运行依赖
	const dependencies = Object.fromEntries(["cli", "sdk", "testing"].map(name => {
		const files = artifacts.filter(path => path.startsWith("agent-insights-" + name + "-") && path.endsWith(".tgz"));
		assert.equal(files.length, 1, name);
		return ["@agent-insights/" + name, "file:" + join(directory, files[0]!).replaceAll("\\", "/")];
	}));
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "sample", private: true, type: "module", dependencies }));
	const options = { cwd, env, windowsHide: true, timeout: 100_000, encoding: "utf8" } as const;
	const windows = process.platform === "win32";
	const npm = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
	execFileSync(windows ? process.execPath : "npm", [...npm, "install", "--ignore-scripts", "--no-fund", "--no-audit"], options);
	const entry = join(cwd, "node_modules/@agent-insights/cli/dist/launcher.mjs");
	const cli = (...args: string[]) => execFileSync(process.execPath, [entry, "--bundled", ...args], options);

	// 从已安装的模板创建全新标识，类型检查与运行时解析都在仓库以外完成
	cli("plugin", "create", "map-agent");
	const plugin = "./map-agent";
	const manifest = JSON.parse(readFileSync(join(cwd, plugin, "package.json"), "utf8"));
	assert.equal(manifest.agentInsights.apiVersion, 2);
	assert.equal(manifest.agentInsights.id, "map-agent");
	const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
	const compile = [tsc, "--module", "NodeNext", "--target", "ES2023", "--strict", "--noUncheckedIndexedAccess", "--noEmit"];
	execFileSync(process.execPath, [...compile, "map-agent/index.ts"], options);

	// 正例与严格模式专用反例一起编译，错误预期只作用于下一行，避免其他错误掩盖缺值问题
	copyFileSync(new URL("./sdk-contract.ts", import.meta.url), join(cwd, "sdk-contract.ts"));
	writeFileSync(join(cwd, "strict.ts"), [
		'import type { IEntity } from "@agent-insights/sdk";',
		'import { activity } from "./sdk-contract.js";',
		"// @ts-expect-error 未观测到状态时应省略字段",
		"const status: IEntity = { ...activity, status: undefined };",
		"// @ts-expect-error 没有附注时应省略字段",
		"const annotations: IEntity = { ...activity, annotations: undefined };",
	].join("\n"));
	execFileSync(process.execPath, [...compile, "--exactOptionalPropertyTypes", "strict.ts", "map-agent/index.ts"], options);
	execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import assert from "node:assert/strict";
		import { readPlugin } from "@agent-insights/testing";
		import plugin from "./map-agent/index.ts";
		import { activity, label, source } from "./sdk-contract.ts";
		assert.deepEqual(label, { label: { message: { key: "task" } } });
		const sample = await readPlugin(source, "./map-agent/fixtures");
		assert.deepEqual(sample.trace.entities, [activity]);
		const main = await readPlugin(plugin, "./map-agent/fixtures");
		assert.deepEqual(main.missing, ["archive"]);
		assert.equal(main.sessions.length, 1);
		assert.equal(main.trace.entities.length, 16);
		const batch = await readPlugin(plugin, "./map-agent/fixtures", {
			roots: { archive: "./map-agent/archive" }, entryId: "archive:batch.log",
		});
		assert.equal(batch.sessions.length, 2);
		assert.equal(batch.operations.length, 2);
		const a = batch.operations.find(operation => operation.anchor === "call:A");
		const b = batch.operations.find(operation => operation.anchor === "call:B");
		assert.deepEqual([a.durationMs, a.attempts.length], [40, 0]);
		assert.deepEqual(b.attempts.map(attempt => [attempt.executionMs, attempt.outcome]), [[18, "failed"]]);
		assert.deepEqual(batch.issues, []);
		assert.deepEqual(batch.unresolved, []);
		assert.deepEqual(batch.trace.entities.map(row => row.evidence[0].pointer), ["/tasks/0", "/tasks/1", "/tasks/0", "/tasks/0"]);

		// A 的两份回执不能产生执行尝试，B 的第 0 个分片已经是终回执
		const facts = batch.trace.entities.flatMap(row => row.facts ?? []);
		assert.deepEqual(facts.filter(f => f.role === "execution").map(f => f.id), ["run:runner-9"]);
		const receipt = facts.find(f => f.role === "receipt" && f.id === "reply:check");
		assert.equal(receipt.part, 0);
		assert.equal(receipt.finalForRequest, true);
		assert.deepEqual(receipt.evidence, [0]);
		const proof = batch.trace.entities.find(row => row.id === "check").evidence[0];
		assert.deepEqual([proof.root, proof.path, proof.line, proof.pointer], ["archive", "batch.log", 1, "/tasks/1"]);

		// 从执行和回执指向对应请求，交错出现的分片不能关联到最近一条请求
		assert.deepEqual(batch.trace.relations.map(link => [link.from.id, link.kind, link.to.id]), [
			["run:runner-9", "executes", "call:B"],
			["reply:check", "respondsTo", "call:B"],
			["reply:progress", "respondsTo", "call:A"],
			["reply:complete", "respondsTo", "call:A"],
		]);
	`], options);

	// 仅显式信任合成插件时绑定第二根，语言包通过公开命令独立导入
	const bind = "archive=./map-agent/archive";
	assert.match(cli("plugin", "check", plugin, "--bind", bind), /Entries: 2 · Events: 20/);
	cli("plugin", "install", plugin, "--root", "./map-agent/fixtures");
	cli("plugin", "enable", "map-agent", "--trust", "--bind", bind);
	const language = "./map-agent/ja.json";
	const report = JSON.parse(cli("language", "check", language, "--installed"));
	assert.equal(report.valid, true);
	assert.equal(report.missingCount, 0);
	assert.equal(report.coverage[0].component, "plugin.map-agent");
	cli("language", "install", language);

	// 工作台仅接触全新安装目录，验证真实发布快照和浏览器交互
	const url = await startCliServer(t, ["--bundled"], undefined, env, entry, cwd);
	const browser = await launchBrowser(t);
	const page = await browser.newPage({ locale: "en-US", viewport: { width: 1536, height: 960 } });
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(error.message));
	const api = async (path: string) => {
		const response = await page.request.get(url + "api/" + path, { headers: { "x-agent-insights": "1" } });
		assert.equal(response.status(), 200);
		return response.json();
	};
	let catalog = await api("catalog?refresh=1");
	for (let i = 0; i < 100 && catalog.sessions.length < 2; i++) {
		await new Promise(resolve => setTimeout(resolve, 100));
		catalog = await api("catalog");
	}
	assert.equal(catalog.sessions.length, 2);
	const archive = catalog.sessions.find((row: Record<string, string>) => row.title === "Batch preview");
	assert.ok(archive);
	const snapshot = await api("open?entry=" + encodeURIComponent(archive.entries[0].id));
	assert.equal(snapshot.count, 4);
	const params = "snapshot=" + encodeURIComponent(snapshot.id) + "&workbench=1";
	const stats = await api("statistics?" + params + "&part=summary");
	assert.deepEqual(stats.facts, { proposal: 0, invocation: 2, execution: 1, observation: 0, receipt: 3, effect: 0 });
	assert.equal(stats.requestSuccess.value, .5);
	assert.equal(stats.requestCoverage.value, 1);
	const query = async (q: string) => api("events?" + params + "&unit=operation&q=" + encodeURIComponent(q));
	assert.equal((await query("action:plugin.map-agent.render file:sector-7 output:tiles-ready")).total, 1);
	assert.equal((await query("command:terrain-check output:tiles-ready")).total, 0);
	assert.equal((await query("requestStatus:failed")).total, 1);

	await page.goto(url);
	await page.locator("#catalog .session-action").filter({ hasText: "Batch preview" }).click();
	await page.getByRole("tab", { name: "Events", exact: true }).click();
	const frame = page.frameLocator("iframe");
	await frame.locator("canvas").first().waitFor();
	await frame.getByText(/Test commands/).first().waitFor();
	const search = page.locator("#query");
	await search.fill("output:tiles-ready");
	await page.locator(".match-count").filter({ hasText: /^1$/ }).waitFor();
	await search.press("Enter");
	await page.locator('#detail[data-ready-entity="complete"]').waitFor();
	await page.getByRole("tab", { name: "Evidence", exact: true }).click();
	await page.locator("#detail .proof").filter({ hasText: "tiles-ready" }).waitFor();
	const hash = new URL(page.url()).hash;
	const loads: string[] = [];
	page.on("request", request => {
		const path = new URL(request.url()).pathname;
		if (["/api/open", "/api/catalog"].includes(path)) loads.push(path);
	});

	// 在同一份快照上切换四语，日语由安装的补译包提供，韩语缺少插件译文时显示默认英文
	for (const [locale, name, track] of [
		["ja", "日本語", "テストコマンド"], ["zh-CN", "简体中文", "测试命令"],
		["ko", "한국어", "Test commands"], ["en", "English", "Test commands"],
	] as const) {
		await page.getByRole("button", { name: /^(设置|設定|Settings|설정)$/ }).click();
		await page.getByRole("menuitem", { name: /^(显示语言|表示言語|Display language|표시 언어)$/ }).click();
		await page.getByRole("menuitemradio", { name, exact: true }).click();
		await page.locator("html[lang='" + locale + "']").waitFor();
		await frame.locator("html[lang='" + locale + "'] canvas").waitFor();
		await frame.getByText(track).first().waitFor();
		await page.locator("#detail .proof").filter({ hasText: "tiles-ready" }).waitFor();
		assert.equal(await search.inputValue(), "output:tiles-ready");
		assert.equal(new URL(page.url()).hash, hash);
	}
	assert.deepEqual(loads, []);
	assert.deepEqual(errors, []);
});
