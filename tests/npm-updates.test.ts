import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import { inc } from "semver";
import { create } from "tar";
import { appVersion, copyBundled, versionRoot } from "../apps/cli/releases.js";
import { applicationStatus, prepareApplication } from "../apps/cli/updates.js";
import type { TManagement } from "../apps/cli/management.js";

/**
 * 用当前发行内容生成下一版，内嵌已安装的生产依赖，避免依赖 npm 注册表、缓存和测试机全局模块
 * @param dir 单次测试专用目录
 * @param version 合成的下一发行版号
 */
async function archive(dir: string, version: string) {
	const root = join(dir, "package");
	await copyBundled(root);
	const manifest = join(root, "package.json");
	const pkg = JSON.parse(readFileSync(manifest, "utf8"));
	writeFileSync(manifest, JSON.stringify({
		...pkg, version, bundleDependencies: true, scripts: { install: 'node -e "process.exit(1)"' }
	}));

	// 两个真实入口均重新编译，确保版本来源是构建常量而非仅替换清单
	const result = await build({
		entryPoints: { cli: "apps/cli/index.ts", launcher: "apps/cli/launcher.ts" }, write: false, outdir: join(root, "dist"),
		platform: "node", format: "esm", target: "node22", bundle: true, outExtension: { ".js": ".mjs" },
		define: { __APP_VERSION__: JSON.stringify(version) }, external: Object.keys(pkg.dependencies),
	});
	for (const file of result.outputFiles) writeFileSync(file.path, file.contents);
	const file = join(dir, "release.tgz");
	await create({ cwd: dir, file, gzip: { level: 1 } }, ["package"]);
	return readFileSync(file);
}

test("离线安装真实 npm 发行包，替换启动器后仍可从网页回滚并运行插件", { timeout: 60_000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "ainsights npm "));
	const home = join(dir, "profile");
	mkdirSync(home);
	writeFileSync(join(home, "settings.json"), '{"check":false}');
	const env = {
		...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: resolve("market.json"),
		CODEX_HOME: join(dir, "codex"), CLAUDE_CONFIG_DIR: join(dir, "claude"), COPILOT_HOME: join(dir, "copilot"),
		VSCODE_USER_HOME: join(dir, "vscode"), UED_HOME: join(dir, "ued"),
	};
	const version = inc(appVersion, "patch")!;
	const launcher = join(versionRoot(home, version), "dist", "launcher.mjs");
	let child: ReturnType<typeof fork> | undefined;
	t.after(async () => {
		if (child?.connected) {
			const stopped = once(child, "exit");
			child.disconnect();
			await stopped;
		}

		// Windows 上回滚后的子进程可能仍在释放文件句柄，异步等待删除重试完成
		await rm(dir, { recursive: true, force: true, maxRetries: 4 });
	});
	const data = await archive(dir, version);
	const tarball = "https://registry.npmjs.org/@agent-insights/cli/-/cli-" + version + ".tgz";
	const dist = { tarball, integrity: "sha512-invalid" };
	const saved = process.env;
	const registry = t.mock.method(globalThis, "fetch", async (url: string) => {
		if (url === tarball) return new Response(new Uint8Array(data));
		assert.equal(url, "https://registry.npmjs.org/@agent-insights%2fcli/" + version);
		return Response.json({ name: "@agent-insights/cli", version, dist });
	});
	try {
		// 除官方元数据和包字节外均经过真实安装流程，npm 在空缓存下禁止联网
		process.env = { ...saved, npm_config_offline: "true", npm_config_cache: join(dir, "cache") };
		delete process.env.AGENT_INSIGHTS_RELEASES;
		await assert.rejects(prepareApplication(home, version));
		assert.equal(applicationStatus(home).pending, undefined);
		dist.integrity = "sha512-" + createHash("sha512").update(data).digest("base64");
		assert.equal((await prepareApplication(home, version)).pending, version);
	} finally {
		registry.mock.restore();
		process.env = saved;
	}

	// 使用新版启动器模拟用户已替换全局 npm 包，旧版的所有依赖必须由保留副本提供
	const cli = promisify(execFile);
	await cli(process.execPath, ["dist/launcher.mjs", "plugin", "disable", "codex"], { env, windowsHide: true });
	child = fork(launcher, ["--port", "0", "--no-open"], { env, silent: true, execArgv: [], windowsHide: true });
	const [log] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(10_000) });
	const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(log))?.[0];
	assert.ok(url);
	const headers = { "x-agent-insights": "1" };
	for (const expected of [version, appVersion]) {
		for (let i = 0; i < 200; i++) {
			const state = applicationStatus(home);
			if (state.managed && state.current === expected) break;
			await delay(50);
		}
		const state: TManagement = await (await fetch(url + "api/management", { headers })).json();
		assert.equal(state.app.current, expected);
		assert.equal(state.app.launcher, version);
		assert.equal(state.plugins.find(plugin => plugin.id === "codex")?.enabled, false);
		assert.equal((await fetch(url)).status, 200);

		// 实际运行 esbuild 与 Worker，发现跨版本目录或平台二进制依赖错误
		await cli(process.execPath, [launcher, "plugin", "check", resolve("examples/my-agent")], { env, windowsHide: true });
		if (expected === version) {
			const result: Response = await fetch(url + "api/update", {
				method: "POST", headers: { ...headers, origin: new URL(url).origin, "content-type": "application/json" },
				body: JSON.stringify({ action: "rollback" })
			});
			assert.equal(result.status, 200);
		}
	}
});
