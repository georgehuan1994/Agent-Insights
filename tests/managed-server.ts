import { strict as assert } from "node:assert";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

/**
 * 将插件、会话、市场和发行源全部隔离到合成目录，禁用任何线上查询
 * @param t 负责关闭测试进程和清理临时目录的测试上下文
 * @param args 额外的服务器参数
 */
export async function managedServer(t: TestContext, ...args: string[]) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-http-"));
	const home = join(root, "profile");
	const releases = join(root, "releases");
	mkdirSync(join(releases, "0.1.0"), { recursive: true });
	writeFileSync(join(releases, "0.1.0", "package.json"), JSON.stringify({ name: "@agent-insights/cli", version: "0.1.0" }));
	const env = {
		...process.env, AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: resolve("market.json"), AGENT_INSIGHTS_RELEASES: releases,
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), COPILOT_HOME: join(root, "copilot"),
		VSCODE_USER_HOME: join(root, "vscode"), UED_HOME: join(root, "ued"),
	};
	const child = fork("dist/cli.mjs", ["serve", "--port", "0", "--lang", "en", ...args], { env, silent: true, execArgv: [] });
	t.after(async () => {
		if (child.connected) {
			const stopped = once(child, "exit");
			child.disconnect();
			await stopped;
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const [output] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(10000) });
	const url = /https?:\/\/[^/]+\//.exec(String(output))?.[0];
	assert.ok(url);

	/**
	 * 通过独立 CLI 进程修改同一实例
	 * @param command 命令及选项
	 */
	function cli(...command: string[]) {
		return execFileSync(process.execPath, ["dist/launcher.mjs", ...command], { env, encoding: "utf8" });
	}

	return { root, home, url, cli };
}
