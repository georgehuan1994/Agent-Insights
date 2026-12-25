import assert from "node:assert/strict";
import { test } from "node:test";
import { operationOutline } from "../apps/workbench/event-search.ts";
import { axisFor } from "../apps/workbench/timeline-data.ts";
import { decoder as copilot } from "../plugins/copilot/index.ts";
import { copilotFiles, copilotG08, copilotSdk, copilotTerminal, copilotV5 } from "./fixtures/m0/copilot.ts";
import { replayFixture } from "./m0-replay.ts";

/**
 * 直接从测试的第二条原始操作读取请求，避免把插件已投影的证据当作完整卡片
 * @param files 合成 VS Code 工作区文件
 * @param id 工作区内的聊天标识
 */
function originalRequest(files: Record<string, string>, id: string) {
	const source = files["workspaceStorage/demo/chatSessions/" + id + ".jsonl"]!;
	return JSON.parse(source.split("\n")[1]!).v[0];
}

test("M0 Copilot V5 · 19 条提议和 17 张卡片在现有清单中分别占行", async t => {
	const { trace, rows } = await replayFixture(t, copilot, copilotV5());
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall");
	const cards = trace.entities.filter(item => item.kind === "tool");
	const links = trace.relations.filter(item => item.kind === "observes");

	// 18 个模型结果是合成的独立分母，倒数第二条提议虽无卡片仍有结果
	assert.equal(proposals.length, 19);
	assert.equal(cards.length, 17);
	assert.equal(proposals.filter(item => item.attributes?.output !== undefined).length, 18);
	assert.deepEqual(trace.diagnostics.map(item => item.entity), proposals.slice(-2).map(item => item.id));
	assert.deepEqual(links.map(link => [link.from, link.to, link.confidence]),
		cards.map((card, index) => [card.id, proposals[index]!.id, "inferred"]));

	// V3 按提议、模型结果和观察分列，旧清单中的 36 个端点都不能单独证明执行
	const outline = operationOutline(rows, new Set(), new Set());
	const ids = new Set([...cards, ...proposals].map(item => item.id));
	const visible = outline.filter(item => ids.has(item.row.id));
	assert.equal(visible.length, 36);
	assert.deepEqual(new Set(visible.map(item => item.row.id)), ids);
	assert.equal(trace.revisions.length, 0);
});

