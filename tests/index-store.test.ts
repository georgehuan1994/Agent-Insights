import { validateSerializable } from "@agent-insights/sdk";
import type { TBindings } from "../packages/sdk/validation/serializable.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BuildBudget } from "../packages/engine/budget.js";
import { emptyTrace } from "../packages/engine/view.js";
import { IndexStore, publish } from "../packages/engine/index-store.js";
import { publishSnapshot } from "../packages/engine/snapshot.js";
import { TraceStage } from "../packages/engine/staging.js";
import { inline } from "./fixtures/plugins.js";

/**
 * 让每个测试独占临时索引，验证发布后仅通过只读接口查询
 * @param t 当前用例的清理队列
 */
function directory(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-window-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
	return root;
}

test("暂存按码元往返，已暂存的可变字段可补写，重试时清空产物计数", t => {
	const budget = new BuildBudget(join(directory(t), "buffer"), new AbortController().signal);
	try {
		const text = "示例".repeat(1024) + "\ud800";
		const row = { id: "e0", type: "event" as const, kind: "test", label: { raw: "test" }, sequence: 0, text,
			scope: { stream: "sample", segment: "first", history: "current" as const }, evidence: [] };
		budget.stageEntity(row);
		assert.equal(row.text, text);
		row.text += "追加";
		budget.append({ entities: [row] });
		assert.equal(row.text, text + "追加");
		assert.equal(budget.metrics.spilled, (text.length + row.text.length) * 2);
		assert.equal(budget.metrics.entities, 1);
		budget.change("read");
		assert.equal(budget.metrics.entities, 0);
		assert.ok(budget.metrics.spilled > 0);
	} finally {
		budget.close();
	}
});

test("跨页组合命中按完整窗口过滤，失败调用与回执只产生一个跳转目标", async t => {
	const path = join(directory(t), "index");
	const trace = emptyTrace();
	const common = { type: "event" as const, outcome: "failed" as const, evidence: [] };
	trace.entities.push(
		{ ...common, id: "call", sequence: 0, kind: "tool", title: "Read", attributes: { input: { path: "first.txt" } } },
		{ ...common, id: "result", sequence: 1, kind: "tool.result", title: "Read", attributes: { callEntity: "call", output: "later" } },
		{ ...common, id: "second", sequence: 2, kind: "command", title: "Other" },
	);
	trace.relations.push({ kind: "respondsTo", from: "result", to: "call", confidence: "confirmed" });
	trace.artifacts.push({ id: "file", path: "first.txt" });
	trace.revisions.push({ id: "v1", entity: "call", artifact: "file", after: "body" });
	trace.measurements.push({ metric: "bytes", subject: "call", unit: "byte", mode: "delta", scope: "demo", value: 4 });
	publish(path, trace);
	const store = new IndexStore(path);
	try {
		// 摘要不带资料，按实体展开才加载文件与指标，版本正文继续按需获取
		assert.equal(store.detail("call", false, true, true)?.materials, undefined);
		const info = store.detail("call", false, false, true)!.materials!;
		assert.equal(info.measurements[0]!.value, 4);
		assert.equal(info.artifacts[0]!.path, "first.txt");
		assert.equal("after" in info.revisions[0]!, false);
		assert.equal(store.revision(info.revisions[0]!.id)?.after, "body");

		// 页脚按失败调用计数，时间轴只带本层的指标和两端均可见的关系
		assert.equal(store.summary(true).issues, 2);
		const layer = store.timeline({ clock: "sequence", start: 0, end: 1 }, 10);
		assert.equal(layer.measurements.length, 1);
		assert.equal(layer.relations.length, 1);
		const reply = store.timeline({ clock: "sequence", start: 1, end: 1 }, 10);
		assert.equal(reply.measurements.length, 0);
		assert.equal(reply.relations.length, 0);

		const q = "input:first output:later";
		const first = await store.page(q, 0, 1, undefined, {});
		const next = await store.page(q, 1, 1, undefined, {});
		assert.equal(first.total, 2);
		assert.equal(first.issues, 1);
		assert.equal(first.items[0]!.id, "call");
		assert.equal(next.items[0]!.id, "result");
		assert.deepEqual(first.issueTargets, ["call"]);
		assert.deepEqual(next.issueTargets, []);
		assert.equal(next.issueBefore, "call");

		// 两端分居不同页仍可见，范围明确排除一端才放弃联合命中
		const span = { clock: "sequence", start: 1, end: 2 };
		assert.equal((await store.page(q, 0, 1, undefined, span)).total, 0);
		const page = await store.page("", 0, 1, undefined, { ...span, issues: true });
		assert.equal(page.total, 2);
		assert.equal(page.issues, 2);
		assert.deepEqual(page.issueTargets, ["result"]);
		assert.equal(page.issueAfter, "second");
		assert.equal((await store.page("", 0, 1, undefined, { issues: true })).issues, 2);
	} finally {
		store.close();
	}
});

