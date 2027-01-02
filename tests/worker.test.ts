import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildFixture } from "./build-fixture.js";
import { run, type IInstallation } from "../packages/engine/process.js";
import { openSnapshot, publishSnapshot } from "../packages/engine/snapshot.js";
import { IndexStore } from "../packages/engine/index-store.js";
import { snapshotSchema } from "../packages/engine/protocol.js";
import { TraceStage } from "../packages/engine/staging.js";
import codex from "../plugins/codex/index.js";
import { codexRead } from "./fixtures/products/codex.js";
import { readPlugin } from "@agent-insights/testing";
import { inline, staged } from "./fixtures/plugins.js";
import { Workspace } from "../packages/engine/workspace.js";

const worker = pathToFileURL(resolve("dist/worker.mjs"));

/** 为本次测试编译独立插件入口，所有输入文件和输出快照分目录存放 */
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "worker-"));
	const root = join(dir, "input");
	const history = join(dir, "history");
	const file = join(dir, "result.sqlite");
	mkdirSync(root);
	mkdirSync(history);
	writeFileSync(join(root, "events.jsonl"), '{"text":"first","secret":"masked-value"}\n{"text":"last"}\n');
	writeFileSync(join(history, "events.jsonl"), '{"text":"progress"}\n');

	/**
	 * 将指定的合成插件单独编译为 Worker 可加载的默认导出
	 * @param id 插件导出名及安装时登记的插件 ID
	 */
	function plugin(id: keyof typeof import("./fixtures/plugins.js")): IInstallation {
		const module = join(dir, id + ".mjs");
		buildFixture(module, {
			contents: 'export { ' + id + ' as default } from "./tests/fixtures/plugins.ts"',
		});
		return { id, module, root, apiVersion: 2, packageVersion: "1.0.0" };
	}

	return { dir, file, root, history, plugin, close: () => rmSync(dir, { force: true, recursive: true, maxRetries: 5 }) };
}

/**
 * 等待独立进程报告就绪，避免把进程启动时间当成业务延迟
 * @param ready 本次等待的可观察条件
 */
async function until(ready: () => boolean) {
	const deadline = Date.now() + 15_000;
	while (!ready()) {
		assert.ok(Date.now() < deadline, "等待 Worker 就绪超时");
		await wait(20);
	}
}

for (const id of ["inline", "segmented"] as const) {
	test("独立来源经过 Worker 发布并由独立分析器分页读取 " + id, async t => {
		const sample = fixture();
		t.after(sample.close);
		const source = sample.plugin(id);
		const discovery = await run(source, undefined, worker);
		const entry = discovery.sessions[0]!.entries[0]!;
		const snapshotId = "verified-" + id;
		const { file } = sample;
		const report = await run({ ...source, entry, file, snapshotId }, undefined, worker);
		assert.equal(report.count, id === "inline" ? 1 : 2);
		const signal = new AbortController();
		assert.throws(() => openSnapshot(file, "expired", signal.signal), { code: "snapshot.version" });
		const reader = openSnapshot(file, snapshotId, signal.signal);
		try {
			const { view } = reader;
			assert.equal(view.id, snapshotId);
			const facts = await view.page("facts", 0, 10);
			assert.deepEqual(facts.map(row => row.id), id === "inline" ? ["call", "job", "done"] : ["call", "job", "part", "done"]);
			assert.equal(facts.at(-1)?.entity, id === "inline" ? "start" : "end");
			assert.equal((await view.page("relations", 0, 10)).length, id === "inline" ? 2 : 3);

			// 本地身份原样往返，原始证据中的合成凭据独立遮盖
			const [reference] = await view.page("references", 0, 1);
			assert.deepEqual(reference?.key, facts[0]?.identity);
			assert.deepEqual(reference?.key, { namespace: "fixture.call", scope: "private-scope", value: "private-native-id" });
			assert.equal(reference?.targetRole, "invocation");
			const [row] = await view.page("entities", 0, 1);
			assert.equal(row?.actor, "host");
			assert.deepEqual(await view.page("actors", 0, 1), [{ id: "host", name: "Host", role: "system" }]);
			assert.doesNotMatch(JSON.stringify(row), /masked-value/);
			assert.equal(row?.evidence[0]?.masked, true);
			await assert.rejects(view.page("facts", -1, 5), { code: "snapshot.page" });
			await assert.rejects(view.page("entities", 0, 2001), { code: "snapshot.page" });
			const [operation] = await view.page("operations", 0, 1);
			assert.equal(operation?.anchor, "call");
			assert.equal(operation?.terminalReceipt, "done");
			assert.equal(operation?.attempts[0]?.outcome, "success");
			assert.deepEqual(operation?.members.receipt, id === "inline" ? ["done"] : ["part", "done"]);

			// 错误版本、伪造证据和分析器对副本的修改均不能污染已发布数据
			const analyzer = { ...sample.plugin("analyzer"), input: file, snapshotId };
			await assert.rejects(run({ ...analyzer, snapshotId: "old" }, undefined, worker), { code: "snapshot.version" });
			await assert.rejects(run({ ...analyzer, ...sample.plugin("forged") }, undefined, worker), { code: "analysis.evidence" });
			const { analysis } = await run(analyzer, undefined, worker);
			assert.equal(analysis?.measurements?.[0]?.value, facts.length);
			assert.equal(analysis?.measurements?.[0]?.scope, snapshotId);
			assert.deepEqual(await view.page("measurements", 0, 1), []);
			assert.deepEqual((await view.page("entities", 0, 1))[0], row);
			signal.abort();
			await assert.rejects(view.page("entities", 0, 1), { name: "AbortError" });
		} finally {
			reader.close();
		}
	});
}

