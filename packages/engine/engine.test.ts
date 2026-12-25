import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IEntity, IMeasurement, IPlugin } from "@agent-insights/sdk";
import { emptyTrace, merge, validatePlugin, validateSessions, validateTrace } from "./contract.js";
import { identity, IndexStore, publish, readings, safe } from "./index-store.js";
import { visibleRecord } from "./redact.js";
import { changed, context, editorLocation, ReadBoundary, type TStamps } from "./resources.js";
import { entryKey } from "./workspace.js";

/**
 * 为每次读取建立独立的临时目录
 * @param t 测试用例
 */
function directory(t: TestContext) {
	const path = mkdtempSync(join(tmpdir(), "insights-test-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

/**
 * 生成无真实会话内容的合成活动
 * @param sequence 零基活动序号
 */
function event(sequence: number): IEntity {
	return { id: "id" + sequence, type: "event", kind: "message.user", title: "用户", sequence, evidence: [] };
}

test("目录入口摘要偶然匹配凭据格式时仍按原值定位，与普通入口使用相同编码", () => {
	// 第 357 个合成目录的 Base64URL 摘要中部恰好包含凭据前缀，旧版会将整个键替换为遮盖提示
	const special = entryKey("claude", "/workspace/fixtures/357", "demo", "primary");
	assert.match(special, /^[\w-]{43}$/);
	assert.notEqual(safe(special), special);
	const entry = { id: special };
	const row = visibleRecord({ attributes: { entry }, entries: [entry], preferred: special });
	assert.equal(row.entries[0]?.id, special);
	assert.equal(row.preferred, special);
	assert.notEqual(row.attributes.entry.id, special);
	assert.match(entryKey("claude", "/workspace/fixtures/1", "demo", "primary"), /^[\w-]{43}$/);
});

test("允许跨批次前向引用，发布前拒绝重复键、断开的边以及越界证据", () => {
	const t = emptyTrace();
	merge(t, { relations: [{ from: "id1", to: "id2", kind: "contains", confidence: "confirmed" }] });
	assert.throws(() => validateTrace(t), { name: "ContractError", code: "contract.relationTarget" });
	merge(t, { entities: [event(2), event(1)] });
	validateTrace(t);
	t.relations.push({ from: "id2", to: "id1", kind: "contains", confidence: "confirmed" });
	assert.throws(() => validateTrace(t), /循环/);
	t.relations.pop();
	t.entities[0]!.evidence.push({ path: "../secret", line: 0 });
	assert.throws(() => validateTrace(t), /位置/);
	merge(t, { entities: [event(2)] });
	assert.throws(() => validateTrace(t), /重复/);
	assert.throws(() => validateSessions([{ id: "root", title: "测试", entries: [], preferred: "missing" }]), /目录/);
	const plugin: IPlugin = { apiVersion: 1, id: "custom", version: "1.0.0", name: "测试", analyze: () => ({}) };
	assert.throws(() => validatePlugin({ ...plugin, contributes: { columns: [{ id: "message", field: "absent", title: "未知字段" }] } }), /字段/);
	assert.throws(() => validatePlugin({ ...plugin, contributes: { metrics: [{ id: "g", title: "读数", mode: "gauge", unit: "token", aggregation: "sum" }] } }), /增量/);
});

test("活跃日志允许完整前缀之后的追加，覆盖前文或替换文件时拒绝发布", async t => {
	const root = directory(t);
	const path = join(root, "running.jsonl");
	const boundary = new ReadBoundary();
	const versions: TStamps = new Map();
	const ctx = context(root, versions, undefined, boundary);
	const prefix = '{"value":1}\n{"value":';
	writeFileSync(path, prefix);
	const values = [];
	for await (const item of ctx.jsonl("running.jsonl")) values.push(item.value.value);
	assert.deepEqual(values, [1]);
	assert.equal(boundary.partial.get("running.jsonl"), 2);
	writeFileSync(path, prefix + '2}\n');
	assert.ok(boundary.coherent(versions));
	assert.ok(changed(versions));
	writeFileSync(path, prefix.replace("1", "3") + '2}\n');
	assert.equal(boundary.coherent(versions), false);
	boundary.close();
});

test("资源边界、缺失文件、字节偏移和取消信号", async t => {
	const root = directory(t);
	const versions: TStamps = new Map();
	const abort = new AbortController();
	const ctx = context(root, versions, abort.signal);
	const body = '{"text":"零"}\r\n';
	writeFileSync(join(root, "messages.log"), body + '{"text":"一"}');
	await assert.rejects(ctx.files.text("../outside"));
	await assert.rejects(ctx.files.text(join(root, "messages.log")));
	await assert.rejects(ctx.files.text("absent.txt"));
	assert.equal(changed(versions), false);
	const rows = [];
	for await (const row of ctx.jsonl("messages.log")) rows.push(row);
	assert.equal(rows[1]!.ref.offset, Buffer.byteLength(body));
	assert.equal(rows[1]!.ref.line, 2);
	assert.match(editorLocation(root, versions, "messages.log", 2)!, /^vscode:\/\/file\/.*\/messages.log:2:1$/);
	writeFileSync(join(root, "unregistered.log"), "未经读取");
	assert.equal(editorLocation(root, versions, "unregistered.log", 1), undefined);
	assert.equal(changed(versions), false);
	writeFileSync(join(root, "absent.txt"), "出现");
	assert.equal(changed(versions), true);
	writeFileSync(join(root, "messages.log"), "内容已变");
	assert.equal(editorLocation(root, versions, "messages.log", 2), undefined);
	abort.abort();
	await assert.rejects(ctx.files.text("messages.log"), { name: "AbortError" });
});

test("计量按口径、作用域和去重键隔离，展示先后使用最后一次更新时间", () => {
	const m: IMeasurement = { metric: "output", subject: "id1", value: 23, mode: "delta", unit: "token", scope: "parent", deduplicationKey: "same" };
	const values = readings([m, { ...m, scope: "child", value: 11 }, { ...m, value: 36 }, { ...m, mode: "gauge", value: 110 }]);
	assert.deepEqual(values.map(v => v.value), [11, 36, 110]);
	const key = { namespace: "demo.item", scope: "a/b", value: "c" };
	assert.doesNotMatch(identity(key), /a\/b/);
	assert.equal(identity(key), identity({ ...key, version: 1 }));
	assert.notEqual(identity(key), identity({ ...key, scope: "a", value: "b/c" }));
	assert.notEqual(identity(key), identity({ ...key, version: 2 }));
});

test("查询投影、时钟域、文件边界和敏感信息覆盖缓存与全文索引", async t => {
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "trace.sqlite");
	const trace = emptyTrace();
	trace.entities = [
		{ ...event(2), kind: "command", type: "span", start: 300, end: 2400, title: "检查结算", actor: "agent", outcome: "failed",
			attributes: { model: "demo", path: "src/cart.ts", attempt: 2, password: "secret_attr" },
			evidence: [{ path: "app.log", line: 5, block: 0, raw: '{"password":"secret_raw","message":{"content":[{"text":"one"},{"text":"two"}]}}' }] },
		{ ...event(1), kind: "file", start: 198, title: "保存版本" },
		{ ...event(0), kind: "model", type: "span", title: "重叠区间", start: 10, duration: 400 },
		{ ...event(3), kind: "model", type: "span", clock: "separate", title: "独立时钟", start: 10, end: 999 },
	];
	trace.actors = [{ id: "agent", name: "password=secret_name" }];
	trace.artifacts = [{ id: "cart", path: "src/cart.ts" }];
	trace.revisions = [{ id: "saved", artifact: "cart", entity: "id1", before: "before", after: "access_token=secret_version" }];
	validateTrace(trace);
	publish(path, trace);
	db = new IndexStore(path);
	const row = db.entity("id2")!;
	assert.equal(row.evidence[0]?.masked, true);
	assert.doesNotMatch(readFileSync(path).toString("utf8"), /secret_/);
	assert.equal((await db.page("secret_", 0, 50)).total, 0);
	assert.equal((await db.page("type:command status:failed model:demo attempt:2 file:cart duration:>2s", 0, 2)).total, 1);
	assert.equal((await db.page("app.log:5[0]", 0, 1)).total, 1);
	assert.equal((await db.page("app.log:5[1]", 0, 1)).total, 0);
	assert.equal((await db.page("two", 0, 1)).total, 0);
	assert.ok(!("evidence" in (await db.page("", 2, 1)).items[0]!));
	assert.equal(db.summary().revisions[0]?.artifact, "cart");
	assert.ok(!("after" in db.summary().revisions[0]!));
	assert.equal(db.revision("saved")?.before, "before");
	assert.deepEqual(db.state(row, true).concurrentActivities.map(row => row.title), ["重叠区间"]);
	assert.deepEqual(db.state(row, false).concurrentActivities, []);
	assert.equal(db.state(db.entity("id1")!, true).latestFileVersions.length, 0);
	assert.equal(db.state(db.entity("id1")!, false).latestFileVersions.length, 1);
	assert.equal(db.state(db.entity("id0")!, false).latestFileVersions.length, 1);
	assert.equal(db.state(db.entity("id3")!, false).latestFileVersions.length, 0);
	assert.equal(safe({ authorization: "abc" }).authorization, "〔内容已遮盖〕");
	const secrets = safe({
		input: { token: "secret_input", client_secret: "secret_client", env: { PATH: "secret_env" } },
		message: { role: "system", content: "secret_prompt" },
		evidence: [{ raw: '{"type":"thinking","text":"secret_reasoning"}' }],
	});
	assert.doesNotMatch(JSON.stringify(secrets), /secret_/);
});

test("先遮盖完整正文再生成预览，详情与全文检索保留安全尾段", async t => {
	// Windows 需要先关闭只读连接，才能清理临时数据库
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "context.sqlite");
	const text = "项目约定\npassword=hidden_password\n" + "保留制表符\n".repeat(60) + "检查末尾标记";
	const trace = emptyTrace();
	trace.entities = [
		{ ...event(0), kind: "context", title: "AGENTS.md 项目指令", text, attributes: { sourceType: "message", preview: "hidden_pass" },
			evidence: [{ path: "sample.jsonl", line: 1, projected: true, raw: JSON.stringify({ text }) }] },
		{ ...event(1), kind: "tool", title: "exec", attributes: { input: { cmd: "pnpm test", env: { NOTE: "hidden_env" } } } },
		{ ...event(2), kind: "tool.result", title: "工具返回", attributes: { output: "password=hidden_tool" } },
		{ ...event(3), text: "password=\nhidden_multiline" },
		{ ...event(4), text: "<developer_instructions>hidden_instructions</developer_instructions>" },
		{ ...event(5), text: "secret: |\n  hidden_yaml" }
	];
	publish(path, trace);
	db = new IndexStore(path);

	// 列表不能携带整份正文或证据，仍可凭预览以外的文字找到同一项活动
	const page = await db.page("", 0, 10);
	assert.equal(page.items[0]?.text?.length, 240);
	assert.equal(page.items[0]?.attributes?.preview, undefined);
	assert.doesNotMatch(page.items[0]!.text!, /检查末尾标记/);
	assert.equal(page.items[1]?.attributes?.preview, "pnpm test");
	assert.equal(page.items[2]?.attributes?.preview, "〔内容已遮盖〕");
	assert.equal((await db.page("检查末尾标记", 0, 10)).items[0]?.id, "id0");
	const detail = db.entity("id0")!;
	assert.equal(detail.text, text.replace("password=hidden_password", "〔内容已遮盖〕"));
	assert.equal(JSON.parse(detail.evidence[0]!.raw!).text, detail.text);
	assert.equal(detail.evidence[0]?.masked, true);

	// 检验列表、详情、证据、索引文件和搜索结果都不能读到测试凭据
	assert.doesNotMatch(JSON.stringify([page, detail]), /hidden_/);
	assert.doesNotMatch(readFileSync(path).toString("utf8"), /hidden_/);
	assert.equal((await db.page("hidden_", 0, 10)).total, 0);
});

test("长工具预览先遮盖再压缩，中文名称、原始类型与完整查询可独立匹配", async t => {
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "preview.sqlite");
	const trace = emptyTrace();

	// 在截断边界两侧放入同一合成凭据，提前截取会把部分值误当作可见内容
	const query = "可见内容".repeat(80) + "查找末尾";
	const token = "x".repeat(149) + "sk-synthetic_hidden_credential" + "z".repeat(260);
	trace.entities = [
		{ ...event(0), kind: "tool", title: "Grep", attributes: {
			displayName: "搜索内容", sourceType: "Grep", preview: query, input: { pattern: query }
		} },
		{ ...event(1), kind: "tool", title: "WebSearch", attributes: { preview: token, input: { query: token } } },
		{ ...event(2), kind: "tool", title: "检索", attributes: {
			preview: "file:///demo.ts?token=hidden_uri", query: "token=hidden_query",
			input: { token: 34, draft: "hidden_draft", attachments: [{ text: "hidden_attachment" }], reasoningText: "hidden_reasoning" }
		}, evidence: [{ path: "sample.jsonl", line: 3, raw: JSON.stringify({ input: JSON.stringify({ inputState: "hidden_state" }) }) }] },
		{ ...event(3), text: "检查文件\ntoken=hidden_line\n保留文字" }
	];
	publish(path, trace);
	db = new IndexStore(path);
	const page = await db.page("", 0, 10);
	assert.equal(page.items[0]!.attributes?.preview, query.slice(0, 159) + "…");
	assert.equal(page.items[1]!.attributes?.preview, "〔内容已遮盖〕");
	assert.equal(page.items[2]!.attributes?.preview, "〔内容已遮盖〕");
	assert.equal((db.entity("id2")?.attributes?.input as Record<string, unknown>).token, 34);
	assert.equal(page.items[3]!.text, "检查文件\n〔内容已遮盖〕\n保留文字");
	assert.equal((await db.page("hidden_", 0, 10)).total, 0);
	for (const term of ["搜索内容", "Grep", "查找末尾"]) assert.equal((await db.page(term, 0, 10)).items[0]?.id, "id0");
	assert.doesNotMatch(readFileSync(path).toString("utf8"), /sk-synthe|hidden_/);
});

test("相同对象重建索引可恢复定位，投影升级或来源替换会使旧校验值失效", async t => {
	const root = directory(t);

	/**
	 * 在不同快照中使用相同 ID 和序号，模拟定位链接跨快照恢复
	 * @param name 独立的测试数据库文件名
	 * @param body 当前可见的历史内容
	 * @param explanation 可选的解析说明，旧版投影省略
	 */
	async function anchor(name: string, body: string, explanation?: string) {
		const file = join(root, name);
		const trace = emptyTrace();
		trace.entities = [{ ...event(0), text: body, attributes: { explanation } }];
		publish(file, trace);
		const db = new IndexStore(file);
		try {
			return (await db.page("", 0, 1)).items[0]!.anchor;
		} finally {
			db.close();
		}
	}

	const original = await anchor("original.sqlite", "第一条");
	assert.equal(await anchor("same.sqlite", "第一条"), original);
	assert.notEqual(await anchor("upgrade.sqlite", "第一条", "补充来源说明"), original);
	assert.notEqual(await anchor("replaced.sqlite", "替换后的消息"), original);
});
