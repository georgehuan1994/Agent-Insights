import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { IPluginV2 } from "@agent-insights/sdk";
import { changed, editorLocation } from "./resources.js";
import { createContextV2 } from "./roots.js";
import { discoverV2, ingestV2 } from "./ingest.js";

/**
 * 完整读取合成来源的一次枚举，保留插件发出的先后顺序
 * @param items 单次发现、回放或文件遍历
 */
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
	const results: T[] = [];
	for await (const item of items) results.push(item);
	return results;
}

/** 两个根可同时包含同名日志，第三个可选根故意不绑定 */
const plugin: IPluginV2 = {
	id: "sample", name: "Sample", version: "1.0.0", apiVersion: 2,
	roots: [
		{ id: "extra", required: true, purpose: { key: "details" } },
		{ id: "archive", required: false, purpose: { key: "details" } },
	],
	messages: { details: { args: {}, defaultMessage: "Read details", context: "Session source" } },
	source: {
		/**
		 * 枚举两个授权目录下的会话
		 * @param ctx 本次发现任务
		 */
		async *discover(ctx) {
			for (const root of [ctx, ctx.root("extra")!]) {
				for await (const file of root.files.glob("*.jsonl")) yield root.session.fromFile(file);
			}
		},
		/**
		 * 从选中根读取消息，不创建任何操作
		 * @param ctx 本次还原任务
		 * @param entry 已发现的单文件入口
		 */
		async *open(ctx, entry) {
			const root = ctx.root(entry.root ?? "default")!;
			for await (const line of root.jsonl(await root.files.resolve(entry))) {
				yield ctx.events.message({ role: "assistant", text: line.value.text, evidence: line.ref });
			}
		},
	},
};

/**
 * 为每个用例分配独立目录和授权任务，释放读事务后再清理文件
 * @param t 当前测试上下文
 */
function sample(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "ainsights-roots-"));
	const primary = join(dir, "primary");
	const extra = join(dir, "extra");
	mkdirSync(primary);
	mkdirSync(extra);
	const abort = new AbortController();
	const lease = createContextV2(plugin, primary, { extra }, abort.signal);
	t.after(() => {
		lease.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	});
	return { primary, extra, abort, ...lease };
}

test("M1 根授权 · 缺必需根及未声明绑定被拒绝，可选根只报告别名", async t => {
	const { primary, extra, abort, ctx, missing, stamps } = sample(t);
	const signal = abort.signal;
	assert.throws(() => createContextV2(plugin, primary, {}, signal), { code: "root.required", args: { root: "extra" } });
	assert.throws(() => createContextV2(plugin, primary, { extra, unexpected: extra }, signal), { code: "root.undeclared" });
	assert.deepEqual(missing, ["archive"]);
	assert.equal(ctx.root("archive"), undefined);
	assert.throws(() => ctx.root("unknown"), { code: "root.undeclared" });
	assert.equal(ctx.root("default")?.files, ctx.files);

	// 显式授权了第二个根也不能通过第一个根穿越访问它
	writeFileSync(join(extra, "demo.jsonl"), "{}");
	symlinkSync(extra, join(primary, "other"), process.platform === "win32" ? "junction" : "dir");
	await assert.rejects(ctx.files.text("other/demo.jsonl"), { code: "resource.read", message: "resource.read" });
	await assert.rejects(ctx.files.text("other/missing.jsonl"), { code: "resource.read" });
	assert.equal(stamps.size, 0);
	assert.deepEqual(await collect(ctx.files.glob("**/*.jsonl")), []);
	for (const key of ["../extra/demo.jsonl", join(extra, "demo.jsonl"), "a\\b", "a:b", "./demo.jsonl"]) {
		await assert.rejects(ctx.files.bytes(key), { code: "resource.path" });
	}
	await assert.rejects(ctx.files.text("demo.jsonl", -1), { code: "resource.limit" });
});