test("工作区在来源和分析器分别失败时仍可读取纯消息和命名根证据", async t => {
	const sample = fixture();
	const source = { ...sample.plugin("messages"), roots: { history: sample.history } };
	const workspace = new Workspace([source, sample.plugin("analyzer"), sample.plugin("forged"),
		{ ...sample.plugin("broken"), apiVersion: 1 }], worker);
	t.after(() => {
		workspace.close();
		sample.close();
	});
	await until(() => !workspace.busy());
	const { plugins, sessions } = workspace.list();
	assert.equal(plugins.find(row => row.id === "broken")?.code, "plugin.apiVersion");
	assert.deepEqual(plugins.find(row => row.id === "messages")?.unavailable, ["archive"]);
	assert.equal(sessions.length, 1);
	assert.deepEqual(Object.keys(sessions[0]!.entries[0]!), ["id"]);
	const entry = sessions[0]!.entries[0]!.id;
	const cancelled = new AbortController();
	const abandoned = workspace.open(entry, cancelled.signal);
	const active = workspace.open(entry);
	cancelled.abort();
	await assert.rejects(abandoned, { name: "AbortError" });
	const snap = await active;
	const cached = workspace.get(snap.id)!;
	const reader = openSnapshot(cached.file, snap.id, new AbortController().signal);
	try {
		const [row] = await reader.view.page("entities", 0, 1);
		assert.equal(row?.text, "progress");
		assert.equal(row?.message?.stage, "progress");
		assert.equal(row?.evidence[0]?.root, "history");
		assert.match(workspace.editor(cached, row!.id, 0)!, /\/history\/events\.jsonl:1:1$/);
		assert.equal(workspace.summary(cached).pending, true);
		await until(() => !workspace.summary(cached).pending);
		const summary = workspace.summary(cached);
		assert.equal(summary.measurements[0]?.scope, snap.id);
		assert.equal(summary.measurements[0]?.value, 0);
		const failure = summary.diagnostics.find(d => d.analysisFailure === "forged");
		assert.equal(failure?.message, "analysis.failed");
		assert.equal(failure?.code, "analysis.evidence");

		// 资源版本变化后拒绝跳到旧位置，保留原快照的可读内容
		writeFileSync(join(sample.history, "events.jsonl"), '{"text":"replacement"}\n');
		assert.equal(workspace.editor(cached, row!.id, 0), undefined);
		assert.equal((await workspace.changes(cached)).changed, true);
		const next = await workspace.open(entry);
		assert.notEqual(next.id, snap.id);
		assert.equal(cached.store.entity(row!.id)?.text, "progress");
	} finally {
		reader.close();
	}
});

