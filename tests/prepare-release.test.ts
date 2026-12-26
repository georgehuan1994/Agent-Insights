import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inc } from "semver";

const { affects, bump } = await import(new URL("../scripts/prepare-release.mjs", import.meta.url).href);

test("补丁、次版本和主版本分别递增对应位并清零低位", () => {
	assert.equal(bump("0.9.9", "patch"), "0.9.10");
	assert.equal(bump("0.9.9", "minor"), "0.10.0");
	assert.equal(bump("0.9.9", "major"), "1.0.0");
	assert.throws(() => bump("0.1.0-beta.1", "patch"));
	assert.throws(() => bump("0.1.0", "premajor"));
});

test("包范围遵循运行依赖、随包资源和构建来源，忽略纯测试及运维改动", () => {
	const slugs = ["sdk", "testing", "plugin-codex", "plugin-claude-code", "plugin-copilot", "plugin-ued", "cli"];
	const changed = (path: string) => slugs.filter(slug => affects(slug, path));
	assert.deepEqual(changed("packages/sdk/index.ts"), slugs);
	assert.deepEqual(changed("packages/sdk/README.md"), ["sdk", "cli"]);
	assert.deepEqual(changed("packages/engine/contract.ts"), ["testing", "cli"]);
	assert.deepEqual(changed("packages/engine/identity.ts"), ["testing", "cli"]);

	// 授权根读取依赖证据定位和图片解析，发布测试工具时需要同步包含这两处改动
	assert.deepEqual(changed("packages/engine/evidence-pointer.ts"), ["testing", "cli"]);
	assert.deepEqual(changed("packages/engine/images.ts"), ["testing", "cli"]);
	assert.deepEqual(changed("packages/engine/projection.ts"), ["testing", "cli"]);
	assert.deepEqual(changed("packages/testing/index.ts"), ["testing", "cli"]);
	assert.deepEqual(changed("plugins/claude-code/index.ts"), ["plugin-claude-code", "cli"]);
	assert.deepEqual(changed("apps/workbench/display.tsx"), ["cli"]);
	assert.deepEqual(changed("apps/workbench/flame/frame.ts"), ["cli"]);

	// 校验官网独立构建和共用的工作台构建脚本分别影响哪些发布包
	assert.deepEqual(changed("apps/site/build.mjs"), []);
	assert.deepEqual(changed("apps/workbench/static/client.ts"), []);
	assert.deepEqual(changed("scripts/workbench.mjs"), ["cli"]);
	assert.deepEqual(changed("README.md"), ["cli"]);
	assert.deepEqual(changed("README.zh-CN.md"), ["cli"]);
	assert.deepEqual(changed("market/ja.json"), ["cli"]);
	for (const path of ["scripts/release.mjs", ".github/workflows/release.yml", "tests/demo.browser.ts", "packages/sdk/plugin.test.ts"]) {
		assert.deepEqual(changed(path), []);
	}
});

