import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IPluginV2, IReadonlySnapshot } from "@agent-insights/sdk";
import { readAnalysisV2, readPluginV2 } from "./index.js";

/** 两个会话故意复用入口名，并将默认入口排在第二位 */
const plugin: IPluginV2 = {
	id: "fixture", name: "Fixture", version: "1.0.0", apiVersion: 2,
	messages: { logs: { args: {}, defaultMessage: "Logs", context: "Log source" } },
	roots: [
		{ id: "logs", required: true, purpose: { key: "logs" } },
		{ id: "archive", required: false, purpose: { key: "logs" } },
	],
	source: {
		/**
		 * 仅将授权日志根中的文件作为可选会话
		 * @param ctx 发现任务上下文
		 */
		async *discover(ctx) {
			yield { id: "notice", label: { raw: "notice" }, entries: [] };
			for await (const file of ctx.root("logs")!.files.glob("*.jsonl")) {
				yield {
					id: file.key, label: { raw: file.name }, preferred: "recent",
					entries: [
						{ id: "original", resource: file.key },
						{ id: "recent", resource: file.key, root: "logs" },
					],
				};
			}
		},

		/**
		 * 分批还原消息以核对命名根下的版本和物理行号
		 * @param ctx 入口读取上下文
		 * @param entry 默认根或日志根中的同名入口
		 */
		async *open(ctx, entry) {
			const root = ctx.root(entry.root ?? "default")!;
			for await (const row of root.jsonl(await root.files.resolve(entry))) {
				yield ctx.events.message({ role: "user", text: row.value.text, evidence: row.ref });
			}
		},
	},
};

/**
 * 每个用例使用独立的合成目录，默认根和命名根含同名文件
 * @param t 负责回收临时材料的用例
 */
function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "ainsights-testing-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
	const root = join(dir, "default");
	const logs = join(dir, "logs");
	mkdirSync(root);
	mkdirSync(logs);
	writeFileSync(join(root, "a.jsonl"), '{"text":"old"}\n');
	writeFileSync(join(logs, "a.jsonl"), '{"text":"one"}\n{"text":"two"}\n{"text":');
	return { root, roots: { logs } };
}

test("API 2 测试助手按默认入口还原命名根的多批消息，并报告缺失根及未完成末行", async t => {
	const { root, roots } = fixture(t);
	const { sessions, trace, missing, partial } = await readPluginV2(plugin, root, { roots });
	assert.deepEqual(sessions.map(row => row.id), ["notice", "a.jsonl"]);
	assert.deepEqual(trace?.entities.map(row => row.text), ["one", "two"]);
	assert.deepEqual(missing, ["archive"]);
	assert.deepEqual(partial.map(ref => [ref.root, ref.path, ref.line]), [["logs", "a.jsonl", 3]]);
	assert.equal(partial[0]?.resourceVersion, trace?.entities[0]?.evidence[0]?.resourceVersion);
});

test("API 2 测试助手对缺失和歧义入口报错，允许限定会话消歧", async t => {
	const { root, roots } = fixture(t);
	writeFileSync(join(roots.logs, "b.jsonl"), "");
	const options = { roots, entryId: "original" };
	await assert.rejects(readPluginV2(plugin, root, options), { code: "testing.ambiguousEntry" });
	await assert.rejects(readPluginV2(plugin, root, { ...options, sessionId: "missing" }), { code: "testing.missingEntry" });
	const result = await readPluginV2(plugin, root, { ...options, sessionId: "a.jsonl" });
	assert.deepEqual(result.trace?.entities.map(row => row.text), ["old"]);
	assert.deepEqual(result.partial, []);
});

test("API 2 测试助手沿用宿主的根授权、取消和跨批次重复身份校验", async t => {
	const { root, roots } = fixture(t);
	await assert.rejects(readPluginV2(plugin, root), { code: "root.required" });
	await assert.rejects(readPluginV2(plugin, root, { roots, signal: AbortSignal.abort() }), { name: "AbortError" });
	const duplicate: IPluginV2 = { ...plugin, source: {
		discover: plugin.source!.discover,
		/**
		 * 最后一批重复提交第一条消息，整个入口必须失败
		 * @param ctx 入口读取上下文
		 * @param entry 要重复还原的入口
		 */
		async *open(ctx, entry) {
			yield* plugin.source!.open(ctx, entry);
			yield* plugin.source!.open(ctx, entry);
		},
	} };
	await assert.rejects(readPluginV2(duplicate, root, { roots }), { code: "stage.duplicateId" });
});

test("API 2 分析助手单独验证只读快照上的追加结果", async () => {
	const view: IReadonlySnapshot = {
		id: "synthetic",
		/** 空快照只允许输出不指向实体的诊断 */
		async page() { return []; },
	};
	const analyzer: IPluginV2 = {
		id: "audit", name: "Audit", version: "1.0.0", apiVersion: 2,
		messages: { empty: { args: {}, defaultMessage: "Empty", context: "Snapshot" } },
		/**
		 * 验证来源快照和信号完整传入
		 * @param snapshot 由调用方提供的合成快照
		 * @param signal 当前分析任务的取消信号
		 */
		async *analyze(snapshot, signal) {
			assert.equal(snapshot, view);
			signal.throwIfAborted();
			yield { diagnostics: [{ code: "plugin.audit.empty", message: { key: "empty" } }] };
		},
	};
	const data = await readAnalysisV2(analyzer, view);
	assert.equal(data.diagnostics[0]?.code, "plugin.audit.empty");
	assert.deepEqual(data.measurements, []);
	await assert.rejects(readAnalysisV2(analyzer, view, AbortSignal.abort()), { name: "AbortError" });
});
