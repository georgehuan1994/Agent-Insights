import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = new URL("../scripts/github-release.mjs", import.meta.url);
const { githubRelease, releaseNotes, releasePage } = await import(script.href);
const version = "v0.1.2";
const notes = "修复会话定位。\n\n### 插件\n\n- 保留选择。";
const log = "# 更新日志\n\n## " + version + " (2026-12-23)\n\n" + notes + "\n\n## v0.1.1 (2026-12-10)\n\n旧版本";

/**
 * 使用合成的主线推送事件和令牌，避免读取运行测试的真实凭据
 * @param tag 前序任务创建的正式标签，如 `plugin-codex-v1.0.2`
 */
function environment(tag: string) {
	return {
		GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REPOSITORY: "georgehuan1994/Agent-Insights",
		GITHUB_REF: "refs/heads/main", GITHUB_REF_NAME: "main", GITHUB_SHA: "a".repeat(40), RELEASE_TAG: tag, GH_TOKEN: "sample",
	};
}

/**
 * 依次返回预设响应，捕获全部请求并拒绝未声明的访问
 * @param t 提供网络模拟的测试上下文
 * @param replies 按请求顺序排列的模拟响应
 */
function mockGitHub(t: TestContext, ...replies: Response[]) {
	return t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
		assert.ok(url.startsWith("https://api.github.com/repos/georgehuan1994/Agent-Insights/"));
		assert.equal(options.redirect, "error");
		assert.equal(new Headers(options.headers).get("authorization"), "Bearer sample");
		const response = replies.shift();
		assert.ok(response, "出现计划外的 GitHub 请求");
		return response;
	}).mock;
}

test("预检只选取精确标签的正文，保留三级标题并排除后续版本", () => {
	assert.deepEqual(releaseNotes(version, log.replaceAll("\n", "\r\n")), { name: version, body: notes });
	assert.equal(releaseNotes("v0.1.1", log).body, "旧版本");
	for (const input of [
		log + "\n" + log, log.replace(notes, " \t"), log.replace(version, "v0.1.20"),
		log.replace("(2026-12-23)", ""), log.replace("2026-12-23", "2026-02-30"),
	]) assert.throws(() => releaseNotes(version, input));

	// 即使更新日志中恰好有同名标题，也只允许正式的整套或单包标签
	for (const tag of ["v1.2.3-beta", "cli-v1.0.1", "plugin-other-v1.0.1", "sdk-v0.1.0-retry.1", "v0.1.2-retry.2", "v01.1.2"]) {
		assert.throws(() => releaseNotes(tag, log.replace(version, tag)));
	}
});

test("自动亮点按类别挑选三项，破坏性变更始终在安装前，完整日志只包含当前版本", () => {
	const changes = [
		"- [@agent-insights/cli](https://www.npmjs.com/package/@agent-insights/cli/v/0.1.2) 0.1.1 → 0.1.2",
		"### 破坏性变更", "- 变更接口\n- 移除旧配置",
		"### 其他", "- 更新教程", "### 修复", "- 修复定位\n- 修复跳转\n- 修复筛选",
		"### 新功能", "- ` 支持 <demo> ` ([abcdef0](https://example.com/commit/abcdef0))",
		"[查看全部变更](https://example.com/compare/v0.1.1...v0.1.2)",
	].join("\n\n");
	const { name, body } = releasePage(version, log.replace(notes, changes).replaceAll("\n", "\r\n"));
	assert.equal(name, "Agent Insights " + version);
	const intro = body.split("<details>")[0];
	assert.match(intro, /Highlights.*\n\n- ` 支持 <demo> ` .*\n- 修复定位\n- 修复跳转/);
	assert.doesNotMatch(intro, /更新教程|修复筛选|0\.1\.1 →/);
	assert.match(intro, /破坏性变更[\s\S]*变更接口[\s\S]*移除旧配置[\s\S]*npm install -g @agent-insights\/cli@0\.1\.2\nainsights/);
	assert.ok(body.endsWith("\n\n" + changes + "\n\n</details>"));
	assert.doesNotMatch(body, /旧版本/);
});

