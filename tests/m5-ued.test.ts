import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IPluginV2 } from "@agent-insights/sdk";
import { readPluginV2 } from "@agent-insights/testing";
import { jointProjection } from "../packages/engine/joint.js";
import { project, type IProjection } from "../packages/engine/projection.js";
import { statistics } from "../packages/engine/statistics.js";
import claude from "../plugins/claude-code/index.js";
import codex from "../plugins/codex/index.js";
import { sampleHost } from "../plugins/ued/fixture.js";
import ued from "../plugins/ued/index.js";
import { claudeDelegationFiles } from "./fixtures/m0/claude.js";
import { codexRead } from "./fixtures/m0/codex.js";

/**
 * 向独立目录写入合成 ACP 日志及对应的原生记录
 * @param t 测试上下文
 * @param files 插件根下的合成文件
 */
function temporary(t: TestContext, files: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-ued-m5-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	for (const [name, body] of Object.entries(files)) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, body);
	}
	return root;
}

/**
 * 按两个正式插件的声明联合已独立暂存的快照，检查跨产品引用的实际归属
 * @param host 宿主观察投影
 * @param native 原生执行来源
 * @param root 包含合成原生日志的目录
 */
async function combine(host: IProjection, native: IPluginV2, root: string) {
	const { trace } = await readPluginV2(native, root);
	assert.ok(trace);
	return jointProjection(host, project(trace), ued.id, native.id,
		(id, key) => id === native.id && !!native.provides?.includes(key),
		(id, key) => id === ued.id && !!ued.consumes?.includes(key));
}

const windowLog = "logs/20260201T020304/window-1/acpProtocol.log";

test("M5 UED G10 三张卡片在联合前只有观察，联合后指向同一次 Codex 命令执行", async t => {
	const sessionId = "019b6000-2222-7000-8000-000000000001";
	const prefix = "[03:04:05] [info] [renderer:test] [codex#demo] ";
	const request = JSON.stringify({ sessionId });

	/**
	 * 生成同一 Codex 连接上的工具通知
	 * @param update ACP 工具卡片的声明或局部更新
	 */
	const notify = (update: object) => prefix + "← Notification 'session/update' params=" + JSON.stringify({ sessionId, update });

	// 在三个独立交互区间内重用同一执行标识
	const lines = ["prompt", "load", "load"].flatMap((method, i) => [
		prefix + "→ Request 'session/" + method + "' (" + (i + 1) + ") params=" + request,
		notify({ sessionUpdate: "tool_call", toolCallId: "cmd-read", kind: "execute", status: "in_progress",
			rawInput: { command: "Get-Content -Raw src/demo.ts" }, title: "检查演示代码" }),
		notify({ sessionUpdate: "tool_call_update", toolCallId: "cmd-read", locations: [{ path: "src/demo.ts", line: 3 }] }),
		notify({ sessionUpdate: "tool_call_update", toolCallId: "cmd-read", status: "completed" }),
		prefix + "← Response 'session/" + method + "' (" + (i + 1) + ") result="
			+ JSON.stringify(method === "prompt" ? { stopReason: "end_turn" } : {}),
	]);
	const root = temporary(t, { [windowLog]: lines.join("\n") });
	const { trace } = await readPluginV2(ued, root, { sessionId: "codex~" + sessionId });
	assert.ok(trace);
	const cards = trace.entities.filter(row => row.kind === "tool");
	assert.deepEqual(cards.map(row => row.phase), ["live", "replay", "replay"]);
	assert.equal(new Set(cards.map(row => row.scope.segment)).size, 3);
	assert.deepEqual(cards.map(row => row.evidence.map(item => item.line)), [[2, 3, 4], [7, 8, 9], [12, 13, 14]]);
	const first = cards[0]!.facts![0]!;
	assert.ok(first.role === "observation");
	assert.deepEqual(first.evidence, [0, 1, 2]);
	assert.equal(first.progress, "complete");
	assert.equal(first.action?.command?.raw, "Get-Content -Raw src/demo.ts");
	assert.equal(first.action?.purposes?.[0]?.source, "host");
	assert.ok(first.action?.targets?.some(target => target.basis === "hint" && target.range?.firstLine === 3));
	assert.equal(first.at?.clock, "ued:" + windowLog);

	// 命令与声明的 ID 有意不同，宿主只能引用执行项，三次更新均不得增加执行或文件效果
	const host = project(trace);
	const before = statistics(host);
	assert.deepEqual(before.facts, { proposal: 0, invocation: 0, execution: 0, receipt: 0, observation: 3, effect: 0 });
	assert.equal(before.relations.unresolved, 3);
	const joint = await combine(host, codex, temporary(t, codexRead));
	const stats = statistics(joint);
	assert.deepEqual([stats.facts.execution, stats.facts.observation, stats.relations.unresolved], [1, 3, 0]);
	assert.equal(stats.relations.kinds.observes?.confirmed, 3);
	const links = joint.graph.relations.filter(edge => edge.kind === "observes");
	assert.equal(new Set(links.map(edge => edge.to.id)).size, 1);
	assert.equal(joint.graph.facts.get(links[0]!.to.id)?.[0]?.identity?.value, "cmd-read");
	assert.deepEqual(statistics(host), before);
});

