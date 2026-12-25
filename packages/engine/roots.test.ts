import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { IPluginV2 } from "@agent-insights/sdk";
import { changed, editorLocation, withReadMetrics } from "./resources.js";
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

test("M3 JSONL 跨块 UTF-8、CRLF、空白行和未换行末条按解压后物理字节定位", async t => {
	const { primary, ctx, validateEvidence } = sample(t);
	const size = 128 * 1024;
	// 第一个多字节字符落在块边界上，第二个边界位于 CR 和 LF 之间
	const prefix = '{"a":"' + "x".repeat(size - 7);
	const suffix = '中"}';
	const first = prefix + suffix + " ".repeat(2 * size - Buffer.byteLength(prefix + suffix) - 1) + "\r\n";
	const two = '{"n":2}';
	const text = first + "\n" + two;
	for (const key of ["stream.jsonl", "stream.jsonl.zst"]) {
		const input = key.endsWith(".zst") ? zstdCompressSync(Buffer.from(text)) : Buffer.from(text);
		writeFileSync(join(primary, key), input);
		const counts = { read: 0, decompress: 0, parse: 0 };
		const lines = await withReadMetrics((phase, bytes, ms) => {
			counts[phase] += bytes;
			assert.ok(ms >= 0);
		}, () => collect(ctx.jsonl(key)));
		assert.deepEqual(counts, { read: input.length, decompress: key.endsWith(".zst") ? Buffer.byteLength(text) : 0, parse: Buffer.byteLength(text) });
		assert.deepEqual(lines.map(({ ref, endOffset }) => [ref.line, ref.offset, endOffset]), [
			[1, 0, 2 * size + 1], [3, 2 * size + 2, Buffer.byteLength(text)],
		]);
		assert.equal(lines[0]?.ref.raw, first.slice(0, -2));
		assert.equal(lines[1]?.ref.raw, two);

		// 回查已经离开当前块的原文，不能借用插件提交的伪造字段
		validateEvidence({ ...lines[0]!.ref, pointer: "/a", raw: "{}" });
		assert.throws(() => validateEvidence({ ...lines[0]!.ref, pointer: "/n", raw: two }), { code: "evidence.pointer" });
		validateEvidence({ ...lines[1]!.ref, pointer: "/n" });
		assert.equal(await ctx.files.text(key, size), prefix);
		assert.equal(await ctx.files.text(key), text);
		assert.deepEqual(Buffer.concat(await collect(ctx.files.chunks(key))), Buffer.from(text));
	}
});

test("M3 Zstd 连续帧和可跳过帧可在一行内衔接，残缺帧与格式错误不发布为部分记录", async t => {
	const { primary, ctx, partial } = sample(t);
	const key = "joined.jsonl.zst";
	const a = zstdCompressSync(Buffer.from('{"n":'));
	const b = zstdCompressSync(Buffer.from("1}\n"));
	const skip = Buffer.from([0x52, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
	writeFileSync(join(primary, key), Buffer.concat([a, skip, b]));
	assert.deepEqual((await collect(ctx.jsonl(key))).map(row => row.value), [{ n: 1 }]);

	// 即使截断前已经交付过完整记录，截断的压缩帧也不能降级为普通日志末行
	const damaged = Buffer.from(a);
	damaged[4]! |= 8;
	for (const [index, bytes] of [Buffer.alloc(0), Buffer.from("private-payload"), b.subarray(0, -1),
		Buffer.concat([a, b, a.subarray(0, -1)]), skip.subarray(0, -1), damaged].entries()) {
		const path = "broken-" + index + ".jsonl.zst";
		writeFileSync(join(primary, path), bytes);
		await assert.rejects(collect(ctx.jsonl(path)), { code: "source.format", args: { format: "zstd" } });
	}
	assert.deepEqual(partial, []);
});

test("M3 前缀采样只交付实际读取范围，API 2 提前退出或修改字节不得变更原始证据", async t => {
	const { primary, ctx, validateEvidence, coherent } = sample(t);
	const key = "active.jsonl";
	const first = '{"one":"ok"}\n';
	const body = first + '{"two":"large-' + "z".repeat(512 * 1024) + '"}\n';
	writeFileSync(join(primary, key), body);
	let read = 0;
	await withReadMetrics((phase, size) => { if (phase === "read") read += size; }, async () => {
		for await (const row of ctx.jsonl(key)) {
			assert.equal(row.ref.raw, first.trimEnd());
			break;
		}
	});
	assert.ok(read > 0 && read < Buffer.byteLength(body));
	const ref = ctx.evidence(key);
	assert.throws(() => validateEvidence({ ...ref, line: 2 }), { code: "evidence.line" });
	assert.throws(() => validateEvidence({ ...ref, offset: first.length }), { code: "evidence.offset" });
	for await (const chunk of ctx.files.chunks(key, first.length)) {
		assert.equal(chunk.length, first.length);
		chunk.fill(0);
	}
	validateEvidence({ ...ref, line: 1, pointer: "/one" });

	// 后续读取固定在本次首次观察到的长度，追加的第三行留待下次快照
	appendFileSync(join(primary, key), '{"three":true}\n');
	assert.equal((await collect(ctx.jsonl(key))).length, 2);
	assert.equal(coherent(), true);
	validateEvidence({ ...ref, line: 2, pointer: "/two" });
	assert.throws(() => validateEvidence({ ...ref, line: 3 }), { code: "evidence.line" });
});

test("M3 更长的后续扫描不能冲掉被覆盖的早期前缀依据", async t => {
	const { primary, ctx, coherent } = sample(t);
	const key = "changed.jsonl";
	const text = '{"value":"before"}\n';
	writeFileSync(join(primary, key), text);
	assert.equal(await ctx.files.text(key, 11), text.slice(0, 11));
	writeFileSync(join(primary, key), text.replace("before", "change") + "{}\n");
	await collect(ctx.jsonl(key));
	assert.equal(coherent(), false);
});

test("M3 读取中途取消与截短不会产生成功的尾页，文本损坏按格式报错", async t => {
	const { primary, ctx, abort } = sample(t);
	const key = "chunks.jsonl";
	writeFileSync(join(primary, key), "a".repeat(300_000));
	const chunks = ctx.files.chunks(key)[Symbol.asyncIterator]();
	assert.equal((await chunks.next()).done, false);
	truncateSync(join(primary, key), 12);
	await assert.rejects(chunks.next(), { code: "source.changed" });

	const invalid = Buffer.from([123, 34, 120, 34, 58, 34, 0xc0, 0x80, 34, 125, 10]);
	writeFileSync(join(primary, "invalid.jsonl"), invalid);
	await assert.rejects(collect(ctx.jsonl("invalid.jsonl")), { code: "source.format", args: { format: "utf8", line: 1 } });
	writeFileSync(join(primary, "bad.json"), "{invalid}");
	await assert.rejects(ctx.json("bad.json"), { code: "source.format", args: { format: "json" } });
	await assert.rejects(collect(ctx.files.chunks(key, -1)), { code: "resource.limit" });

	// 首块之后立即取消，后续压缩帧不再读取
	const large = "cancel.jsonl.zst";
	const frame = zstdCompressSync(Buffer.from('{"value":1}\n'));
	const tail = zstdCompressSync(Buffer.from('{"value":2}\n'));
	writeFileSync(join(primary, large), Buffer.concat([frame, tail]));
	await withReadMetrics((phase, n) => {
		if (phase === "decompress" && n) abort.abort();
	}, async () => {
		await assert.rejects(collect(ctx.jsonl(large)), { name: "AbortError" });
	});
});
