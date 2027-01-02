import { emptyTrace, type IActivityView, type IMeasurementView } from "./view.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { TraceStage, validateSessions } from "./staging.js";
import { validatePlugin, type IEntity, type ILink, type IPlugin } from "@agent-insights/sdk";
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
function event(sequence: number): IActivityView {
	return { id: "id" + sequence, type: "event", kind: "message.user", title: "用户", sequence, evidence: [] };
}

test("目录入口摘要偶然匹配凭据格式时仍按原值定位，与普通入口使用相同编码", () => {
	// 第 357 个合成目录的 Base64URL 摘要中部恰好包含凭据前缀，核对键值不会被整体遮盖
	const special = entryKey("claude", "/workspace/fixtures/357", "demo", "primary");
	assert.match(special, /^[\w-]{43}$/);
	assert.equal(safe(special), special);

	// 用独立的合成凭据模拟确实命中的标识，同一对象作为原始属性时仍须按值遮盖
	const entry = { id: "sk-" + "a".repeat(40) };
	const row = visibleRecord({ attributes: { entry }, entries: [entry], preferred: entry.id });
	assert.equal(row.entries[0]?.id, entry.id);
	assert.equal(row.preferred, entry.id);
	assert.equal(row.attributes.entry.id, "〔内容已遮盖〕");
	assert.match(entryKey("claude", "/workspace/fixtures/1", "demo", "primary"), /^[\w-]{43}$/);
});

test("动作目标中的查询凭据按值替换，关联键的同名字段保留原值", () => {
	const value = "https://example.org/demo?access_token=private_key&page=1";
	const row = visibleRecord({
		identity: { namespace: "sample.item", scope: "request", value },
		action: { targets: [{ kind: "uri", basis: "argument", value }] },
	});
	assert.equal(row.action.targets[0]?.value, value.replace("private_key", "〔内容已遮盖〕"));
	assert.equal(row.identity.value, value);
});

test("允许跨批次前向引用，发布前拒绝重复键、断开的边以及越界证据", () => {
	const plugin: IPlugin = {
		id: "sample", name: "Sample", version: "1.0.0", apiVersion: 2,
		source: {
			/** 声明合成会话 */
			async *discover() { yield { id: "root", label: { raw: "测试" }, entries: [] }; },

			/** 批次由各个用例直接提交 */
			async *open() { yield {}; },
		},
	};
	const scope = { stream: "main", segment: "main", history: "current" as const };
	const first: IEntity = { id: "id1", sequence: 1, scope, type: "event", kind: "task", evidence: [] };
	const second: IEntity = { ...first, id: "id2", sequence: 2 };
	const edge: ILink = { from: { type: "entity", id: first.id }, to: { type: "entity", id: second.id },
		kind: "contains", confidence: "confirmed", basis: "source.record" };

	/**
	 * 分开提交关系和活动，每组无效样本使用独立入口
	 * @param entities 后一个批次提供的活动
	 * @param relations 先于端点交付的关系
	 */
	function finish(entities: IEntity[], relations = [edge]) {
		const stage = new TraceStage(plugin, new AbortController().signal);
		stage.append({ relations });
		stage.append({ entities });
		return stage.finish();
	}

	assert.throws(() => finish([]), { code: "stage.danglingRef" });
	assert.equal(finish([second, first]).entities.length, 2);
	assert.throws(() => finish([first, second], [edge, { ...edge, from: edge.to, to: edge.from }]), { code: "stage.cycle" });
	assert.throws(() => finish([first, { ...second, evidence: [
		{ root: "default", resourceVersion: "fixture", path: "../secret", line: 0 },
	] }]), { code: "stage.invalidEvidence" });
	assert.throws(() => finish([first, second, second]), { code: "stage.duplicateId" });
	assert.throws(() => validateSessions(plugin, [{ id: "root", label: { raw: "测试" }, entries: [], preferred: "missing" }]),
		{ code: "stage.invalidEntry" });

	// 运行时和 SDK 入口均拒绝旧协议，贡献项的约束由插件契约测试覆盖
	assert.throws(() => validatePlugin({ apiVersion: 1 }), { code: "plugin.apiVersion" });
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
	const m: IMeasurementView = { metric: "output", subject: "id1", value: 23, mode: "delta", unit: "token", scope: "parent", deduplicationKey: "same" };
	const values = readings([m, { ...m, scope: "child", value: 11 }, { ...m, value: 36 }, { ...m, mode: "gauge", value: 110 }]);
	assert.deepEqual(values.map(v => v.value), [11, 36, 110]);
	const key = { namespace: "demo.item", scope: "a/b", value: "c" };
	assert.doesNotMatch(identity(key), /a\/b/);
	assert.equal(identity(key), identity({ ...key, version: 1 }));
	assert.notEqual(identity(key), identity({ ...key, scope: "a", value: "b/c" }));
	assert.notEqual(identity(key), identity({ ...key, version: 2 }));
});

