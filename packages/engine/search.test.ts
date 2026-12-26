import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IDecodedEntity, IRelation } from "@agent-insights/sdk";
import { emptyTrace, validateTrace } from "./contract.js";
import { IndexStore, publish } from "./index-store.js";
import { hasSearchText, searchable } from "./search.js";

/**
 * 发布一份独立快照，关闭数据库后再删除临时目录
 * @param t 当前测试
 * @param entities 合成的工具和消息活动
 * @param links 模拟插件核实后的响应，省略时根据夹具中设置的本地回连生成
 */
function snapshot(t: TestContext, entities: IDecodedEntity[], links?: IRelation[]) {
	const directory = mkdtempSync(join(tmpdir(), "insights-search-"));
	const file = join(directory, "trace.sqlite");
	const trace = { ...emptyTrace(), entities };
	trace.actors = [...new Set(entities.flatMap(row => row.actor ? [row.actor] : []))].map(id => ({ id, name: id }));
	trace.relations = links ?? entities.flatMap(item => {
		const call = item.attributes?.callEntity;
		if (typeof call !== "string" || !entities.some(row => row.id === call)) return [];
		return [{ from: item.id, to: call, kind: "respondsTo", confidence: "confirmed" as const }];
	});
	let db: IndexStore;
	t.after(() => {
		db?.close();
		rmSync(directory, { recursive: true, force: true });
	});
	validateTrace(trace);
	publish(file, trace);
	db = new IndexStore(file);
	return { db, file };
}

/**
 * 模拟插件把输出和证据回填请求、把实际文件范围写入摘要后的记录
 * @param id 合成调用标识
 * @param sequence 请求的零基序号，刻意将回执排到其他调用之后
 * @param command 请求命令
 * @param output 工具返回的可见正文
 */
function pair(id: string, sequence: number, command: string, output: string): [IDecodedEntity, IDecodedEntity] {
	const evidence = { path: "demo.jsonl", line: sequence + 11, raw: JSON.stringify({ output }) };
	return [
		{ id, kind: "tool", type: "span", title: "Bash", sequence, outcome: "success",
			attributes: { callId: id, uuid: "m", sourceType: "Bash", displayName: "执行命令", command, input: { command },
				output, stderr: "return-stream", preview: "回填范围", readPath: "receipt-path" },
			evidence: [{ path: "demo.jsonl", line: sequence + 1 }, evidence] },
		{ id: id + "-result", kind: "tool.result", type: "event", title: "工具返回", sequence: sequence + 10, outcome: "success",
			attributes: { callId: id, callEntity: id, assistant: "m", sourceType: "tool_result", output, displayName: "执行命令结果",
				receipt: { stderr: "return-stream", file: { filePath: "receipt-path" } }, preview: "回填范围" },
			evidence: [evidence] },
	];
}

test("输入和输出按归属检索，工具原名两侧可见，全文与摘要相互独立", async t => {
	const input = "echo " + "A".repeat(400) + " Mixed Case";
	const output = "B".repeat(500) + "\n尾部结果\t共享";
	const rows = pair("one", 0, input, output);
	const { db } = snapshot(t, rows);
	// 私有属性即使完全相同，也不能在插件未提交响应关系时自行配对
	const original = snapshot(t, structuredClone(rows), []).db;
	const all = (await db.page("", 0, 10)).items;
	assert.deepEqual(all.map(row => row.anchor), (await original.page("", 0, 10)).items.map(row => row.anchor));
	assert.deepEqual(all.map(row => row.toolName), [undefined, "Bash"]);
	assert.equal(all[1]?.match, undefined);
	assert.equal(db.entity("one")?.attributes?.output, output);
	assert.equal(db.entity("one-result")?.attributes?.sourceType, "tool_result");
	assert.deepEqual(db.request("one-result"), { toolName: "Bash", input: { command: input } });

	// 实际命中只来自本端，配对不会把同一份正文重复算到另一端
	for (const q of ['"mixed case"', 'input:"mixed case"', "command:mixed"]) {
		const found = await db.page(q, 0, 5);
		assert.equal(found.total, 1);
		assert.equal(found.items[0]?.id, "one");
		assert.match(found.items[0]?.match?.text ?? "", /Mixed Case/);
	}
	for (const q of ["尾部结果", "output:尾部结果", "return-stream", "stderr:return-stream", "receipt-path", "回填范围", "tool_result"]) {
		const found = await db.page(q, 0, 5);
		assert.deepEqual(found.items.map(item => item.id), ["one-result"]);
		assert.deepEqual(found.items[0]?.match?.terms, [q.split(":").at(-1)]);
		assert.doesNotMatch(found.items[0]?.match?.text ?? "", /[\t\n]/);
	}
	assert.equal((await db.page("Bash", 0, 5)).total, 2);
	assert.equal((await db.page("Bash 尾部结果", 0, 5)).total, 1);
	assert.equal((await db.page("sourcetype:tool_result", 0, 5)).items[0]?.match, undefined);
	assert.equal((await db.page("demo.jsonl:11", 0, 5)).total, 2);
	assert.equal((await original.page("尾部结果", 0, 5)).total, 2);
	assert.equal(original.request("one-result"), undefined);
});