test("M0 Copilot G08 · 完成卡片不借用模型结果，查询只命中一份真实来源", async t => {
	const files = copilotG08();
	const request = originalRequest(files, "g08");
	const { trace, page } = await replayFixture(t, copilot, files);
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	const card = trace.entities.find(item => item.kind === "tool")!;

	// 直接核对原始端点，卡片自身没有输出、路径或成功枚举
	assert.deepEqual(request.response, [{ kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read-0", isComplete: true }]);
	assert.deepEqual(request.result.metadata.toolCallResults, { "read-0__vscode-0": { content: [{ value: "example_output_0" }] } });
	assert.deepEqual(proposal.evidence.map(ref => [ref.line, ref.pointer]), [
		[2, "/v/0/result/metadata/toolCallRounds/0/toolCalls/0"],
		[2, "/v/0/result/metadata/toolCallResults/read-0__vscode-0"],
	]);
	assert.equal(card.evidence[0]?.pointer, "/v/0/response/0");
	assert.deepEqual([card.type, card.attributes?.complete, card.outcome], ["observation", true, "unknown"]);
	assert.deepEqual(trace.relations.filter(link => link.kind === "observes"), [
		{ from: card.id, to: proposal.id, kind: "observes", confidence: "inferred" },
	]);

	// V3 只索引真实持有结果的模型通道，推断关联不改变卡片的输入或输出
	assert.equal(card.attributes?.output, undefined);
	assert.equal(card.attributes?.input, undefined);
	assert.deepEqual((await page("input:demo.ts output:example_output_0")).items.map(row => row.id), [proposal.id]);
	assert.equal((await page("status:success")).total, 0);
});

test("M0 Copilot V3 · G07/G13 同文终端命令保留两次退出结果及独立计时", async t => {
	const files = copilotTerminal();
	const request = originalRequest(files, "v3");
	const { trace, rows, page } = await replayFixture(t, copilot, files);
	const cards = trace.entities.filter(item => item.kind === "command");
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.equal(cards.length, 2);

	// 终端有数值计时但卡片无起止，V3 需按来源保留这套计时，不反推卡片端点
	for (const [i, card] of cards.entries()) {
		const part = request.response[i];
		assert.deepEqual([part.startedAt, part.completedAt], [undefined, undefined]);
		assert.deepEqual(part.toolSpecificData.terminalCommandState, { exitCode: 1 - i, timestamp: 1700000000000 + i * 500, duration: 300 + i });
		assert.equal(card.evidence[0]?.pointer, "/v/0/response/" + i);
		assert.deepEqual([card.start, card.end, card.duration], [undefined, undefined, undefined]);
		assert.deepEqual([card.attributes?.terminalTimestamp, card.attributes?.terminalDuration], [1700000000000 + i * 500, 300 + i]);
	}
	assert.equal(axisFor({ rows, byId: new Map(rows.map(row => [row.id, row])) }).name, "sequence");

	// 现有摘要回退到通用命令，V3 可并列第一张卡片的提议用途，不能传给同文的后一张
	assert.deepEqual(proposal.attributes?.input, { command: "demo-check --verify", goal: "检查示例", explanation: "确认示例文件符合约定" });
	assert.deepEqual(trace.relations.filter(link => link.kind === "observes").map(link => [link.from, link.to, link.confidence]),
		[[cards[0]!.id, proposal.id, "inferred"]]);
	const commands = rows.filter(row => row.kind === "command");
	assert.deepEqual(commands.map(row => [row.activity?.command?.preview, row.activity?.command?.steps[0]?.action.kind,
		row.activity?.command?.description, row.outcome]), [
		["demo-check --verify", "run", undefined, "failed"],
		["demo-check --verify", "run", undefined, "success"],
	]);
	assert.deepEqual((await page("status:failed")).items.map(row => row.id), [cards[0]!.id]);
	assert.equal(trace.relations.some(link => link.kind === "retries"), false);
});

test("M0 Copilot V4 · G14/G15 子代理 URI 只在预览出现，文件筛选只命中基线和快照", async t => {
	const { trace, rows, page } = await replayFixture(t, copilot, copilotFiles());
	const main = rows.find(row => row.attributes?.toolCallId === "main")!;
	const child = rows.find(row => row.attributes?.toolCallId === "child")!;
	const parent = rows.find(row => row.kind === "agent")!;
	assert.deepEqual(trace.relations.filter(link => link.kind === "delegates"), [
		{ from: parent.id, to: child.id, kind: "delegates", confidence: "confirmed" },
	]);

	// 结构化路径可查，URI 只能作为提示，V3 不能将任一完成标记直接升级为确认读取
	assert.equal(main.activity?.path, "src/demo.ts");
	assert.deepEqual((await page("file:demo.ts")).items.map(row => row.id), [main.id]);
	assert.equal(child.attributes?.preview, "file:///d:/demo/src/hint.ts");
	assert.equal(child.activity?.path, undefined);
	assert.deepEqual([main.outcome, child.outcome], ["unknown", "unknown"]);
	assert.equal(trace.relations.some(link => link.kind === "reads"), false);

	// 同一文件的两个状态能被检索，不代表发生两次修改
	assert.equal(trace.artifacts.length, 1);
	assert.deepEqual(trace.revisions.map(revision => [revision.before, revision.after]), [[undefined, ""], ["", ""]]);
	assert.deepEqual((await page("file:hint.ts")).items.map(row => row.attributes?.sourceType), ["initialFileContents", "recentSnapshot"]);
});

test("M0 Copilot CLI/SDK 纯合成 G04 · 权限决定与工具结果分离，内联 grep 丢失结构化检索", async t => {
	const { trace, rows, page } = await replayFixture(t, copilot, copilotSdk());

	// V3 的工具完成时间必须独立于批准时间，明确拒绝的第二项没有运行或修改证据
	assert.deepEqual(trace.entities.filter(item => ["permission", "command"].includes(item.kind))
		.map(item => [item.attributes?.toolCallId, item.kind, item.outcome, item.evidence.map(ref => ref.line)]), [
		["first", "permission", "success", [2, 3]],
		["first", "command", "failed", [4, 5]],
		["second", "permission", "denied", [6, 7]],
	]);
	assert.equal(trace.revisions.length, 0);
	assert.deepEqual((await page("status:failed")).items.map(row => row.kind), ["command"]);

	// SDK 的参数在 arguments，结果在 text，当前列表仅保留路径，V3 需同时保留模式与 glob
	const grep = trace.entities.find(item => item.kind === "tool")!;
	assert.deepEqual(grep.attributes?.arguments, { pattern: "DemoSymbol", path: "src", glob: "*.ts" });
	assert.equal(grep.text, "example_match");
	assert.deepEqual(grep.evidence.map(ref => ref.line), [8, 9]);
	assert.deepEqual(rows.find(row => row.id === grep.id)?.activity, { path: "src" });
	assert.deepEqual((await page("DemoSymbol example_match")).items.map(row => row.id), [grep.id]);
	assert.equal((await page("input:DemoSymbol")).total, 0);
	assert.equal((await page("output:example_match")).total, 0);
});
