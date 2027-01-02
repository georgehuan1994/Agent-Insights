import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { IPlugin, ITraceBatch } from "@agent-insights/sdk";
import { readPlugin } from "@agent-insights/testing";
import sample from "../examples/my-agent/index.js";
import claude from "../plugins/claude-code/index.js";
import codex from "../plugins/codex/index.js";
import copilot from "../plugins/copilot/index.js";
import { sampleHost } from "../plugins/ued/fixture.js";
import ued from "../plugins/ued/index.js";
import { claudeReadFiles } from "./fixtures/products/claude.js";
import { codexRead } from "./fixtures/products/codex.js";
import { copilotReads, copilotSdk } from "./fixtures/products/copilot.js";

/**
 * 保留真实入口和授权读取，只改变同一入口内的交付边界
 * @param plugin 需要验证的正式来源
 * @param split 是否把每个集合拆成逐项交付，并让关系先于目标到达
 */
function rebatch(plugin: IPlugin, split: boolean): IPlugin {
	const source = plugin.source!;
	return { ...plugin, source: {
		discover: source.discover,

		/**
		 * 收齐合成样本中的各个集合，不拆开活动与所属事实
		 * @param ctx 当前来源绑定的读取服务
		 * @param entry 本次核验的合成入口
		 */
		async *open(ctx, entry) {
			const trace: Required<ITraceBatch> = {
				relations: [], references: [], actors: [], artifacts: [], revisions: [], entities: [], measurements: [], diagnostics: [],
			};
			for await (const batch of source.open(ctx, entry)) {
				for (const key of Object.keys(trace) as (keyof ITraceBatch)[]) {
					for (const row of batch[key] ?? []) (trace[key] as unknown[]).push(structuredClone(row));
				}
			}

			// 关系需要在整个入口内核实，切批不能改变同一集合的原始顺序
			if (!split) yield trace;
			else for (const [key, rows] of Object.entries(trace)) {
				for (const row of rows) yield { [key]: [row] };
			}
		},
	} };
}

// 固定活动、操作和尝试三种计数，避免同一错误在两种交付方式下都被接受
for (const [name, plugin, files, expected] of [
	["Codex", codex, codexRead, [5, 2, 1]],
	["Claude Code", claude, claudeReadFiles(), [14, 2, 0]],
	["Copilot CLI", copilot, copilotSdk(), [5, 3, 2]],
	["Copilot VS Code", copilot, copilotReads(), [39, 36, 0]],
	["UED", ued, {}, [8, 2, 0]],
	["My Agent", sample, {}, [4, 2, 1]],
] as const) {
	test(name + " 的原始批次、整批和逐项交付得到相同入口快照", async t => {
		const root = mkdtempSync(join(tmpdir(), "ainsights-activities-"));
		t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
		for (const [key, content] of Object.entries(files)) {
			const file = join(root, key);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, content);
		}
		if (plugin === ued) sampleHost(root, "demo01", "123e4567-e89b-12d3-a456-426614174000");

		// 示例的交错请求来自附加根，不能误用默认演示入口
		const path = plugin === sample ? "examples/my-agent/fixtures" : root;
		const options = plugin === sample ? { roots: { archive: "examples/my-agent/archive" }, entryId: "archive:batch.log" } : {};
		const baseline = await readPlugin(plugin, path, options);
		assert.ok(baseline.trace && baseline.operations);
		assert.deepEqual([baseline.trace.entities.length, baseline.operations.length,
			baseline.operations.flatMap(operation => operation.attempts).length], expected);

		// 同时比较原始证据、结果、身份争议和未决目标，不能仅核对数量
		for (const split of [false, true]) {
			assert.deepEqual(await readPlugin(rebatch(plugin, split), path, options), baseline);
		}
	});
}