test("互补条件分别定位已确认响应的两端，跨页保序且结构条件须各自满足", async t => {
	const [a, ar] = pair("a", 0, "alpha shared", "omega shared");
	const [b, br] = pair("b", 1, "beta", "delta");
	const { db } = snapshot(t, [a, b, ar, br]);
	for (const q of ["alpha omega", "input:alpha output:omega", "command:alpha omega status:success", "Bash alpha omega"]) {
		const first = await db.page(q, 0, 1);
		const next = await db.page(q, 1, 1);
		assert.equal(first.total, 2);
		assert.equal(first.items[0]?.id, "a");
		assert.equal(next.items[0]?.id, "a-result");
		assert.ok(first.items[0]?.match && next.items[0]?.match);
		assert.equal(first.items[0]?.match?.field, q.startsWith("input:") ? "input" : "command");
		assert.equal(next.items[0]?.match?.field, "output");
	}

	// 两侧各自命中的同文不能折成一个，另一调用、类型过滤和未知字段均不能代替缺失条件
	const shared = await db.page("shared", 0, 5);
	assert.equal(shared.total, 2);
	assert.ok(shared.items.every(row => row.match?.terms?.includes("shared")));
	for (const q of ["alpha delta", "beta omega", "type:tool alpha omega", "type:tool type:tool.result", "unknown:alpha omega"]) {
		assert.equal((await db.page(q, 0, 5)).total, 0);
	}
	assert.equal((await db.page("alpha ".repeat(31) + "omega", 0, 5)).total, 2);
});

test("跨扫描批次的配对可取消后重新查询，查询缓存不改变跨页顺序", async t => {
	const [call, result] = pair("far", 0, "echo D:\\demo\\task.ts", "完成检查");
	result.sequence = 1026;

	// 将调用和结果分置于两个批次，批次之间保留一条独立命中
	const filler: IDecodedEntity[] = Array.from({ length: 1025 }, (_, i) => ({
		id: "row" + i, kind: "message.user", type: "event", title: "用户", sequence: i + 1,
		text: i === 300 ? "echo 完成检查" : undefined, evidence: [],
	}));
	const { db } = snapshot(t, [call, ...filler, result]);
	const abort = new AbortController();
	const interrupted = db.page("echo 完成检查", 0, 1, abort.signal);
	abort.abort();
	await assert.rejects(interrupted, { name: "AbortError" });
	const first = await db.page("echo 完成检查", 0, 2);
	assert.equal(first.total, 3);
	assert.deepEqual(first.items.map(row => row.id), ["far", "row300"]);
	assert.equal((await db.page("echo 完成检查", 2, 2)).items[0]?.id, result.id);
	assert.equal((await db.page("input:D:\\demo\\task.ts output:完成检查", 0, 2)).total, 2);
});

test("缺失、冲突和重复配对保持原状，遮盖优先于索引、详情和片段截取", async t => {
	const [call, result] = pair("bad", 0, "query", "return");
	for (const entities of [[result], [call, { ...result, actor: "different" }], [call, result, { ...result, id: "copy" }]]) {
		const { db } = snapshot(t, entities);
		assert.equal(db.request(result.id), undefined);
		assert.ok((await db.page("", 0, 10)).items.every(item => !item.toolName));
	}
	// 完全相同的响应边可重复投递，出现另一个已确认请求时两者均不能借用返回
	const edge: IRelation = { kind: "respondsTo", from: result.id, to: call.id, confidence: "confirmed" };
	assert.ok(snapshot(t, [call, result], [edge, edge]).db.request(result.id));
	const conflict = snapshot(t, [call, { ...call, id: "other" }, result], [edge, { ...edge, to: "other" }]);
	assert.equal(conflict.db.request(result.id), undefined);
	const secret = "password=never_visible";
	const [query, answer] = pair("ok", 0, secret, secret);
	const { db, file } = snapshot(t, [query, answer]);
	assert.equal((await db.page("never_visible", 0, 5)).total, 0);
	assert.doesNotMatch(JSON.stringify(db.request(answer.id)), /never_visible/);
	assert.doesNotMatch(readFileSync(file).toString(), /never_visible/);
});

test("普通会话的长正文也能生成可定位片段，结构化筛选保留原有行为", async t => {
	// 证据片段必须沿用全文检索的块范围，不能混入同一行的其他活动
	const evidence = { path: "demo.jsonl", block: 0, pointer: "/a~1b/0", raw: JSON.stringify({ "a/b": ["当前块", "其他块"] }) };
	assert.equal(searchable({ ...evidence, projected: true, raw: "已投影片段" }), "已投影片段");
	assert.equal(searchable({ ...evidence, pointer: undefined }), "");
	assert.equal(searchable({ ...evidence, pointer: "/a~1b/length" }), "");
	const { db } = snapshot(t, [{ id: "message", sequence: 0, title: "用户", kind: "message.user", type: "event",
		text: "普通段落".repeat(120) + "最后一段", evidence: [evidence] }]);
	const page = await db.page("type:message.user 最后一段", 0, 5);
	assert.equal(page.items[0]?.match?.field, "text");
	assert.match(page.items[0]?.match?.text ?? "", /最后一段/);
	const proof = (await db.page("当前块", 0, 1)).items[0]?.match;
	assert.equal(proof?.field, "evidence");
	assert.doesNotMatch(proof?.text ?? "", /其他块/);
	assert.equal(hasSearchText('agent:review input:"two words"'), true);
	assert.equal(hasSearchText("type:tool status:success duration:>=1s file:demo.ts model:demo l77[2]"), false);
});