test("M1 根授权 · 同名消息入口和证据可区分，序号跨根独立于身份", async t => {
	const { primary, extra, ctx, stamps, validateEvidence } = sample(t);
	const key = "same.jsonl";
	for (const root of [primary, extra]) writeFileSync(join(root, key), '{"text":"hello"}\n');
	const sessions = await collect(plugin.source!.discover(ctx));
	assert.deepEqual(sessions.map(s => s.id), [key, "extra:" + key]);
	const [a, b] = sessions.map(s => s.entries[0]!);
	assert.ok(a && b);
	await assert.rejects(ctx.files.resolve(b), { code: "resource.root" });
	assert.throws(() => ctx.evidence(key), { code: "evidence.unread" });

	// 同名且内容相同仍以根和资源位置区分，不借用另一根的版本
	const batches = [...await collect(plugin.source!.open(ctx, b)), ...await collect(plugin.source!.open(ctx, a))];
	const [first, second] = batches.map(batch => batch.entities![0]!);
	assert.ok(first && second);
	assert.equal(first.facts, undefined);
	assert.deepEqual(first.message, { speaker: "assistant", stage: "unknown" });
	assert.deepEqual([first.sequence, second.sequence], [0, 1]);
	assert.notEqual(first.id, second.id);
	assert.equal("start" in first, false);
	const ref = first.evidence[0]!;
	assert.equal(ref.root, "extra");
	assert.equal(ref.path, key);
	validateEvidence(ref);
	assert.throws(() => validateEvidence({ ...ref, root: "default" }), { code: "evidence.version" });
	assert.throws(() => validateEvidence({ ...ref, root: "archive" }), { code: "evidence.root" });
	assert.throws(() => validateEvidence({ ...ref, path: "unread.jsonl" }), { code: "evidence.unread" });
	assert.match(editorLocation(extra, stamps, key)!, /\/extra\/same.jsonl:1:1$/);
});

test("M1 证据 · 按解压后的 UTF-8 字节和物理行核对 JSON Pointer", async t => {
	const { extra, ctx, validateEvidence } = sample(t);
	const key = "input.jsonl.zst";
	const head = '{"text":"零"}\r\n\n';
	const text = head + '{"parts":[{"a/b~c":0}]}\n';
	writeFileSync(join(extra, key), zstdCompressSync(Buffer.from(text)));
	const source = ctx.root("extra")!;
	const rows = await collect(source.jsonl(key));
	const ref = rows[1]!.ref;
	assert.equal(ref.line, 3);
	assert.equal(ref.offset, Buffer.byteLength(head));
	assert.equal(rows[1]!.endOffset, Buffer.byteLength(text));

	// 对照转义、内容块越界、伪造正文与末尾空行，避免根据插件传回的 raw 校验证据
	validateEvidence({ ...ref, pointer: "/parts/0/a~1b~0c", masked: true, raw: "" });
	for (const pointer of ["/parts/1", "/parts/length", "/parts/-", "/parts/0/x", "/constructor"]) {
		assert.throws(() => validateEvidence({ ...ref, pointer, raw: '{"parts":[{},1]}' }), { code: "evidence.pointer" });
	}
	assert.throws(() => validateEvidence({ ...ref, line: 4 }), { code: "evidence.line" });
	assert.throws(() => validateEvidence({ ...ref, offset: head.length }), { code: "evidence.offset" });
	assert.throws(() => validateEvidence({ ...ref, offset: rows[1]!.endOffset }), { code: "evidence.offset" });
});

test("M1 证据 · 文本前缀、完整 JSON 与原始字节各自受已读取范围约束", async t => {
	const { primary, ctx, validateEvidence } = sample(t);
	const key = "data.json";
	writeFileSync(join(primary, key), '{"n":1}');
	assert.equal(await ctx.files.text(key, 3), '{"n');
	const ref = ctx.evidence(key);
	assert.throws(() => validateEvidence({ ...ref, offset: 3 }), { code: "evidence.offset" });
	assert.throws(() => validateEvidence({ ...ref, pointer: "" }), { code: "evidence.pointer" });
	assert.deepEqual(await ctx.json(key), { n: 1 });
	validateEvidence({ ...ref, pointer: "" });
	validateEvidence({ ...ref, pointer: "/n" });

	// 插件可以修改取回的字节，但不能改掉宿主用于核验的原始内容
	const other = "bytes";
	writeFileSync(join(primary, other), '{"x":1}');
	const bytes = await ctx.files.bytes(other);
	bytes[2] = 121;
	validateEvidence({ ...ctx.evidence(other), pointer: "/x" });
	assert.throws(() => validateEvidence({ ...ctx.evidence(other), pointer: "/y" }), { code: "evidence.pointer" });
});