test("消息摘要跨页继承已确认的子代理归属，推断关系不影响主线发言", async t => {
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "trace.sqlite");
	const trace = emptyTrace();

	// 回复先于父轮次出现，查询时只取一条消息，页面中没有可供推断归属的上下文
	trace.entities = [
		{ ...event(0), kind: "message.assistant" }, event(1),
		{ ...event(2), kind: "turn" }, { ...event(3), kind: "agent" },
	];
	trace.relations = [
		{ from: "id2", to: "id0", kind: "contains", confidence: "confirmed" },
		{ from: "id3", to: "id2", kind: "contains", confidence: "confirmed" },
		{ from: "id3", to: "id1", kind: "contains", confidence: "inferred" },
	];
	publish(path, trace);
	db = new IndexStore(path);
	assert.equal((await db.page("", 0, 1)).items[0]!.delegatedMessage, true);
	assert.equal((await db.page("", 1, 1)).items[0]!.delegatedMessage, undefined);
	assert.ok(!("delegatedMessage" in db.entity("id0")!));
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
		input: { token: "secret_input", client_secret: "secret_client", env: { PATH: "bin", API_KEY: "secret_key" } },
		message: { role: "system", content: "环境说明" },
		evidence: [{ raw: '{"type":"thinking","text":"记录的说明"}' }],
	});
	assert.doesNotMatch(JSON.stringify(secrets), /secret_/);
	assert.deepEqual(secrets.input.env, { PATH: "bin", API_KEY: "〔内容已遮盖〕" });
	assert.equal(secrets.message.content, "环境说明");
	assert.equal(JSON.parse(secrets.evidence[0]!.raw).text, "记录的说明");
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
		{ ...event(1), kind: "tool", title: "exec", attributes: { input: { cmd: "pnpm test", env: { NOTE: "shown_env" } } } },
		{ ...event(2), kind: "tool.result", title: "工具返回", attributes: { output: "password=hidden_tool" } },
		{ ...event(3), text: "password=\nhidden_multiline" },
		{ ...event(4), text: "<developer_instructions>shown_instructions</developer_instructions>" },
		{ ...event(5), text: "secret: |\n  hidden_yaml" }
	];
	publish(path, trace, undefined, undefined, id => id === "id1" ? { action: { kind: "command.run", input: "pnpm test" } } : undefined);
	db = new IndexStore(path);

	// 列表不能携带整份正文或证据，仍可凭预览以外的文字找到同一项活动
	const page = await db.page("", 0, 10);
	assert.equal(page.items[0]?.text?.length, 240);
	assert.equal(page.items[0]?.attributes?.preview, undefined);
	assert.doesNotMatch(page.items[0]!.text!, /检查末尾标记/);
	assert.equal(page.items[1]?.attributes?.preview, "pnpm test");
	assert.equal(page.items[2]?.attributes?.preview, "password=〔内容已遮盖〕");
	assert.equal(page.items[4]?.text, trace.entities[4]?.text);
	assert.equal((await db.page("shown_env", 0, 10)).items[0]?.id, "id1");
	assert.equal((await db.page("检查末尾标记", 0, 10)).items[0]?.id, "id0");
	const detail = db.entity("id0")!;
	assert.equal(detail.text, text.replace("hidden_password", "〔内容已遮盖〕"));
	assert.equal(JSON.parse(detail.evidence[0]!.raw!).text, detail.text);
	assert.equal(detail.evidence[0]?.masked, true);

	// 检验列表、详情、证据、索引文件和搜索结果都不能读到测试凭据
	assert.doesNotMatch(JSON.stringify([page, detail]), /hidden_/);
	assert.doesNotMatch(readFileSync(path).toString("utf8"), /hidden_/);
	assert.equal((await db.page("hidden_", 0, 10)).total, 0);
});

test("脚本按声明生成多行预览，补读脱敏原文不影响定位锚点", async t => {
	let previous: IndexStore, current: IndexStore;
	t.after(() => { previous?.close(); current?.close(); });
	const root = directory(t);
	const trace = emptyTrace();

	// 让双码元字符恰好跨过预览边界，保留末尾标记用于验证列表和完整详情各自的数据范围
	const first = "const token=hidden_script;\n\t";
	const visible = first.replace("hidden_script", "〔内容已遮盖〕");
	const script = first + "x".repeat(238 - visible.length) + "🧭\nrun('end-marker')";
	const short = "for (const job of jobs) {\n  await run(job);\n}";
	const command = "pwsh -Command demo password=hidden_command --verbose";
	trace.entities = [script, short, short, command].map((input, index) => ({
		...event(index), kind: "tool", title: "exec", attributes: { input },
	}));

	// 同一原始记录先按通用工具发布，再补上脚本语义，旧链接仍须命中同一条活动
	const baseline = join(root, "before.sqlite");
	const path = join(root, "after.sqlite");
	publish(baseline, trace);
	publish(path, trace, undefined, undefined, id => {
		if (id === "id3") return { action: { kind: "command.run", command: { raw: command } } };
		if (id === "id2") return { action: { kind: "tool.call", input: short } };
		return { action: { kind: "tool.call", script: { raw: id === "id0" ? script : short } } };
	});
	previous = new IndexStore(baseline);
	current = new IndexStore(path);
	const { items } = await current.page("", 0, 10);
	assert.equal(items[0]?.anchor, (await previous.page("", 0, 1)).items[0]?.anchor);
	assert.deepEqual(items[0]?.activity, { script: { preview: visible.padEnd(238, "x") + "…", expandable: true } });
	assert.deepEqual(items[1]?.activity, { script: { preview: short } });
	assert.equal(items[2]?.activity?.script, undefined);
	assert.equal(items[3]?.activity?.command?.body, "demo password=〔内容已遮盖〕 --verbose");

	// 搜索仍能命中预览外的安全文字，只有完整详情携带脱敏的脚本与命令原文
	assert.doesNotMatch(JSON.stringify(items), /end-marker|scriptRaw|commandRaw/);
	assert.equal((await current.page("end-marker", 0, 10)).items[0]?.id, "id0");
	assert.equal(current.detail("id0", false, true)?.entity.scriptRaw, undefined);
	assert.equal(current.detail("id0", false)?.entity.scriptRaw, script.replace("hidden_script", "〔内容已遮盖〕"));
	assert.equal(current.detail("id2", false)?.entity.scriptRaw, undefined);
	assert.equal(current.detail("id3", false)?.entity.commandRaw, command.replace("hidden_command", "〔内容已遮盖〕"));
	assert.doesNotMatch(readFileSync(path).toString("utf8"), /hidden_/);
});