test("升版只推主线，修复后恢复原版本，正式标签绑定通过验证的提交", { timeout: 60_000 }, t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights git "));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
	const cwd = join(root, "work");
	const origin = join(root, "origin.git");
	const remote = pathToFileURL(origin).href;
	mkdirSync(cwd);

	// 阻止继承调用环境的 Git 工作树和地址重写，只允许访问本次创建的文件仓库
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_ALLOW_PROTOCOL: "file",
		GIT_CEILING_DIRECTORIES: root, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C",
		TMPDIR: root, TMP: root, TEMP: root,
	};
	const options = { cwd, env, encoding: "utf8", stdio: "pipe", windowsHide: true } as const;
	const script = new URL("../scripts/prepare-release.mjs", import.meta.url);

	/**
	 * 在隔离目录里执行 Git，命令和参数不经过终端解释
	 * @param args Git 子命令和参数
	 */
	function git(...args: string[]) {
		return execFileSync("git", args, options).trim();
	}

	/**
	 * 在独立 Node 进程里运行实际的发版准备逻辑，跳过访问 npm 的命令行预检
	 * @param only 仅发行的包，省略时自动选择
	 * @param push 是否推送升版提交
	 */
	function run(only?: string, push = false) {
		assert.equal(git("remote", "get-url", "--push", "--all", "origin"), remote);
		const source = `
			import { prepare, pushRelease } from ${JSON.stringify(script.href)};
			globalThis.fetch = () => { throw new Error("禁止网络请求"); };
			const plan = prepare("patch", ${JSON.stringify(only)});
			if (${push}) pushRelease(plan);
			console.log(JSON.stringify(plan ? [plan.tag, ...plan.changes.map(p => [p.slug, p.version])] : []));
		`;
		return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", source], options));
	}

	/**
	 * 读取当前主线的待发版本与实际升版范围
	 * @param event 模拟自动发布或手动恢复事件
	 */
	function candidate(event: string) {
		const source = `
			import { candidate } from ${JSON.stringify(script.href)};
			console.log(JSON.stringify(candidate(${JSON.stringify(event)})));
		`;
		return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", source], options));
	}

	git("init", "-b", "main");
	git("init", "--bare", "-b", "main", origin);
	git("config", "core.autocrlf", "input");
	git("config", "user.name", "Release test");
	git("config", "user.email", "release@example.org");
	git("remote", "add", "origin", remote);
	for (const dir of [".", "packages/sdk", "packages/testing", "plugins/codex", "plugins/claude-code", "plugins/copilot", "plugins/ued"]) {
		const path = join(dir, "package.json");
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		copyFileSync(path, join(cwd, path));
	}
	const market = join(cwd, "market.json");
	copyFileSync("market.json", market);
	const current = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version;
	const cli = inc(current, "patch")!;
	const codex = inc(JSON.parse(readFileSync(join(cwd, "plugins/codex/package.json"), "utf8")).version, "patch")!;
	git("add", ".");
	git("commit", "-m", "initial release");
	git("tag", "-a", "v" + current, "-m", "baseline");

	// 机器人只改摘要，插件目录只增加测试，两者都不应触发升版
	const items = JSON.parse(readFileSync(market, "utf8"));
	items[0].sha256 = "a".repeat(64);
	writeFileSync(market, JSON.stringify(items));
	git("commit", "-am", "chore: sync official plugins for v" + current);
	writeFileSync(join(cwd, "plugins/codex/index.test.ts"), "export {};\n");
	git("add", ".");
	git("commit", "-m", "test: add coverage");
	assert.deepEqual(run(), []);

	// 插件同时随 CLI 预装，单独发行后主版本仍需带上新代码
	writeFileSync(join(cwd, "plugins/codex/index.ts"), "export const value = 1;\n");
	git("add", ".");
	git("commit", "-m", "feat(codex): support new events");
	const tag = "plugin-codex-v" + codex;
	assert.deepEqual(run(), ["v" + cli, ["plugin-codex", codex], ["cli", cli]]);

	// 在隔离仓库预览尚未提交的版本介绍，版本和功能记录仍只取自已提交的改动
	const intro = join(cwd, ".github/release-notes", tag + ".md");
	mkdirSync(dirname(intro), { recursive: true });
	writeFileSync(intro, "# Event support\n\nNew event details\n");
	const preview = execFileSync(process.execPath, [fileURLToPath(script), "--only", "plugin-codex", "--dry-run"], options);
	assert.ok(preview.includes("# @agent-insights/plugin-codex v" + codex + " · Event support"));
	assert.ok(preview.includes("New event details"));
	assert.ok(preview.includes("support new events"));
	assert.ok(preview.includes("未写入或推送"));
	rmSync(intro);
	assert.equal(git("status", "--porcelain"), "");

	assert.deepEqual(run("plugin-codex", true), [tag, ["plugin-codex", codex]]);
	const initial = git("rev-parse", "HEAD");
	assert.equal(git("-C", origin, "rev-parse", "main"), initial);
	assert.equal(git("-C", origin, "tag", "--list"), "");
	assert.equal(git("tag", "--list", tag), "");
	assert.deepEqual(candidate("push"), { tag, upgraded: ["plugin-codex"] });
	assert.throws(() => candidate("pull_request"), /不支持的发布事件/);
	assert.throws(() => run(), /恢复未完成/);
	const changelog = readFileSync(join(cwd, "CHANGELOG.md"), "utf8");
	assert.ok(changelog.includes("## " + tag + " ("));
	assert.ok(changelog.includes("support new events"));

	// 独立插件依赖已发布的 SDK，恢复期间不得换用尚未发布的新实现
	writeFileSync(join(cwd, "packages/sdk/index.ts"), "export const value = 1;\n");
	git("add", "packages/sdk/index.ts");
	git("commit", "-m", "feat(sdk): add API");
	assert.throws(() => candidate("workflow_dispatch"), /尚未发布的 SDK/);
	git("revert", "--no-edit", "HEAD");

	// 模拟验证失败后合入修复，仅允许显式恢复，不重新升版或生成日志
	writeFileSync(join(cwd, "plugins/codex/index.ts"), "export const value = 2;\n");
	git("commit", "-am", "fix(codex): repair event parsing");
	git("push", "origin", "main");
	const head = git("rev-parse", "HEAD");
	assert.throws(() => candidate("push"), /自动发布只接受升版提交/);
	assert.deepEqual(candidate("workflow_dispatch"), { tag, upgraded: ["plugin-codex"] });
	assert.equal(readFileSync(join(cwd, "CHANGELOG.md"), "utf8"), changelog);
	assert.equal(git("-C", origin, "tag", "--list"), "");

	// 模拟发布完成后重跑，允许同一提交重复推送，拒绝覆盖不同提交
	const ref = ":refs/tags/" + tag;
	for (let attempt = 0; attempt < 2; attempt++) git("push", "--atomic", "--no-follow-tags", "origin", head + ref);
	assert.throws(() => git("push", "--atomic", "--no-follow-tags", "origin", initial + ref), /already exists|rejected/);
	git("fetch", "--tags", "origin");
	assert.equal(git("rev-parse", tag), head);
	assert.throws(() => candidate("workflow_dispatch"), /正式标签已存在/);
	assert.deepEqual(run("plugin-codex"), []);
	assert.deepEqual(run(), ["v" + cli, ["cli", cli]]);

	// 模拟另一位发布者先占用下次标签，准备阶段应在推送前拒绝
	git("-C", origin, "tag", "v" + cli, head);
	assert.throws(() => run(undefined, true), /远端版本标签已存在/);
	assert.equal(git("-C", origin, "rev-parse", "main"), head);
	assert.equal(git("rev-parse", "main"), head);
	assert.equal(git("tag", "--list", "v" + cli), "");
	assert.equal(git("status", "--porcelain"), "");

	// 整套发行只有 CLI 升版时，不能借恢复任务把新插件代码纳入已发布基线
	git("-C", origin, "tag", "--delete", "v" + cli);
	assert.deepEqual(run(undefined, true), ["v" + cli, ["cli", cli]]);
	assert.deepEqual(candidate("push"), { tag: "v" + cli, upgraded: ["cli"] });
	writeFileSync(join(cwd, "plugins/codex/index.ts"), "export const value = 3;\n");
	git("commit", "-am", "feat(codex): add new events");
	assert.throws(() => candidate("workflow_dispatch"), /未升版的包有新增变更/);
});
