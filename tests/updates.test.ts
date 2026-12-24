import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import { inc } from "semver";
import { applicationStatus, prepareApplication, type IApplicationStatus } from "../apps/cli/updates.js";
import { appVersion, claim } from "../apps/cli/releases.js";

/**
 * 生成独立的两个发行版本，版本标记与实际构建保持一致
 * @param t 管理隔离用户目录生命周期的测试上下文
 * @param candidate 离线源的候选版本，独立启动器用例默认模拟从 1.0.0 升到 2.0.0
 */
async function environment(t: TestContext, candidate = "2.0.0") {
	const dir = mkdtempSync(join(tmpdir(), "ainsights updates "));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
	const home = join(dir, "home");
	const releases = join(dir, "versions");
	const launcher = join(dir, "dist", "launcher.mjs");
	const next = join(releases, candidate);
	const env = {
		...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_RELEASES: releases,
		AGENT_INSIGHTS_READY_TIMEOUT_MS: "2400"
	};
	mkdirSync(home);
	for (const folder of [dir, next]) {
		mkdirSync(join(folder, "dist", "web", "flame"), { recursive: true });
		mkdirSync(join(folder, "dist", "plugins"));
		writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@agent-insights/cli", version: folder === dir ? "1.0.0" : candidate }));
		for (const name of [
			"worker.mjs", "sdk.mjs", "web/index.html", "web/flame/index.html", "web/flame/frame.js",
			"plugins/codex.mjs", "plugins/claude-code.mjs", "plugins/copilot.mjs", "plugins/ued.mjs"
		]) writeFileSync(join(folder, "dist", name), "");
	}

	// 独立打包到测试目录，验证工作台能在无源码依赖的目录中重启
	await Promise.all([
		["apps/cli/launcher.ts", launcher, "1.0.0"],
		["tests/fixtures/update-app.ts", join(dir, "dist", "cli.mjs"), "1.0.0"],
		["tests/fixtures/update-app.ts", join(next, "dist", "cli.mjs"), candidate]
	].map(async ([from, to, version]) => {
		const result = await build({
			entryPoints: [from!], bundle: true, platform: "node", target: "node22", format: "esm", write: false,
			banner: { js: 'import {createRequire as load} from "node:module";const require=load(import.meta.url);' },
			define: { __APP_VERSION__: JSON.stringify(version) }
		});
		writeFileSync(to!, result.outputFiles[0]!.contents);
	}));

	/**
	 * 从另一个命令行进程核对版本与管理任务，不能依赖网页端内存
	 * @param args 版本或升级命令
	 */
	async function cli(...args: string[]): Promise<IApplicationStatus> {
		const { stdout } = await promisify(execFile)(process.execPath, [launcher, ...args, "--json"], {
			env, cwd: dir, timeout: 10_000, windowsHide: true
		});
		return JSON.parse(stdout);
	}

	/**
	 * 启动真实的父子进程并等候实际分配的回环地址
	 * @param overrides 仅用于构造损坏版和超时版的环境变量
	 * @param remote 是否使用个人服务器命令，关闭时从普通本地入口启动
	 */
	async function start(overrides: NodeJS.ProcessEnv = {}, remote = true) {
		const child = fork(launcher, [...(remote ? ["serve"] : []), "--port", "0"], {
			env: { ...env, ...overrides }, cwd: dir, execArgv: [], silent: true, windowsHide: true
		});
		let log = "";
		child.stderr!.on("data", bytes => { log += String(bytes); });

		/** 通过断开父进程连接验证正常退出不会拉起另一工作台 */
		async function close() {
			if (!child.connected) return;
			const done = once(child, "exit");
			child.disconnect();
			const [code] = await done;
			assert.equal(code, 0, log);
		}
		t.after(close);
		const output = await Promise.race([once(child.stdout!, "data"), once(child, "exit")]);
		const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(output[0]))?.[0];
		assert.ok(url, log || "启动器未输出地址");
		await waitFor(() => applicationStatus(home).managed);
		return { url, close };
	}
	return { dir, home, releases, next, cli, start };
}

/**
 * 给实际进程调度和跨平台文件系统留出时间
 * @param predicate 管理任务达到的预期状态
 */
async function waitFor(predicate: () => boolean) {
	for (let step = 0; step < 200; step++) {
		if (predicate()) return;
		await delay(50);
	}
	assert.fail("未等到预期升级状态");
}

test("网页准备不替换当前进程，CLI 触发同端口重启并可回滚", { timeout: 35_000 }, async t => {
	const { home, start, cli } = await environment(t);
	const { url, close } = await start();
	const staged: IApplicationStatus = await (await fetch(url + "prepare")).json();
	assert.equal(staged.current, "1.0.0");
	assert.equal(staged.pending, "2.0.0");
	assert.equal((await cli("update", "status")).job?.id, staged.job?.id);
	await cli("update", "restart");
	await waitFor(() => applicationStatus(home).current === "2.0.0");

	// 保持动态分配的端口和启动器版本，确认普通命令没有消费候选任务
	const active: IApplicationStatus = await (await fetch(url)).json();
	assert.equal(active.current, "2.0.0");
	assert.equal(active.launcher, "1.0.0");
	assert.equal(active.previous, "1.0.0");
	assert.equal(active.job?.id, staged.job?.id);
	await cli("update", "rollback");
	await waitFor(() => applicationStatus(home).managed && applicationStatus(home).active === "1.0.0");
	assert.equal((await (await fetch(url)).json()).current, "1.0.0");
	await close();
	assert.equal(existsSync(join(home, "launcher.lock")), false);
});