test("时间窗、事实检索、详情和定位不加载全图，取消的扫描不能污染下一页", async t => {
	const path = join(directory(t), "index");
	const stage = new TraceStage(inline, new AbortController().signal);
	const size = 2100;

	// 倒序提交、同一时点密集重叠，最后一条属于已替换的历史
	for (let sequence = size - 1; sequence >= 0; sequence--) {
		stage.append({ entities: [{
			id: "e" + sequence, sequence, kind: "tool", type: "event", start: Math.floor(sequence / 2), text: "long".repeat(600),
			scope: { history: sequence === size - 1 ? "superseded" : "current", stream: "main", segment: "test" },
			evidence: [{ root: "default", path: "data", resourceVersion: "v1", line: sequence + 1 }],
			facts: [{ id: "f" + sequence, role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" },
				action: { kind: "tool.call", input: "sample-" + sequence }, evidence: [0] }],
		}] });
	}
	publishSnapshot(path, "version", inline, stage.finish(), []);
	const store = new IndexStore(path);
	try {
		const guard = t.mock.method(store, "projection", () => assert.fail("热查询禁止恢复全图"));
		const controller = new AbortController();
		const pending = store.page("input:sample", 0, 200, controller.signal, {});
		controller.abort();
		await assert.rejects(pending, { name: "AbortError" });
		const last = await store.page("input:sample", 0, 200, undefined, { entity: "e2098" });
		assert.equal(last.total, size - 1);
		assert.equal(last.offset, 2000);
		assert.equal(last.items.at(-1)!.hits![0]!.fact, "f2098");
		assert.equal((await store.page("input:sample-2099", 0, 200, undefined, {})).total, 0);

		// 缩放使用同一坐标域，密集抽样后仍可揭示从全局检索跳转来的具体活动
		const far = store.timeline({ clock: "unix", entity: "e2097" }, 16);
		assert.ok(far.items.length <= 16 && far.items.some(item => item.id === "e2097"));
		const near = store.timeline({ clock: "unix", start: 3, end: 4 }, 16);
		assert.deepEqual(near.items.map(row => row.id), ["e6", "e7", "e8", "e9"]);
		const compact = store.detail("e2098", false, true)!;
		assert.equal(compact.endpoints![0]!.fact, "f2098");
		assert.equal(compact.entity.text?.length, 240);
		assert.deepEqual(compact.entity.evidence, []);
		assert.equal(store.detail("e2098", false)!.entity.text?.length, 2400);

		// 显式统计只还原计算所需的载体，带输入条件时仍可按原事实顺序定位
		guard.mock.restore();
		assert.equal(store.statistics()!.operations.total, size - 1);
		assert.equal(store.projection()?.trace.entities.at(-1)?.text, undefined);
		assert.equal(store.operations({ q: "input:sample-2098" })!.total, 1);
	} finally {
		store.close();
	}
});

test("长字段只在原读取尝试、原对象和原字段上还原，其他访问器一律不执行", t => {
	const signal = new AbortController().signal;
	const budget = new BuildBudget(join(directory(t), "bindings"), signal);
	t.after(() => budget.close());
	const bindings: TBindings = new WeakMap();
	const detail = { text: "文".repeat(2048) + "\ud800" };
	const row = { id: "e", type: "event" as const, kind: "message", sequence: 0,
		scope: { stream: "s", segment: "a", history: "current" as const },
		text: detail.text, attributes: { first: detail, second: detail }, evidence: [] };
	budget.stageEntity(row, bindings);
	budget.stageEntity(row, bindings);
	const original = Object.getOwnPropertyDescriptor(detail, "text")!;
	assert.equal(budget.metrics.spilled, 2 * detail.text.length * 2);
	assert.throws(() => validateSerializable(row), { code: "serialization.property" });

	// 交付时保留共享对象，已补写的字段采用新值，来源本身仍持有原绑定
	row.text = "已覆盖";
	const stage = new TraceStage(inline, signal);
	stage.append({ entities: [row] }, undefined, bindings);
	const [item] = stage.finish().entities;
	assert.equal(item?.text, "已覆盖");
	assert.equal(item?.attributes?.first, item?.attributes?.second);
	assert.deepEqual(item?.attributes?.first, { text: "文".repeat(2048) + "\ud800" });
	assert.equal(Object.getOwnPropertyDescriptor(detail, "text")!.get, original.get);

	/**
	 * 验证被移植或篡改的字段在复制前被拒绝
	 * @param value 待检查的对象
	 * @param current 当前批次的绑定表
	 */
	const reject = (value: object, current = bindings) => {
		const pending = new TraceStage(inline, signal);
		assert.throws(() => pending.append({ entities: [{ ...row, attributes: { value } }] }, undefined, current),
			{ code: "serialization.property" });
	};

	// 即使获取了原描述符，也不能在新任务、同名副本或另一个键上复用
	reject(detail, new WeakMap());
	reject(Object.defineProperty({}, "text", original));
	reject(Object.defineProperty(detail, "extra", original));
	Reflect.deleteProperty(detail, "extra");
	reject(Object.defineProperty(detail, "text", { ...original, set: () => assert.fail("禁止调用替换的写入器") }));
	reject(Object.defineProperty(detail, "text", { ...original, get: () => assert.fail("禁止调用替换的读取器") }));
});
