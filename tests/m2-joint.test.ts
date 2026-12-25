import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { ICorrelationKey, TFact } from "@agent-insights/sdk";
import { operationPage } from "../packages/engine/operation-query.js";
import type { IInstallation } from "../packages/engine/process.js";
import { statistics } from "../packages/engine/statistics.js";
import { Workspace } from "../packages/engine/workspace.js";

const worker = pathToFileURL(resolve("dist/worker.mjs"));

/**
 * 创建互相独立的数据根和合成 API 2 插件，刻意复用会话、实体、事实及入口的局部名称
 * @param directory 本次用例的独立临时目录
 * @param host 是否为只看见卡片、引用外部执行的观察方
 */
function source(directory: string, host: boolean) {
	const id = host ? "console" : "runner";
	const root = join(directory, id);
	const module = join(directory, id + ".mjs");
	const version = "1.0.0";
	mkdirSync(root);

	// private 只由两端提供，没有任何一端声明消费，用于分别否定目录和事实级授权
	const shared = ["fixture.session", "fixture.execution"];
	const manifest = {
		apiVersion: 2, id, name: id, version,
		provides: ["fixture.private", ...(host ? [] : shared)], consumes: host ? shared : [],
	};
	writeFileSync(module, `
		export default {
			...${JSON.stringify(manifest)},
			source: {
				/**
				 * 使用文件名提供明确会话键，为拒绝用例指定没有消费方的命名空间
				 * @param ctx 当前来源的只读服务
				 */
				async *discover(ctx) {
					for await (const file of ctx.files.glob("*.jsonl")) {
						const namespace = file.key === "blocked.jsonl" ? "fixture.private" : "fixture.session";
						yield { ...ctx.session.fromFile(file), keys: [{ namespace, scope: "sample", value: file.key }] };
					}
				},
				/**
				 * 执行侧只声明本地事实，观察侧只提交观察和需要外部范围才能解析的原生引用
				 * @param ctx 当前快照的读取服务
				 * @param entry 已发现的合成日志入口
				 */
				async *open(ctx, entry) {
					for await (const { ref, value } of ctx.jsonl(await ctx.files.resolve(entry))) {
						const { fact, target, phase } = value;
						const scope = { stream: "sample", segment: "first", history: "current" };
						const entity = { id: fact.id, type: target ? "observation" : "event", kind: "fixture",
							sequence: ref.line, scope, facts: [fact], evidence: [ref], ...(phase && { phase }) };
						const references = target ? [{
							kind: "observes", from: { type: "fact", id: fact.id }, targetRole: "execution",
							key: target, confidence: "confirmed", basis: "nativeReference", evidence: [ref],
						}] : [];
						yield { entities: [entity], references };
					}
				}
			}
		};
	`);

	/**
	 * 覆盖本次测试独占的合成日志，可在会话键不变时切换进程代际
	 * @param session 用作目录键的合成名称
	 * @param generation 原生执行键内的进程代际
	 */
	function write(session: string, generation: string) {
		const identity: ICorrelationKey = {
			namespace: session === "restricted" ? "fixture.private" : "fixture.execution", scope: generation, value: "job",
		};
		const execution: TFact = {
			id: "item-0", role: "execution", identity, evidence: [0], unit: "command", lifecycle: "ended", result: { outcome: "success" },
			start: { clock: "runtime", ms: 3 }, end: { clock: "runtime", ms: 8 },
		};
		const records = host ? ["live", "replay", "replay"].map((phase, index) => {
			const fact: TFact = {
				id: "item-" + index, role: "observation", observer: "console", progress: "complete", evidence: [0],
				at: { clock: "ui", ms: 100 + index },
			};
			return { fact, phase, target: identity };
		}) : [{ fact: execution }];
		writeFileSync(join(root, session + ".jsonl"), records.map(row => JSON.stringify(row)).join("\n") + "\n");
	}
	const config: IInstallation = { id, module, root, apiVersion: 2, packageVersion: version };
	return { id, config, write };
}

/**
 * 等待两个实际 Worker 发现目录，再通过工作区签发的入口键打开已发布版本
 * @param t 测试上下文，统一释放所有快照和日志
 * @param sessions 双端共同提供的目录项
 */
async function fixture(t: TestContext, sessions: string[]) {
	const directory = mkdtempSync(join(tmpdir(), "m2-joint-"));
	const host = source(directory, true);
	const runner = source(directory, false);
	for (const name of sessions) {
		host.write(name, "first");
		runner.write(name, "first");
	}
	const workspace = new Workspace([host.config, runner.config], worker);
	t.after(() => {
		workspace.close();
		rmSync(directory, { recursive: true, force: true, maxRetries: 4 });
	});
	const deadline = Date.now() + 15_000;
	while (workspace.busy()) {
		assert.ok(Date.now() < deadline, "等待两个来源发现目录超时");
		await wait(20);
	}
	const catalog = workspace.list();
	assert.equal(catalog.sessions.length, sessions.length * 2, JSON.stringify(catalog.plugins));

	/**
	 * 从目录定位来源及会话，不能直接把插件的局部 ID 当作工作区入口
	 * @param plugin 需要打开的插件 ID
	 * @param name 跨插件重复使用的局部会话名
	 */
	async function open(plugin: string, name: string) {
		const row = catalog.sessions.find(session => session.plugin === plugin && session.id === name + ".jsonl");
		assert.ok(row?.entries[0]);
		const snap = await workspace.open(row.entries[0].id);
		return workspace.get(snap.id)!;
	}
	return { workspace, host, runner, open };
}

