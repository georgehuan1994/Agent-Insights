import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readPlugin } from "@agent-insights/testing";
import { project } from "../packages/engine/projection.js";
import { statistics } from "../packages/engine/statistics.js";
import copilot from "../plugins/copilot/index.js";
import { copilotFiles, copilotReadCard, copilotSdk, copilotTerminal, copilotReads } from "./fixtures/products/copilot.js";

/**
 * 从合成数据根运行正式插件，并对宿主实际发布的角色和关系计数
 * @param files VS Code 工作区文件或 SDK 事件日志
 * @param named 是否将工作台目录作为独立授权根
 */
async function replay(files: Record<string, string>, named = false) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-copilot-"));
	const local = join(root, "local");
	try {
		for (const [path, source] of Object.entries(files)) {
			const file = join(named ? local : root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, source, { flag: "wx" });
		}
		const { trace, operations } = await readPlugin(copilot, root, named ? { roots: { vscode: local } } : {});
		assert.ok(trace && operations);
		const facts = trace.entities.flatMap(row => row.facts ?? []);
		return { trace, facts, operations, stats: statistics(project(trace)) };
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

test("Copilot 提议、宿主观察和模型终回执使用独立分母，关闭推断边不改计数", async () => {
	const { trace, stats } = await replay(copilotReads(), true);
	assert.deepEqual(stats.facts, { proposal: 19, observation: 17, receipt: 18, invocation: 0, execution: 0, effect: 0 });
	assert.deepEqual([stats.modelCoverage.numerator, stats.modelCoverage.denominator], [18, 19]);
	assert.equal(stats.channels.model, 18);
	assert.equal(stats.requestSuccess.value, null);
	assert.equal(trace.relations.filter(link => link.kind === "observes" && link.confidence === "inferred").length, 17);
	assert.equal(trace.relations.filter(link => link.kind === "respondsTo" && link.confidence === "confirmed").length, 18);
	assert.ok(trace.entities.every(row => row.evidence.every(ref => ref.root === "vscode" && ref.resourceVersion)));
	const confirmed = project({ ...trace, relations: trace.relations.filter(link => link.confidence === "confirmed") });
	assert.deepEqual(statistics(confirmed).facts, stats.facts);
});

test("Copilot 完整模型键绑定输入和回执，完成标志不提供工具执行证据", async () => {
	const { trace, facts, stats } = await replay(copilotReadCard());
	const card = facts.find(fact => fact.role === "observation")!;
	const proposal = facts.find(fact => fact.role === "proposal")!;
	const receipt = facts.find(fact => fact.role === "receipt")!;
	assert.equal(proposal.identity?.value, "read-0__vscode-0");
	assert.equal(proposal.action?.targets?.[0]?.value, "src/demo.ts");
	assert.equal(receipt.result?.output, "example_output_0");
	assert.deepEqual([proposal.evidence, receipt.evidence], [[0], [1]]);
	assert.deepEqual([card.progress, card.result?.outcome, card.result?.output, card.action?.targets], ["complete", "unknown", undefined, undefined]);
	assert.equal(stats.modelCoverage.value, 1);
	assert.deepEqual(trace.relations.filter(edge => edge.kind === "respondsTo").map(edge => [edge.from.id, edge.to.id]), [[receipt.id, proposal.id]]);
});

test("Copilot 模型提议和回执各自保留多次写入的位置，身份采用最终的子代理作用域", async () => {
	const [file, original] = Object.entries(copilotReadCard())[0]!;
	const root = ["requests", 0, "result", "metadata"];
	const call = [...root, "toolCallRounds", 0, "toolCalls", 0];
	const result = [...root, "toolCallResults", "read-0__vscode-0"];

	// 两组证据长度不同，结果内容为空也能由完整键确认回执
	const edits = [
		{ kind: 1, k: [...call, "subAgentInvocationId"], v: "agent-1" },
		{ kind: 1, k: [...result, "content"], v: [] },
		{ kind: 1, k: [...result, "isError"], v: false },
	];
	const { trace, facts } = await replay({ [file]: [original, ...edits.map(edit => JSON.stringify(edit))].join("\n") });
	const row = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	const proposal = facts.find(fact => fact.role === "proposal")!;
	const receipt = facts.find(fact => fact.role === "receipt")!;
	assert.deepEqual(row.evidence.map(ref => ref.line), [2, 3, 2, 4, 5]);
	assert.deepEqual([proposal.evidence, receipt.evidence], [[0, 1], [2, 3, 4]]);
	assert.equal(receipt.result?.outcome, "success");
	assert.equal(row.scope.stream, JSON.stringify([row.scope.turn, "agent-1"]));
	assert.equal(proposal.identity?.scope, JSON.stringify([row.scope.segment, row.scope.stream, row.scope.turn]));
	assert.deepEqual(receipt.identity, proposal.identity);
});

test("Copilot 宿主独立上报毫秒值，不填卡片起止、不借同文命令用途", async () => {
	const { trace, facts, stats } = await replay(copilotTerminal());
	const cards = facts.filter(fact => fact.role === "observation");
	assert.deepEqual(cards.map(item => [item.at?.ms, item.reported?.[0], item.result?.exitCode]), [0, 1].map(i => [
		1700000000000 + 500 * i, { source: "terminalCommandState.duration", value: 300 + i, unit: "ms", ms: 300 + i }, 1 - i,
	]));
	assert.ok(trace.entities.filter(row => row.kind === "command").every(row => !row.start && !row.end && !row.duration));
	assert.ok(cards.every(item => item.action?.command?.raw === "demo-check --verify" && !item.action.purposes));
	assert.deepEqual(facts.find(fact => fact.role === "proposal")?.action?.purposes, [
		{ source: "agent", role: "goal", text: "检查示例" }, { source: "agent", role: "justification", text: "确认示例文件符合约定" },
	]);
	assert.deepEqual(stats.durations.map(item => [item.kind, item.ms]), [["reportedDuration", 300], ["reportedDuration", 301]]);
	assert.equal(trace.relations.some(link => link.kind === "retries"), false);
});

test("Copilot 子代理按委派标识归属，文件提示、参数和版本无一能单独证实有效读取", async () => {
	const { trace, facts, stats } = await replay(copilotFiles());
	const [main, child] = facts.filter(fact => fact.action?.kind === "file.read");
	assert.deepEqual(main?.action?.targets, [{ kind: "file", basis: "argument", value: "src/demo.ts" }]);
	assert.deepEqual(child?.action?.targets, [{ kind: "uri", basis: "hint", value: "file:///d:/demo/src/hint.ts" }]);
	const cards = trace.entities.filter(item => item.kind === "tool");
	assert.notEqual(cards[0]!.scope.stream, cards[1]!.scope.stream);
	assert.equal(cards[0]!.scope.turn, cards[1]!.scope.turn);
	assert.equal(trace.relations.find(edge => edge.kind === "delegates")?.to.id, cards[1]!.id);
	assert.deepEqual(trace.revisions.map(row => row.kind), ["baseline", "snapshot"]);
	assert.equal(stats.facts.effect, 0);
	assert.equal(stats.facts.execution, 0);
	assert.ok(trace.entities.filter(row => row.kind === "file").every(row => row.auxiliary === "metadata"));
});

test("Copilot CLI/SDK 合成 授权和工具结果分别确认，明确拒绝不产生执行或修改", async () => {
	const { facts, operations, stats } = await replay(copilotSdk());
	assert.deepEqual(stats.facts, { proposal: 0, invocation: 3, execution: 2, receipt: 4, observation: 0, effect: 0 });
	assert.deepEqual(stats.channels, { control: 2, tool: 2, model: 0 });
	assert.deepEqual(operations.map(item => [item.requestOutcome, item.durationMs, item.attempts.length]), [
		["failed", 100, 1], ["denied", 100, 0], ["success", 100, 1],
	]);
	const first = facts.find(fact => fact.id === operations[0]!.terminalReceipt)!;
	assert.ok(first.role === "receipt" && first.channel === "tool" && first.result?.exitCode === 1);
	assert.equal(operations[0]!.responses[0]!.receipts.length, 2);
	const grep = facts.find(fact => fact.role === "invocation" && fact.action?.nativeName === "grep")!.action!;
	assert.deepEqual([grep.kind, grep.pattern, grep.glob, grep.targets?.[0]?.value], ["text.search", "DemoSymbol", "*.ts", "src"]);
	assert.match(grep.input!, /DemoSymbol/);
	assert.ok(facts.some(fact => fact.role === "receipt" && fact.result?.output === "example_match"));
});

test("Copilot VS Code 同键多候选与孤立模型回执保持独立，重建字段和指标按实际来源定位", async () => {
	const files = copilotReadCard();
	const file = Object.keys(files)[0]!;
	const [initial, appended] = files[file]!.split("\n");
	const op = JSON.parse(appended!);
	const request = op.v[0];
	const metadata = request.result.metadata;
	metadata.toolCallRounds[0].toolCalls.push({ ...metadata.toolCallRounds[0].toolCalls[0], name: "create_file" });
	metadata.toolCallResults.orphan = { content: [] };
	delete request.message;
	Object.assign(request, { promptTokens: 42, completionTokens: 12, cachedTokens: 8 });
	const { trace, stats } = await replay({ [file]: initial + "\n" + JSON.stringify(op) });
	assert.equal(trace.relations.some(edge => edge.kind === "respondsTo" || edge.kind === "observes"), false);
	assert.equal(stats.facts.proposal, 2);
	assert.equal(stats.facts.receipt, 2);
	assert.equal(trace.entities.find(row => row.kind === "message.user")?.evidence[0]?.logicalPointer, "/requests/0/message");
	assert.deepEqual(trace.measurements.map(reading => [reading.metric, reading.mode]), [
		["copilot.last.input", "gauge"], ["copilot.turn.output", "cumulative"], ["copilot.last.cached", "gauge"],
	]);
});

test("Copilot VS Code 两个模型轮次复用完整标识和参数时保留两条提议，单份回执不得择一归属", async () => {
	const files = copilotReadCard();
	const path = Object.keys(files)[0]!;
	const [initial, appended] = files[path]!.split("\n");
	const op = JSON.parse(appended!);
	const rounds = op.v[0].result.metadata.toolCallRounds;
	rounds.push({ ...rounds[0], id: "round-2" });

	// 两处调用只在模型轮次位置上有区别，短键卡片与完整键模型回执均有两个候选
	const { trace, facts, stats } = await replay({ [path]: initial + "\n" + JSON.stringify(op) });
	const proposals = facts.filter(fact => fact.role === "proposal");
	const orphan = trace.entities.find(row => row.kind === "copilot.modelResult")!;
	assert.deepEqual(proposals.map(fact => fact.identity?.value), ["read-0__vscode-0", "read-0__vscode-0"]);
	assert.notEqual(proposals[0]!.identity?.scope, proposals[1]!.identity?.scope);
	assert.deepEqual([stats.facts.proposal, stats.channels.model, stats.modelCoverage.numerator, stats.modelCoverage.denominator], [2, 1, 0, 2]);
	assert.equal(trace.relations.some(edge => edge.kind === "respondsTo" || edge.kind === "observes"), false);
	assert.deepEqual(trace.diagnostics.find(issue => issue.entity === orphan.id)?.candidates,
		trace.entities.filter(row => row.kind === "copilot.toolCall").map(row => row.id));
});

test("Copilot VS Code 仅折叠辅助片段，进度和思考保留原位，损坏末行提供可译诊断", async () => {
	const response = [{ value: "开始" }, { kind: "progressMessage" }, { kind: "thinking", text: "核对引用 password=hidden_password" },
		{ kind: "progressTaskSerialized", progress: [] }, { value: "见" },
		{ kind: "inlineReference", inlineReference: { name: "demo", location: { uri: "file:///d:/demo.ts" } } }, { value: "的结果" }];
	const request = { response, modelState: { value: 1 }, message: "请检查" };
	const initial = { kind: 0, v: { version: 3, requests: [request] } };
	const { trace } = await replay({ "workspaceStorage/demo/chatSessions/demo.jsonl": JSON.stringify(initial) + "\n{}" });
	assert.deepEqual(trace.entities.filter(row => row.auxiliary).map(row => row.kind), ["copilot.inlineReference", "copilot.messageFragment"]);
	assert.deepEqual(trace.entities.flatMap(row => row.message?.stage ?? []), ["input", "progress", "turnEnd"]);
	assert.deepEqual(trace.diagnostics.at(-1)?.message, { key: "invalidOperationOnThisLineOnly", args: { line: 2 } });
	assert.equal(trace.entities.find(row => row.kind === "copilot.thinking")?.text, "核对引用 password=〔内容已遮盖〕");
	assert.doesNotMatch(JSON.stringify(trace), /hidden_password/);
});

test("Copilot CLI/SDK 合成 提议、并行结果、实际文件变更与冷恢复按各自流隔离", async () => {
	const read = { name: "read_file", toolCallId: "read", arguments: { filePath: "src/demo.ts", startLine: 1, endLine: 80 } };
	const edit = { name: "edit", toolCallId: "edit", arguments: { path: "src/demo.ts" } };
	const events = [
		["session.start", { sessionId: "demo", version: 1 }],
		["user.message", { content: "检查文件" }],
		["assistant.turn_start", { turnId: "0" }],
		["assistant.message", { content: "正在处理", toolRequests: [read, edit] }],
		["tool.execution_start", { ...read, toolName: read.name }],
		["tool.execution_start", { ...edit, toolName: edit.name }],
		["user.message", { content: "补充说明", delivery: "steering" }],
		["tool.execution_complete", { toolCallId: "edit", success: false, fileEdits: [{ kind: "edit", path: "src/demo.ts" }] }],
		["tool.execution_complete", { toolCallId: "read", success: true, result: { content: "example" } }],
		["assistant.message", { content: "已处理" }],
		["assistant.turn_end", { turnId: "0" }],
		["session.resume", { continuePendingWork: false }],
		["tool.execution_start", { ...read, toolName: read.name }],
		["tool.execution_complete", { toolCallId: "read", success: false }],
	];
	const lines = events.map(([type, data], i) => JSON.stringify({ type, data, id: "ev" + i, timestamp: new Date(1700000000000 + i * 10) }));
	const { trace, facts, stats } = await replay({ "session-state/demo/events.jsonl": lines.join("\n") });
	assert.deepEqual(trace.entities.flatMap(row => row.message?.stage ?? []), ["input", "progress", "followUp", "turnEnd"]);
	assert.ok(trace.entities.some(row => row.auxiliary === "boundary"));
	assert.equal(trace.relations.filter(edge => edge.kind === "submittedAs").length, 2);
	assert.deepEqual(trace.entities.filter(row => row.kind === "tool").map(row => row.evidence.map(ref => ref.line)), [[5, 9], [6, 8], [13, 14]]);
	assert.equal(stats.facts.invocation, 3);
	assert.equal(stats.files.changes.read, 1);
	assert.equal(stats.files.changes.modify, 1);
	assert.deepEqual(trace.revisions.map(row => row.kind), ["change"]);
	assert.equal(facts.find(fact => fact.role === "effect" && fact.change === "read")?.action?.targets?.[0]?.range, undefined);
});

test("Copilot VS Code 请求前基线、改名两端和游标后修改分别归属版本与历史", async () => {
	const files = copilotFiles();
	const path = Object.keys(files).find(key => key.endsWith("/state.json"))!;
	const state = JSON.parse(files[path]!);
	const requestId = "request-1";
	const uri = state.initialFileContents[0][0];
	const newUri = "file:///d%3A/demo/src/new.ts";
	state.timeline = { currentEpoch: 3, fileBaselines: [["base", { uri, requestId, epoch: 1, content: "" }]],
		operations: [{ type: "rename", oldUri: uri, newUri, requestId, epoch: 2 }, { type: "delete", uri: newUri, requestId, epoch: 3 }] };
	const { trace, facts, stats } = await replay({ ...files, [path]: JSON.stringify(state) });
	assert.deepEqual(trace.revisions.map(row => row.kind), ["baseline", "baseline", "change", "change", "snapshot"]);
	assert.deepEqual(trace.artifacts.map(item => item.path), ["file:///d:/demo/src/hint.ts", "file:///d:/demo/src/new.ts"]);
	const effects = facts.filter(fact => fact.role === "effect");
	assert.deepEqual(effects.map(item => [item.change, item.previousArtifact, item.artifact]), [
		["move", trace.artifacts[0]!.id, trace.artifacts[1]!.id], ["delete", undefined, trace.artifacts[1]!.id],
	]);
	assert.equal(trace.relations.filter(edge => edge.kind === "materializes").length, 2);
	assert.equal(trace.relations.some(edge => edge.kind === "produces"), false);
	assert.equal(stats.facts.effect, 1);

	// 当前版本可定位到改名效果，游标后的删除和修订仅在历史范围内可见
	const history = statistics(project(trace), { history: ["superseded"] });
	assert.equal(history.files.changes.delete, 1);
	assert.deepEqual(stats.files.revisions.map(row => row.kind), ["baseline", "baseline", "change", "snapshot"]);
	assert.deepEqual(stats.files.revisions[2]!.facts, [effects[0]!.id]);
	assert.deepEqual(history.files.revisions.map(row => [row.kind, row.active, row.facts]), [["change", false, [effects[1]!.id]]]);
});

test("Copilot CLI/SDK 合成 补丁目标与真实写入分开，命令只解析原始参数", async () => {
	const patch = ["*** Begin Patch", "*** Update File: src/a.ts", "+example", "*** Delete File: src/b.ts",
		"*** Add File: src/c.ts", "+*** Delete File: src/ignored.ts", "*** End Patch"].join("\n");
	const events = [
		["session.start", { sessionId: "demo", version: 1 }],
		["tool.execution_start", { toolCallId: "patch", toolName: "apply_patch", arguments: { input: patch } }],
		["tool.execution_complete", { toolCallId: "patch", success: false,
			fileEdits: [{ kind: "edit", path: "src/a.ts" }, {}, { kind: "delete", path: "src/b.ts" }] }],
		["tool.execution_start", { toolCallId: "shell", toolName: "powershell", arguments: { command: "Get-Content -Raw src/a.ts" },
			shellToolInfo: { displayCommand: "read example" } }],
	];
	const lines = events.map(([type, data], i) => JSON.stringify({ type, data, id: "event" + i }));
	const { trace, facts, stats } = await replay({ "session-state/demo/events.jsonl": lines.join("\n") });
	const [edit, read] = facts.filter(fact => fact.role === "invocation");
	assert.deepEqual(edit!.action?.targets?.map(target => target.value), ["src/a.ts", "src/b.ts", "src/c.ts"]);
	assert.equal(read!.action?.command?.raw, "Get-Content -Raw src/a.ts");
	assert.equal(read!.action?.command?.analysis?.steps[0]?.kind, "file.read");
	assert.deepEqual(read!.action?.purposes, [{ source: "runtime", role: "display", text: "read example" }]);
	assert.equal(stats.files.changes.read, 0);
	assert.equal(stats.facts.effect, 2);
	assert.deepEqual(trace.revisions.map(row => row.evidence?.[0]?.pointer), ["/data/fileEdits/0", "/data/fileEdits/2"]);
	assert.equal(trace.relations.filter(edge => edge.kind === "produces").length, 2);
});