test("双语介绍按标签匹配，离线预览和正式发布使用同一份正文", async t => {
	const tag = "v0.3.0";
	const changelog = readFileSync("CHANGELOG.md", "utf8");
	const page = releasePage(tag, changelog);
	assert.match(page.name, /^Agent Insights v0\.3\.0 · /);
	assert.ok(page.body.includes("scene=taa-compaction"));
	assert.ok(page.body.includes("timeline.en.gif"));
	assert.ok(page.body.includes(releaseNotes(tag, changelog).body));
	assert.ok(page.body.indexOf("Breaking changes") > 0);
	assert.doesNotMatch(page.body, /### Highlights/);
	assert.doesNotMatch(releasePage("v0.2.0", changelog).body, /timeline.en.gif/);

	// 不提供令牌和工作流环境，预览仍能独立输出完整的 Markdown
	const preview = execFileSync(process.execPath, [fileURLToPath(script), "--preview", tag], { encoding: "utf8", env: {} });
	assert.equal(preview.trimEnd(), "# " + page.name + "\n\n" + page.body);
	const env = environment(tag);
	const mock = mockGitHub(t, Response.json([]), Response.json({ sha: env.GITHUB_SHA }), Response.json({}, { status: 201 }));
	await githubRelease(env, changelog);
	const created = JSON.parse(String(mock.calls[2]!.arguments[1]?.body));
	assert.equal(created.tag_name, tag);
	assert.equal(created.name, page.name);
	assert.equal(created.body, page.body);
});

test("整套发行可标为最新，独立包沿用自己的标签且不替换最新应用", async t => {
	t.mock.method(console, "log", () => {});
	for (const prefix of ["", "sdk-", "testing-", "plugin-claude-code-", "plugin-codex-", "plugin-copilot-", "plugin-ued-"]) {
		// 同版本的其他标签不占用本次发行，两类主线事件都必须查询正式标签对应的提交
		const tag = prefix + version;
		const env = environment(tag);
		if (prefix) env.GITHUB_EVENT_NAME = "workflow_dispatch";
		const mock = mockGitHub(t, Response.json([{ tag_name: tag + "-retry.1" }]),
			Response.json({ sha: env.GITHUB_SHA }), Response.json({}, { status: 201 }));
		await githubRelease(env, log.replace(version, tag));
		assert.equal(mock.callCount(), 3);
		const [list, commit, create] = mock.calls.map(call => call.arguments);
		assert.ok(String(list![0]).endsWith("/releases?per_page=100&page=1"));
		assert.ok(String(commit![0]).endsWith("/commits/refs%2Ftags%2F" + tag));
		assert.ok(String(create![0]).endsWith("/releases"));
		assert.equal(create![1]?.method, "POST");
		const created = JSON.parse(String(create![1]?.body));
		assert.deepEqual(created, {
			tag_name: tag, target_commitish: env.GITHUB_SHA, ...releasePage(tag, log.replace(version, tag)), make_latest: prefix ? "false" : "true",
		});
		assert.ok(created.body.startsWith(notes));
		if (prefix) {
			const pkg = "@agent-insights/" + prefix.slice(0, -1);
			assert.equal(created.name, pkg + " " + version);
			assert.ok(created.body.includes("https://www.npmjs.com/package/" + pkg + "/v/0.1.2"));
			assert.doesNotMatch(created.body, /npm install|Live demo/);
		}
		mock.restore();
	}
});

test("补发旧版按标签识别更高版本，历史重试发布改名后仍保留最新标记", async t => {
	const env = environment(version);
	for (const release of [
		{ name: "Agent Insights v0.1.10 · New features", tag_name: "v0.1.10" },
		{ name: "Agent Insights v0.2.0 · Plugins", tag_name: "v0.2.0-retry.1" },
		{ name: "v0.3.0", tag_name: "v0.3.0-retry.4" },
	]) {
		const mock = mockGitHub(t, Response.json([release]),
			Response.json({ sha: env.GITHUB_SHA }), Response.json({}, { status: 201 }));
		await githubRelease(env, log);
		assert.equal(JSON.parse(String(mock.calls[2]!.arguments[1]?.body)).make_latest, "false");
		mock.restore();
	}
});

test("同标签的发布和草稿保留原文，分页命中后仍核验实际提交", async t => {
	t.mock.method(console, "log", () => {});
	const env = environment(version);
	for (const draft of [false, true]) {
		// 将目标放在第二页，确保不会只查找第一页便重复发布
		const first = Array.from({ length: 100 }, (_, index) => ({ tag_name: "sdk-v1.0." + index }));
		const mock = mockGitHub(t, Response.json(first), Response.json([{ tag_name: version, draft, body: "手工说明" }]),
			Response.json({ sha: env.GITHUB_SHA }));
		await githubRelease(env, log);
		assert.equal(mock.callCount(), 3);
		assert.ok(String(mock.calls[1]!.arguments[0]).endsWith("/releases?per_page=100&page=2"));
		assert.ok(String(mock.calls[2]!.arguments[0]).endsWith("/commits/refs%2Ftags%2F" + version));
		assert.ok(mock.calls.every(call => call.arguments[1]?.method === "GET"));
		mock.restore();
	}
});

test("仓库、事件、标签或正文不匹配时不发送任何请求", async t => {
	const env = environment(version);
	const mock = mockGitHub(t);
	for (const override of [
		{ GITHUB_ACTIONS: "false" }, { GITHUB_REPOSITORY: "example/fork" }, { GITHUB_EVENT_NAME: "pull_request" },
		{ GITHUB_REF: "refs/tags/" + version }, { GITHUB_REF: "refs/heads/feature", GITHUB_EVENT_NAME: "workflow_dispatch" },
		{ GITHUB_SHA: "invalid" }, { GH_TOKEN: "" }, { GH_TOKEN: " " }, { RELEASE_TAG: version + "-retry.1" },
		{ RELEASE_TAG: undefined, GITHUB_REF_NAME: version },
	]) await assert.rejects(githubRelease({ ...env, ...override }, log));
	await assert.rejects(githubRelease(env, log.replace(notes, "")));
	assert.equal(mock.callCount(), 0);
});

test("仓库查询失败、真实标签不存在或提交漂移均拒绝创建发布", async t => {
	const env = environment(version);
	for (const replies of [
		[new Response(null, { status: 403 })],
		[Response.json([]), new Response(null, { status: 404 })],
		[Response.json([]), Response.json({ sha: "b".repeat(40) })],
		[Response.json([{ tag_name: version, draft: true }]), Response.json({ sha: "b".repeat(40) })],
		[Response.json([{ tag_name: version }]), new Response(null, { status: 404 })],
	]) {
		const mock = mockGitHub(t, ...replies);
		await assert.rejects(githubRelease(env, log));
		assert.ok(mock.calls.every(call => call.arguments[1]?.method === "GET"));
		mock.restore();
	}
});