test("M1 读取边界 · 保留同名未完成末行，任何已读根被替换都拒绝整次快照", async t => {
	const { primary, extra, ctx, coherent, partial, stamps } = sample(t);
	const key = "running.jsonl";
	const prefix = '{"text":"ok"}\n{"text":';
	for (const path of [primary, extra]) writeFileSync(join(path, key), prefix);
	for (const source of [ctx, ctx.root("extra")!, ctx]) assert.equal((await collect(source.jsonl(key))).length, 1);
	assert.deepEqual(partial.map(row => [row.root, row.path, row.line]), [["default", key, 2], ["extra", key, 2]]);
	assert.equal(coherent(), true);

	// 允许追加完整前缀之后的内容，但原始编辑器定位必须拒绝使用变更过的版本
	writeFileSync(join(extra, key), prefix + '"next"}\n');
	assert.equal(coherent(), true);
	assert.equal(changed(stamps), true);
	assert.equal(editorLocation(extra, stamps, key), undefined);
	writeFileSync(join(extra, key), prefix.replace("ok", "no") + '"next"}\n');
	assert.equal(coherent(), false);
});

test("M1 读取边界 · 只读数据库不能伪造文本坐标，关闭任务释放事务并禁止继续读取", async t => {
	const { extra, ctx, validateEvidence, close } = sample(t);
	const key = "store.sqlite";
	const db = new DatabaseSync(join(extra, key));
	try {
		db.exec("CREATE TABLE records (n INTEGER); INSERT INTO records VALUES(1)");
	} finally {
		db.close();
	}
	const source = ctx.root("extra")!;
	assert.equal((await source.sqlite.openReadonly(key, "SELECT n FROM records"))[0]?.n, 1);
	await assert.rejects(source.sqlite.openReadonly(key, "DELETE FROM records"), { code: "resource.read" });
	const ref = source.evidence(key);
	validateEvidence(ref);
	assert.throws(() => validateEvidence({ ...ref, line: 1 }), { code: "evidence.location" });
	close();
	await assert.rejects(source.files.bytes(key), { name: "AbortError" });
});

test("M1 取消 · 父任务信号中断跨根枚举、JSONL、证据核验与新读取", async t => {
	const { primary, extra, ctx, abort, validateEvidence } = sample(t);
	for (const key of ["first", "second"]) writeFileSync(join(primary, key), "text");
	writeFileSync(join(extra, "lines"), "{}\n{}");
	const files = ctx.files.glob("*")[Symbol.asyncIterator]();
	const lines = ctx.root("extra")!.jsonl("lines")[Symbol.asyncIterator]();
	assert.ok((await files.next()).value);
	const ref = (await lines.next()).value.ref;
	abort.abort();
	assert.equal(ctx.signal.aborted, true);
	await assert.rejects(files.next(), { name: "AbortError" });
	await assert.rejects(lines.next(), { name: "AbortError" });
	await assert.rejects(ctx.files.text("first"), { name: "AbortError" });
	assert.throws(() => validateEvidence(ref), { name: "AbortError" });
});

test("M1 入口版本不稳定时重读一次，第二次仍变化则放弃所有批次", async t => {
	const { primary, extra, abort } = sample(t);
	const options = { root: primary, roots: { extra }, signal: abort.signal };
	const path = join(primary, "changing.jsonl");
	const entry = { id: "changing", resource: "changing.jsonl" };
	writeFileSync(path, '{"text":"first"}\n');
	let attempts = 0;
	let unstable = false;
	const changing: IPluginV2 = { ...plugin, source: {
		discover: plugin.source!.discover,
		/**
		 * 在交出最后一个批次后模拟其他进程原位改写合成日志
		 * @param ctx 当前尝试持有的只读服务
		 * @param selected 本次还原的入口
		 */
		async *open(ctx, selected) {
			attempts++;
			yield* plugin.source!.open(ctx, selected);
			if (unstable || attempts === 1) writeFileSync(path, JSON.stringify({ text: "new-" + "x".repeat(attempts) }) + "\n");
		},
	} };

	// 重读不得带入被替换版本的实体、证据和序号
	const { trace } = await ingestV2(changing, entry, options);
	assert.equal(attempts, 2);
	assert.deepEqual(trace.entities.map(item => [item.sequence, item.text]), [[0, "new-x"]]);
	unstable = true;
	await assert.rejects(ingestV2(changing, entry, options), { code: "source.changed" });
	assert.equal(attempts, 4);
});

test("M1 错误的迭代协议和未授权入口在调用来源前后具有确定诊断", async t => {
	const { primary, extra, abort } = sample(t);
	const options = { root: primary, roots: { extra }, signal: abort.signal };
	const bad = { ...plugin, source: { ...plugin.source, discover: () => [] } } as unknown as IPluginV2;
	await assert.rejects(discoverV2(bad, options), { code: "plugin.stream", args: { capability: "discover" } });
	await assert.rejects(ingestV2(plugin, { id: "unavailable", root: "archive" }, options), { code: "root.unavailable" });
});