test("跨批校验失败或任务取消均保留上次完整快照", async t => {
	const sample = fixture();
	t.after(sample.close);
	const { file, dir } = sample;
	const good = sample.plugin("inline");
	await run({ ...good, entry: { id: "log" }, file }, undefined, worker);
	const previous = readFileSync(file);
	const job = { ...sample.plugin("broken"), file };
	for (const [id, code] of [["duplicate", "stage.duplicateId"], ["dangling", "stage.danglingRef"], ["path", "resource.path"]] as const) {
		await assert.rejects(run({ ...job, entry: { id } }, undefined, worker), { code });
		assert.deepEqual(readFileSync(file), previous);
	}

	// 先验证协作式清理，再验证永不响应的插件也能被强制收回
	for (const id of ["cancel", "hang"]) {
		const controller = new AbortController();
		const ready = join(dir, "ready");
		const cancelled = join(dir, "cancelled");
		const pending = run({ ...job, entry: { id } }, controller.signal, worker);
		await until(() => existsSync(ready));
		controller.abort();
		await assert.rejects(pending, /已取消/);
		assert.equal(existsSync(cancelled), id === "cancel");
		rmSync(ready);
		rmSync(cancelled, { force: true });
		assert.deepEqual(readFileSync(file), previous);
	}
	assert.equal(readdirSync(dir).some(name => name.endsWith(".pending")), false);
});

test("旧版本分析完成晚于新快照发布时丢弃旧结果", async t => {
	const sample = fixture();
	const workspace = new Workspace([sample.plugin("inline"), sample.plugin("delayed")], worker);
	t.after(() => {
		workspace.close();
		sample.close();
	});
	await until(() => !workspace.busy());
	const entry = workspace.list().sessions[0]!.entries[0]!.id;
	const previous = workspace.get((await workspace.open(entry)).id)!;
	assert.equal(previous.store.summary().actors[0]?.id, "host");
	assert.equal(workspace.summary(previous).pending, true);
	const started = join(sample.dir, "started");
	await until(() => existsSync(started) && readFileSync(started, "utf8") === previous.snap.id);

	// 同一入口先完成重建，随后只释放旧进程，确认两份快照均未接收已过期的诊断
	writeFileSync(join(sample.root, "events.jsonl"), '{"text":"new"}\n');
	const latest = workspace.get((await workspace.open(entry)).id)!;
	assert.notEqual(previous.snap.id, latest.snap.id);
	writeFileSync(join(sample.dir, "release"), "");
	await until(() => !workspace.busy());
	assert.deepEqual(workspace.summary(previous).diagnostics, []);
	assert.equal(workspace.summary(latest).pending, true);
	await until(() => !workspace.busy());
	assert.equal(readFileSync(started, "utf8"), latest.snap.id);
	assert.deepEqual(workspace.summary(latest).diagnostics.map(row => row.message), ["Finished"]);
});

