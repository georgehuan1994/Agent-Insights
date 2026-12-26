import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { onCleanup } from "./cli-server.js";

test("浏览器关闭失败后仍按顺序停止服务并清理目录，保留所有清理错误", async t => {
	// 捕获框架收到的清理钩子，主动触发异常路径并核对最终报告
	const hook = t.mock.method(t, "after", () => {});
	const steps: string[] = [];
	onCleanup(t, () => { steps.push("目录"); });
	onCleanup(t, async () => {
		await Promise.resolve();
		steps.push("服务");
		throw new Error("服务停止失败");
	});
	onCleanup(t, () => {
		steps.push("浏览器");
		throw new Error("浏览器关闭失败");
	});

	assert.equal(hook.mock.callCount(), 1);
	const cleanup = hook.mock.calls[0]!.arguments[0]!;
	await assert.rejects(async () => cleanup(t, assert.ifError), /浏览器关闭失败[\s\S]*服务停止失败/);
	assert.deepEqual(steps, ["浏览器", "服务", "目录"]);
});

test("浏览器测试正常退出时不保活，遗留计时器时输出诊断并使测试文件失败", t => {
	const root = mkdtempSync(join(tmpdir(), "insights-exit-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "sample.browser.mjs");
	const watcher = new URL("./browser-exit.ts", import.meta.url);

	/**
	 * 在独立的测试运行器中模拟浏览器测试文件，限制回归时的等待时间
	 * @param mode 模拟慢速正常关闭、资源泄漏或关闭失败后仍有资源占用
	 */
	function run(mode: "slow" | "leak" | "failed") {
		writeFileSync(file, `
			import { test } from "node:test";
			import { setTimeout as delay } from "node:timers/promises";
			import { watchBrowserExit } from ${JSON.stringify(watcher.href)};
			watchBrowserExit(async () => {
				if ("${mode}" === "slow") await delay(350);
				if ("${mode}" === "failed") throw new Error("close failed");
			}, 200);
			test("sample", () => { if ("${mode}" !== "slow") setInterval(() => {}, 60_000); });
		`);
		return spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", file], {
			env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: "utf8", windowsHide: true, timeout: 10_000,
		});
	}

	// 正常关闭耗时超过退出宽限，诊断计时必须从关闭完成后开始
	const clean = run("slow");
	assert.equal(clean.status, 0, clean.stdout + clean.stderr);
	assert.doesNotMatch(clean.stdout + clean.stderr, /活跃资源/);

	// Node 会将测试文件的标准错误并入测试报告，诊断必须在外层命令中可见
	for (const mode of ["leak", "failed"] as const) {
		const stuck = run(mode);
		const log = stuck.stdout + stuck.stderr;
		assert.equal(stuck.status, 1, log);
		assert.match(log, /sample\.browser\.mjs PID \d+ 活跃资源 .*"Timeout":[1-9]/);
		if (mode === "failed") assert.match(log, /close failed/);
	}
});