test("M5 UED 通过父派发键区分 Claude 主流和子流复用的工具 ID", async t => {
	const sessionId = "demo";
	const inner = "123e4567-e89b-42d3-a456-426614174002";
	const prefix = "[03:04:05] [info] [renderer:test] [claude-code#demo] ";

	/**
	 * 复用工具 ID，仅用父派发与原生工具名区分两条通知
	 * @param meta Claude Code 适配器提供的工具元数据
	 */
	const update = (meta: object) => prefix + "← Notification 'session/update' params=" + JSON.stringify({
		sessionId, update: { sessionUpdate: "tool_call", toolCallId: "shared", _meta: { claudeCode: meta } },
	});

	// 本次初始化给出的内层身份同时限定主、子流
	const root = temporary(t, { [windowLog]: [
		prefix + "→ Request 'session/prompt' (1) params=" + JSON.stringify({ sessionId }),
		prefix + "← Notification '_claude/sdkMessage' params=" + JSON.stringify({
			sessionId, message: { type: "system", subtype: "init", session_id: inner },
		}),
		update({ toolName: "Agent" }), update({ toolName: "Bash", parentToolUseId: "shared" }),
		prefix + "← Response 'session/prompt' (1) result={}",
	].join("\n") });
	const { trace } = await readPluginV2(ued, root, { sessionId: "claude~demo" });
	assert.ok(trace);
	const joint = await combine(project(trace), claude, temporary(t, claudeDelegationFiles()));
	const links = joint.graph.relations.filter(edge => edge.kind === "observes");
	assert.deepEqual(links.map(edge => [joint.graph.facts.get(edge.from.id)?.[0]?.action?.nativeName,
		joint.graph.facts.get(edge.to.id)?.[0]?.action?.nativeName]), [["Agent", "Agent"], ["Bash", "Bash"]]);
	assert.equal(statistics(joint).facts.invocation, 2);
	assert.equal(statistics(joint).facts.execution, 0);
});

test("M5 UED 权限回执和空变更批次不构成新工具调用或写入", async t => {
	const root = temporary(t);
	sampleHost(root, "demo", "native");
	const { trace, operations } = await readPluginV2(ued, root, { sessionId: "claude~demo" });
	assert.ok(trace);
	const cards = trace.entities.filter(item => item.facts);
	assert.deepEqual(cards.map(item => item.phase), ["live", "replay"]);
	assert.equal(operations?.length, 2);
	assert.equal(trace.entities.find(row => row.kind === "permission")?.status, "cancelled");
	assert.deepEqual(trace.revisions.map(revision => revision.kind), ["snapshot"]);
	assert.equal(statistics(project(trace)).facts.effect, 0);
	assert.doesNotMatch(JSON.stringify(trace), /HIDDEN/);
});