test("M2 G10 · 宿主本地三次观察，显式联合只恢复一次执行，两端换版后旧联合立即失效", async t => {
	const { workspace, host, runner, open } = await fixture(t, ["shared"]);
	const local = await open(host.id, "shared");
	const before = local.store.statistics()!;
	assert.deepEqual([before.facts.execution, before.facts.observation, before.relations.unresolved], [0, 3, 3]);
	assert.deepEqual(before.phases, { live: 1, replay: 2, restore: 0, unknown: 0 });
	assert.equal(local.store.operations({ unit: "execution" })?.total, 0);
	const peer = await open(runner.id, "shared");
	assert.notEqual(local.snap.entry, peer.snap.entry);
	assert.equal(peer.store.statistics()?.facts.execution, 1);
	const joint = workspace.union(local, peer.snap.id)!;
	const combined = statistics(joint);
	assert.deepEqual([combined.facts.execution, combined.facts.observation, combined.relations.unresolved], [1, 3, 0]);
	assert.equal(combined.relations.kinds.observes?.confirmed, 3);
	assert.equal(combined.operations.total, 1);
	assert.deepEqual(combined.work, [{ clock: "runtime", workMs: 5, busyMs: 5 }]);
	assert.equal(operationPage(joint, { unit: "execution" }).total, 1);
	assert.equal(operationPage(joint, { unit: "entity" }).total, 4);
	assert.deepEqual(statistics(workspace.union(peer, local.snap.id)!).facts, combined.facts);
	assert.deepEqual(local.store.statistics(), before);

	// 即使旧联合已命中缓存，执行侧变化后也不能再借用上个进程代际
	assert.ok(workspace.union(local, peer.snap.id));
	runner.write("shared", "second-generation");
	assert.equal(workspace.union(local, peer.snap.id), undefined);
	const nextPeer = await open(runner.id, "shared");
	assert.notEqual(nextPeer.snap.id, peer.snap.id);
	assert.equal(workspace.union(peer, local.snap.id), undefined);
	const unpaired = statistics(workspace.union(local, nextPeer.snap.id)!);
	assert.equal(unpaired.relations.unresolved, 3);
	assert.equal(unpaired.relations.kinds.observes, undefined);

	// 观察侧也须按新一代执行键重新发布，两份旧快照仍可读取各自的本地材料
	host.write("shared", "second-generation");
	assert.equal(workspace.union(local, nextPeer.snap.id), undefined);
	const nextLocal = await open(host.id, "shared");
	assert.notEqual(nextLocal.snap.id, local.snap.id);
	assert.equal(workspace.union(nextPeer, local.snap.id), undefined);
	assert.equal(statistics(workspace.union(nextLocal, nextPeer.snap.id)!).relations.kinds.observes?.confirmed, 3);
	assert.deepEqual(local.store.statistics(), before);
	assert.equal(peer.store.statistics()?.facts.execution, 1);
});

test("M2 G10 · 目录键、目录授权和执行键授权分别核验，禁用来源后联合不可复用", async t => {
	const { workspace, host, runner, open } = await fixture(t, ["shared", "blocked", "restricted"]);
	const local = await open(host.id, "shared");
	const peer = await open(runner.id, "shared");
	const blocked = await open(runner.id, "blocked");
	assert.equal(workspace.union(local, local.snap.id), undefined);
	assert.equal(workspace.union(local, "missing"), undefined);
	assert.equal(workspace.union(local, blocked.snap.id), undefined);
	const unlicensed = await open(host.id, "blocked");
	assert.equal(workspace.union(unlicensed, blocked.snap.id), undefined);

	// 同一会话可以联合查看，但两端只提供而未声明消费的事实键不能构成确认关系
	const restricted = await open(host.id, "restricted");
	const runtime = await open(runner.id, "restricted");
	assert.equal(workspace.union(local, runtime.snap.id), undefined);
	const view = statistics(workspace.union(restricted, runtime.snap.id)!);
	assert.equal(view.relations.unresolved, 3);
	assert.equal(view.relations.kinds.observes, undefined);
	assert.ok(workspace.union(local, peer.snap.id));
	workspace.refresh([host.config]);
	assert.equal(workspace.union(local, peer.snap.id), undefined);
});
