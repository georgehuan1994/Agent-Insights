import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { BuildError, run, type IJob, type IRunOptions } from "../packages/engine/process.js";
import type { IBuildStatus } from "../packages/engine/protocol.js";
import { openSnapshotV2 } from "../packages/engine/snapshot-v2.js";

const worker = pathToFileURL(resolve("dist/worker.mjs"));

/**
 * 模拟旧快照已可读，下一次重建始终尝试替换同一路径
 * @param t 本次故障场景的独立清理队列
 */
async function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "m3-faults-"));
	t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
	const root = join(dir, "input");
	mkdirSync(root);
	const module = join(dir, "source.mjs");
	buildSync({ entryPoints: ["tests/fixtures/m3/faults.ts"], platform: "node", bundle: true, format: "esm", outfile: module });
	const file = join(dir, "snapshot.sqlite");
	const job: IJob = { id: "faults", module, root, apiVersion: 2, packageVersion: "1.0.0", file, entry: { id: "normal" }, snapshotId: "old" };
	const original = "stable-" + "s".repeat(8192);
	writeFileSync(join(root, "events.jsonl"), JSON.stringify({ text: original }) + "\n");
	const published = await run(job, undefined, worker);
	assert.equal(published.count, 1);
	assert.ok(published.metrics && published.metrics.spilled > 0);
	const previous = readFileSync(file);
	const replacement = "new-" + "a".repeat(8192);
	const next = JSON.stringify({ text: replacement }) + "\n";
	writeFileSync(join(root, "events.jsonl"), next);
	writeFileSync(join(root, "corrupt.jsonl"), next + "synthetic-secret\n");

	/** 子进程 close 晚于任务拒绝，允许其释放 SQLite 句柄再核对暂存文件 */
	async function cleaned() {
		const deadline = Date.now() + 5000;
		while (readdirSync(dir).some(name => name.includes(".pending") || name.endsWith(".stage"))) {
			assert.ok(Date.now() < deadline, "故障后仍有候选快照或暂存数据");
			await wait(20);
		}
	}

	/**
	 * 从旧版或重试后发布的新版本读取完整证据，确认快照身份和正文一致
	 * @param id 预期快照版本
	 * @param text 对应版本的完整长文本
	 */
	async function verify(id: string, text: string) {
		const reader = openSnapshotV2(file, id, new AbortController().signal);
		try {
			assert.equal((await reader.view.page("entities", 0, 2))[0]?.text, text);
			assert.equal((await reader.view.page("operations", 0, 2))[0]?.anchor, "call");
		} finally {
			reader.close();
		}
	}

	/**
	 * 在指定故障下运行真实 Worker，验证错误分类、隐私、原子发布及回收
	 * @param id 合成插件的故障入口
	 * @param code 预期稳定错误代码
	 * @param options 收紧后的进程预算或取消回调
	 * @param signal 本次任务专用取消信号
	 */
	async function fail(id: string, code: string, options: IRunOptions = {}, signal?: AbortSignal) {
		const messages: IBuildStatus[] = [];
		const task = run({ ...job, snapshotId: "failed", entry: { id } }, signal, worker, {
			...options, progress: status => {
				messages.push(status);
				options.progress?.(status);
			},
		});
		await assert.rejects(task, (error: unknown) => {
			assert.ok(error instanceof BuildError);
			assert.equal(error.code, code);
			assert.equal(error.status.code, code);
			assert.ok(error.status.stage);
			assert.equal(error.status.retryable, ["source.changed", "worker.unknown", "worker.cancelled", "resource.timeout", "resource.memory"].includes(code));
			if (code === "resource.timeout") assert.equal(error.args.timeoutMs, options.timeoutMs);
			if (code === "resource.memory") assert.equal(error.args.heapMiB, options.heapMiB);
			if (code === "source.format") assert.equal(error.args.line, 2);
			assert.doesNotMatch(JSON.stringify([error, error.message, messages]), /synthetic-secret|m3-faults-|events\.jsonl|corrupt\.jsonl|source\.mjs/);
			return true;
		});
		await cleaned();
		assert.deepEqual(readFileSync(file), previous);
		await verify("old", original);
		return messages;
	}

	/** 重新写入稳定的合成输入并从干净暂存区完成原子替换 */
	async function retry() {
		writeFileSync(join(root, "events.jsonl"), next);
		const result = await run({ ...job, snapshotId: "new" }, undefined, worker);
		await cleaned();
		assert.equal(result.count, 1);
		await verify("new", replacement);
	}
	return { fail, retry };
}

test("M3 真实 Worker 在读取、关联、发布及最终换版前取消，保留原快照并回收临时文件", async t => {
	const sample = await fixture(t);
	for (const stage of ["read", "associate", "publish", "ready"] as const) {
		const controller = new AbortController();
		const messages = await sample.fail("normal", "worker.cancelled", {
			progress: status => { if (status.stage === stage) controller.abort(); },
		}, controller.signal);
		assert.equal(messages.at(-1)?.stage, stage);
		if (stage !== "read") assert.ok(messages.at(-1)!.metrics!.spilled > 0);
	}
	await sample.retry();
});

test("M3 真实 Worker 区分来源变化、损坏输入、未知异常及非零退出，错误不泄漏来源信息", async t => {
	const sample = await fixture(t);
	await sample.fail("unstable", "source.changed");
	await sample.fail("corrupt", "source.format");
	await sample.fail("unknown", "worker.unknown");
	await sample.fail("exit", "worker.unknown");
	await sample.retry();
});

test("M3 真实 Worker 仅在 V8 明确报告堆不足时归类内存故障，超时另行分类", async t => {
	const sample = await fixture(t);
	await sample.fail("timeout", "resource.timeout", { timeoutMs: 1200 });
	await sample.fail("memory", "resource.memory", { heapMiB: 48, timeoutMs: 15_000 });
	await sample.retry();
});