test("结构化身份和关系原值往返，正文中相同的敏感模式仍被遮盖", async t => {
	const sample = fixture();
	t.after(sample.close);
	const signal = new AbortController().signal;
	const plugin = { ...inline, messages: { conflict: { defaultMessage: "Conflict", context: "Identity", args: {} } } };
	const stage = new TraceStage(plugin, signal);
	const [first, second] = ["token=synthetic-one", "token=synthetic-two"] as const;
	const identity = { namespace: "fixture.call", scope: "secret=demo", value: "token=synthetic" };
	const scope = { stream: first, turn: second, segment: "first", origin: identity, history: "current" } as const;
	const ref = { root: "default", path: "demo.jsonl", resourceVersion: "first", line: 1 };
	const common = { type: "event", kind: "sample", scope, actor: first } as const;
	const relation = {
		from: { type: "fact", id: second }, to: { type: "fact", id: first },
		kind: "respondsTo", confidence: "confirmed", basis: "nativeReference",
	} as const;
	stage.append({
		actors: [{ id: first, name: "Assistant" }],
		entities: [
			{ ...common, id: first, sequence: 0, evidence: [ref], text: first, attributes: { id: first }, facts: [
				{ role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" }, id: first, identity, evidence: [0] },
			] },
			{ ...common, id: second, sequence: 1, evidence: [ref], facts: [
				{ role: "receipt", channel: "tool", stage: "completed", id: second, evidence: [0] },
			] },
		],
		relations: [relation],
		diagnostics: [{ code: "conflict", message: { key: "conflict" }, entity: first, candidates: [first, second] }],
		references: [{ kind: relation.kind, from: relation.from, targetRole: "invocation", key: identity,
			confidence: relation.confidence, basis: relation.basis }],
	});
	publishSnapshot(sample.file, "ids", plugin, stage.finish(), []);
	const reader = openSnapshot(sample.file, "ids", signal);
	const store = new IndexStore(sample.file);
	try {
		const { view } = reader;
		assert.deepEqual((await view.page("entities", 0, 2)).map(row => row.id), [first, second]);
		assert.deepEqual((await view.page("facts", 0, 2)).map(row => [row.id, row.entity]), [[first, first], [second, second]]);
		assert.deepEqual((await view.page("facts", 0, 1))[0]?.identity, identity);
		assert.deepEqual((await view.page("references", 0, 1))[0]?.key, identity);
		assert.deepEqual(await view.page("relations", 0, 1), [relation]);
		assert.deepEqual((await view.page("diagnostics", 0, 1))[0]?.candidates, [first, second]);
		assert.deepEqual((await view.page("entities", 0, 1))[0]?.scope, scope);
		assert.equal(store.entity(first)?.actor, first);
		assert.equal(store.entity(second)?.id, second);
		assert.equal(store.summary().actors[0]?.id, first);
		assert.equal(store.entity(first)?.text, "token=〔内容已遮盖〕");
		assert.equal(store.entity(first)?.attributes?.id, "token=〔内容已遮盖〕");
	} finally {
		store.close();
		reader.close();
	}
});


test("旧派生索引拒绝直接读取，重开同一入口从未修改的原始资料重建", async t => {
	const sample = fixture();
	const workspace = new Workspace([sample.plugin("inline")], worker);
	t.after(() => {
		workspace.close();
		sample.close();
	});
	await until(() => !workspace.busy());
	const entry = workspace.list().sessions[0]!.entries[0]!.id;
	const file = join(sample.root, "events.jsonl");
	const original = readFileSync(file);
	const before = await workspace.open(entry);
	const cached = workspace.get(before.id)!;
	assert.equal((await workspace.open(entry)).id, before.id);

	// 模拟旧版本遗留的索引，只有缓存文件改变，来源时间与正文完全不动
	const old = new DatabaseSync(cached.file);
	try {
		old.exec("PRAGMA user_version=" + (snapshotSchema - 1) + "; DROP TABLE snapshot");
	} finally {
		old.close();
	}
	assert.throws(() => new IndexStore(cached.file), { code: "snapshot.version" });
	assert.throws(() => openSnapshot(cached.file, before.id, t.signal), { code: "snapshot.version" });
	assert.equal(workspace.get(before.id), undefined);
	const after = await workspace.open(entry);
	assert.notEqual(after.id, before.id);
	assert.equal(after.count, before.count);
	assert.ok(workspace.get(after.id)?.store.currentSchema());
	assert.deepEqual(readFileSync(file), original);
});

test("Codex 正式插件经 Worker 暂存长回执，取消重建后仍能从已发布快照取回全文", async t => {
	const sample = fixture();
	t.after(sample.close);

	// 真实调用键连接请求和回执，让输出跨过暂存阈值并保留末尾的非 ASCII 字符
	const output = "x".repeat(64 * 1024) + "输出末尾";
	const [path, log] = Object.entries(codexRead)[0]!;
	const file = join(sample.root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, log.replace("example", output));
	const source = { id: codex.id, module: resolve("dist/plugins/codex.mjs"), root: sample.root, apiVersion: codex.apiVersion, packageVersion: codex.version };
	const { sessions } = await run(source, undefined, worker);
	const job = { ...source, file: sample.file, entry: sessions[0]!.entries[0]!, snapshotId: "codex-original" };
	const report = await run(job, undefined, worker);
	assert.ok(report.metrics && report.metrics.spilled > 0);
	const previous = readFileSync(job.file);

	// 改写同一入口，等到已暂存新内容再取消，确保旧快照仍能独立回查证据
	writeFileSync(file, log.replace("example", "y".repeat(output.length)));
	const controller = new AbortController();
	await assert.rejects(run({ ...job, snapshotId: "codex-replacement" }, controller.signal, worker, {
		progress: status => { if (status.stage === "associate") controller.abort(); },
	}), { code: "worker.cancelled" });
	assert.equal(controller.signal.aborted, true);
	assert.deepEqual(readFileSync(job.file), previous);

	const reader = openSnapshot(job.file, job.snapshotId, new AbortController().signal);
	try {
		const entities = await reader.view.page("entities", 0, 10);
		const reply = entities.find(row => row.evidence[0]?.line === 5)!;
		assert.equal(reply.attributes?.output, "Process exited with code 0\nOutput:\n" + output);
		assert.equal(JSON.parse(reply.evidence[0]!.raw!).payload.output, reply.attributes?.output);
	} finally {
		reader.close();
	}
});

test("来源暂存后原样交付，Worker 与普通读取在长字段边界得到相同正文", async t => {
	const sample = fixture();
	t.after(sample.close);
	const plugin = sample.plugin("staged");
	const entry = (await run(plugin, undefined, worker)).sessions[0]!.entries[0]!;
	const snapshotId = "direct-staging";
	const expected = [2047, 2048, 2049, 65536].map(size => "文".repeat(size));
	const plain = await readPlugin(staged, sample.root);
	assert.deepEqual(plain.trace?.entities.map(row => row.text), expected);
	const { metrics } = await run({ ...plugin, entry, file: sample.file, snapshotId }, undefined, worker);
	assert.ok(metrics && metrics.spilled > 0);

	// 真实发布后从快照核对正文和嵌套字段，防止只保留暂存位置或摘要
	const reader = openSnapshot(sample.file, snapshotId, new AbortController().signal);
	try {
		const rows = await reader.view.page("entities", 0, 10);
		assert.deepEqual(rows.map(row => row.text), expected);
		assert.deepEqual(rows.map(row => row.attributes?.detail), expected);
	} finally {
		reader.close();
	}
});

test("教学来源遇到后续坏任务时仍能读取已发布的完整快照", async t => {
	const sample = fixture();
	t.after(sample.close);
	const { file, root } = sample;
	const source: IInstallation = {
		id: "my-agent", module: resolve("dist/plugins/my-agent.mjs"), root, apiVersion: 2, packageVersion: "0.1.0",
	};
	const path = join(root, "tasks.log");
	const first = JSON.stringify({ session: "Demo", tasks: [{ id: "first", kind: "event", title: "First", time: 1 }] });
	writeFileSync(path, first + "\n");
	const [session] = (await run(source, undefined, worker)).sessions;
	const entry = session!.entries[0]!;
	const snapshotId = "valid-tasks";
	await run({ ...source, file, entry, snapshotId }, undefined, worker);

	// 即使新任务的首批已交付，第二行失败也不能发布或留下候选文件
	writeFileSync(path, first.replace("first", "next") + '\n{"tasks":[null]}\n');
	await assert.rejects(run({ ...source, file, entry, snapshotId: "bad-tasks" }, undefined, worker), { code: "source.format" });
	const reader = openSnapshot(file, snapshotId, new AbortController().signal);
	try {
		assert.deepEqual((await reader.view.page("entities", 0, 10)).map(row => row.id), ["first"]);
	} finally {
		reader.close();
	}
	assert.equal(readdirSync(sample.dir).some(name => name.endsWith(".pending")), false);
});