test("离线准备后下次启动激活，随包试用不影响常用版本", { timeout: 25_000 }, async t => {
	const { home, start, cli } = await environment(t);
	assert.equal((await cli("update", "check")).available, "2.0.0");
	assert.equal((await cli("update", "install")).pending, "2.0.0");
	assert.equal((await cli("--version")).current, "1.0.0");
	const service = await start({}, false);
	assert.equal((await (await fetch(service.url)).json()).current, "2.0.0");
	await service.close();
	assert.equal((await cli("--bundled", "--version")).current, "1.0.0");
	assert.equal((await cli("--version")).current, "2.0.0");
	assert.equal(applicationStatus(home).active, "2.0.0");
});

test("启动器意外中断后回收遗留锁，启动旧版前先恢复配置", { timeout: 15_000 }, async t => {
	const { home, start, cli } = await environment(t);
	const { job } = await cli("update", "install");
	const state = join(home, "updates.json");
	const settings = join(home, "settings.json");

	// 模拟上次进程在配置已迁移但新版未就绪时意外退出
	writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), job: { ...job, phase: "restarting" } }));
	writeFileSync(join(home, "update.lock"), "2147480000:interrupted");
	writeFileSync(join(home, "update-recovery.json"), JSON.stringify({ id: job!.id, files: ['{"app":true}', null, null] }));
	writeFileSync(settings, "partial");
	const service = await start({}, false);
	const restored = applicationStatus(home);
	assert.equal(restored.current, "1.0.0");
	assert.equal(restored.job?.phase, "rolled-back");
	assert.equal(restored.pending, undefined);
	assert.equal(restored.failed, "2.0.0");
	assert.equal(readFileSync(settings, "utf8"), '{"app":true}');
	assert.equal(existsSync(join(home, "update-recovery.json")), false);
	await service.close();
});

test("配置迁移失败和握手超时都能回到原版，保留旧的设置与插件状态", { timeout: 30_000 }, async t => {
	const { home, start, cli } = await environment(t);
	const settings = join(home, "settings.json");
	const plugins = join(home, "plugins.json");
	writeFileSync(settings, '{"app":true}');
	writeFileSync(plugins, '[{"id":"codex","enabled":false}]');
	for (const fault of ["TEST_BROKEN", "TEST_TIMEOUT"]) {
		const service = await start({ [fault]: "2.0.0" });
		await cli("update", "install", "2.0.0");
		await waitFor(() => applicationStatus(home).managed && applicationStatus(home).job?.phase === "rolled-back");
		const state: IApplicationStatus = await (await fetch(service.url)).json();
		assert.equal(state.current, "1.0.0");
		assert.equal(state.failed, "2.0.0");
		assert.equal(state.pending, undefined);
		assert.equal(readFileSync(settings, "utf8"), '{"app":true}');
		assert.equal(readFileSync(plugins, "utf8"), '[{"id":"codex","enabled":false}]');
		assert.equal(existsSync(join(home, "languages.json")), false);
		await service.close();
	}
});

test("升级拒绝包路径、损坏版本和并发冲突，相同目标复用任务", async t => {
	// 直接调用升级接口时使用仓库的实际应用版本，候选版本必须更高才能进入暂存流程
	const candidate = inc(appVersion, "patch")!;
	const { home, next, releases } = await environment(t, candidate);
	const old = process.env.AGENT_INSIGHTS_RELEASES;
	process.env.AGENT_INSIGHTS_RELEASES = releases;
	t.after(() => {
		if (old !== undefined) process.env.AGENT_INSIGHTS_RELEASES = old;
		else delete process.env.AGENT_INSIGHTS_RELEASES;
	});
	for (const version of ["../2.0.0", "https://example.invalid/cli", "other@2.0.0", "2.0.0-beta.1"]) {
		await assert.rejects(prepareApplication(home, version));
	}

	// 不完整包不发布，保留原版。锁被另一个命令持有时不能再次获取
	const release = claim(home, "update")!;
	assert.equal(claim(home, "update"), undefined);
	release();

	// 逐项模拟漏打 Worker 或旧版升级器必需的时间轴入口，损坏的候选不得生效
	for (const name of ["worker.mjs", "web/flame/index.html", "web/flame/frame.js"]) {
		const path = join(next, "dist", name);
		rmSync(path);
		await assert.rejects(prepareApplication(home, candidate));
		assert.equal(applicationStatus(home).pending, undefined);
		writeFileSync(path, "");
	}

	// 模拟跨磁盘暂存时空间耗尽，清理不完整版本后允许再次安装
	const disk = t.mock.method(files, "cp", async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
	await assert.rejects(prepareApplication(home, candidate));
	assert.equal(applicationStatus(home).job?.phase, "failed");
	assert.equal(applicationStatus(home).pending, undefined);
	assert.deepEqual(await files.readdir(join(home, "versions")), [appVersion]);
	disk.mock.restore();

	const [first, second] = await Promise.all([prepareApplication(home, candidate), prepareApplication(home, candidate)]);
	assert.equal(first.job?.id, second.job?.id);
	assert.equal(first.pending, candidate);
	await assert.rejects(prepareApplication(home, inc(candidate, "patch")!));
});