test("固定脚本与独立执行记录只共享标题用途，各自保留原文和活动身份", async t => {
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "script.sqlite");
	const trace = emptyTrace();
	const script = 'text(await tools.exec_command({cmd:"git status"}))';
	const command = "git status";
	trace.entities = [
		{ ...event(0), kind: "tool", title: "exec", attributes: { input: script } },
		{ ...event(1), kind: "tool", title: "执行命令", attributes: { command } },
	];
	publish(path, trace, undefined, undefined, id => id === "id0"
		? { action: { kind: "tool.call", nativeName: "exec", script: { raw: script, language: "javascript" } } }
		: { action: { kind: "command.run", command: { raw: command } } });
	db = new IndexStore(path);

	// 解析脚本不能派生出另一条执行活动，也不能让脚本详情指向命令正文
	const { items, total } = await db.page("", 0, 10);
	assert.equal(total, 2);
	assert.equal(items[0]?.activity?.script?.steps?.[0]?.action.kind, "gitStatus");
	assert.deepEqual(items[0]?.activity?.script?.steps, items[1]?.activity?.command?.steps);
	assert.equal(items[0]?.activity?.script?.preview, script);
	assert.equal(items[0]?.activity?.command, undefined);
	assert.equal(db.detail("id0", false)?.entity.scriptRaw, script);
	assert.equal(db.detail("id0", false)?.entity.commandRaw, undefined);
	assert.equal(db.detail("id1", false)?.entity.commandRaw, command);
	assert.equal(db.detail("id1", false)?.entity.scriptRaw, undefined);
});

test("长工具预览先遮盖再压缩，中文名称、原始类型与完整查询可独立匹配", async t => {
	let db: IndexStore;
	t.after(() => db?.close());
	const path = join(directory(t), "preview.sqlite");
	const trace = emptyTrace();

	// 在截断边界两侧放入同一合成凭据，提前截取会把部分值误当作可见内容
	const query = "可见内容".repeat(80) + "查找末尾";
	const token = "x".repeat(148) + " sk-synthetic_hidden_credential" + "z".repeat(260);
	trace.entities = [
		{ ...event(0), kind: "tool", title: "Grep", attributes: {
			displayName: "搜索内容", sourceType: "Grep", preview: query, input: { pattern: query }
		} },
		{ ...event(1), kind: "tool", title: "WebSearch", attributes: { preview: token, input: { query: token } } },
		{ ...event(2), kind: "tool", title: "检索", attributes: {
			preview: "file:///demo.ts?token=hidden_uri", query: "token=hidden_query",
			input: { token: 34, draft: "draft", attachments: [{ text: "attachment" }], reasoningText: "reasoning" }
		}, evidence: [{ path: "sample.jsonl", line: 3, raw: JSON.stringify({ input: JSON.stringify({ inputState: "state" }) }) }] },
		{ ...event(3), text: "检查文件\ntoken=hidden_line\n保留文字" }
	];
	publish(path, trace);
	db = new IndexStore(path);
	const page = await db.page("", 0, 10);
	assert.equal(page.items[0]!.attributes?.preview, query.slice(0, 159) + "…");
	assert.equal(page.items[1]!.attributes?.preview, "x".repeat(148) + " 〔内容已遮盖〕");
	assert.equal(page.items[2]!.attributes?.preview, "file:///demo.ts?token=〔内容已遮盖〕");
	assert.deepEqual(db.entity("id2")?.attributes?.input, trace.entities[2]?.attributes?.input);
	assert.equal(db.entity("id2")?.evidence[0]?.raw, trace.entities[2]?.evidence[0]?.raw);
	assert.equal(page.items[3]!.text, "检查文件\ntoken=〔内容已遮盖〕\n保留文字");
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
	 * @param explanation 可选的解析说明，没有说明时省略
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
