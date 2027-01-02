import { localSemantics } from "./semantics.js";
import plugin from "./index.js";
import { caption, previews } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import test from "node:test";
import { conversation } from "./conversation.js";
import type { TTrace } from "./facts.js";
import { toolOutput } from "./local-result.js";
import { Replay, type TRecordData } from "./replay.js";

/**
 * 按同一请求的卡片、提议和结果构建可在内存中重放的工作台快照
 * @param response 最终工具卡片
 * @param toolCalls 模型调用提议
 * @param toolCallResults 按完整调用标识索引的模型返回内容
 */
function replay(response: TRecordData[], toolCalls: TRecordData[], toolCallResults: TRecordData = {}): TTrace {
	const metadata = { toolCallRounds: [{ id: "round", toolCalls }], toolCallResults };
	const requests = [{ requestId: "r", response, result: { metadata } }];
	const log = new Replay({ root: "default", path: "chatSessions/demo.json", resourceVersion: "fixture" }, JSON.stringify({ version: 3, requests }));
	const trace: TTrace = { actors: [], references: [], entities: [], relations: [], revisions: [], artifacts: [], measurements: [], diagnostics: [] };
	conversation(trace, log);
	localSemantics(trace, { id: "demo" });
	return trace;
}

/**
 * 生成一张可以单独核对计时的工具卡片
 * @param toolId 工作台的工具标识，如 `copilot_readFile`
 * @param toolCallId 同一请求内的调用标识，如 `read`
 */
function card(toolId: string, toolCallId: string) {
	return { kind: "toolInvocationSerialized", toolId, toolCallId, startedAt: 100, completedAt: 150 };
}

/**
 * 生成已知结构的工作台文本树，构造器名称模拟生产构建压缩后的短名
 * @param children 已序列化的文本叶子或文本容器
 */
function container(...children: TRecordData[]) {
	return { type: 1, ctor: 2, ctorName: "x", props: {}, children, references: [] };
}

test("终端只用原始命令核对提议，不按编辑后命令或展示文字配对", () => {
	const commandLine = { original: "pnpm test", toolEdited: " pnpm test ", forDisplay: " pnpm test " };
	const cards = ["same", "different"].map(id => ({
		...card("run_in_terminal", id), toolSpecificData: { kind: "terminal", commandLine, terminalCommandState: { exitCode: 1 } },
		resultDetails: { input: commandLine.toolEdited, isError: true },
	}));

	// 第二次提议甚至与展示命令完全一致，仍不能覆盖真实原始命令的冲突
	const trace = replay(cards, [
		{ id: "same", name: "run_in_terminal", arguments: { command: commandLine.original } },
		{ id: "different", name: "run_in_terminal", arguments: { command: commandLine.toolEdited } },
	]);
	const calls = trace.entities.filter(item => item.kind === "copilot.toolCall");
	assert.deepEqual(calls.map(item => item.start), [undefined, undefined]);
	assert.deepEqual(trace.relations.filter(item => item.kind === "plugin.copilot.record.observes").map(item => item.to.id), [calls[0]!.id]);
	assert.deepEqual(trace.entities.filter(item => item.kind === "command").map(item => item.status), ["failed", "failed"]);
	assert.match(caption(plugin, trace.diagnostics[0]!.message), /参数冲突/);
});

test("结构化返回只取可见叶子，布尔错误标记不会占用工具输出", () => {
	const node = container({ type: 2, text: "开始" }, container(
		{ type: 2, text: "完成", lineBreakBefore: true }, { type: 2, text: "修改" },
	));
	const trace = replay([{ ...card("copilot_applyPatch", "patch"), resultError: false, invocationMessage: "" }],
		[{ id: "patch__vscode-1", name: "apply_patch" }],
		{ "patch__vscode-1": { $mid: 20, content: [{ $mid: 23, value: { node } }] } });
	const patch = trace.entities.find(item => item.kind === "tool")!;
	assert.equal(patch.attributes?.resultError, false);
	assert.equal(patch.attributes?.error, undefined);
	assert.equal(patch.attributes?.output, undefined);
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.equal(proposal.attributes?.output, "开始\n完成修改");
	assert.equal(proposal.attributes?.outputSource, "模型工具结果");
	assert.equal(caption(plugin, patch.label), "copilot_applyPatch");
	assert.doesNotMatch(patch.evidence[0]!.raw!, /完成修改/);
});

test("普通文本不因构造器名或角色丢失，二进制与跨节点凭据不进入渲染结果", () => {
	const hidden = { type: 2, text: "private-node" };
	const node = container(
		{ ...container(hidden), ctorName: "Thinking" }, { ...container(hidden), props: { role: "developer" } },
		{ ...container(hidden), ctorName: "Env" }, { ...hidden, role: "system" }, { type: 3, children: [hidden] },
		{ ...container(hidden), isHidden: true }, { ...hidden, isPrivate: true }, { ...hidden, environment: {} },
		{ type: 2, text: "可见", references: [hidden] },
	);
	const result = { $mid: 20, content: [
		{ $mid: 23, value: { node } }, { $mid: 24, data: "private-image", mimeType: "image/png" },
		{ type: "embed", mimeType: "image/png", value: "private-image" },
		{ kind: "thinking", value: "private-thought" }, { type: "image", text: "private-text" },
		{ $mid: 23, value: { node: container(hidden), hidden: true } }, { $mid: 21, value: "private-text", isPrivate: true },
	] };
	assert.match(toolOutput(result)!, /private-node/);
	assert.match(toolOutput(result)!, /可见\nprivate-thought/);
	assert.doesNotMatch(toolOutput(result)!, /private-image/);
	assert.equal(toolOutput({ ...result, isHidden: true }), toolOutput(result));
	assert.equal(toolOutput({ content: [{ $mid: 21, value: "<environment>private-env</environment>" }] }), "<environment>private-env</environment>");
	assert.equal(toolOutput({ content: [{ value: "pass" }, { value: "word=private-split" }] }), "password=〔内容已遮盖〕");
	const split = container({ type: 2, text: "pass" }, { type: 2, text: "word=private-secret" });
	const trace = replay([card("copilot_readFile", "read")], [{ id: "read", name: "read_file" }],
		{ read: { content: [{ $mid: 23, value: { node: split } }] } });
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
	assert.equal(trace.entities.find(item => item.kind === "copilot.toolCall")?.attributes?.output, "password=〔内容已遮盖〕");
	assert.equal(trace.entities.find(item => item.kind === "tool")?.attributes?.output, undefined);
});

test("遮盖和孤立错误文本分别提示，不能生成命令执行及计时", () => {
	const trace = replay([card("copilot_findTextInFiles", "search")], [
		{ id: "search", name: "grep_search", arguments: { query: "token=private-example" } },
		{ id: "read", name: "read_file" },
	], { read: { content: [{ $mid: 21, value: "Error: file not found" }] } });
	assert.match(caption(plugin, trace.diagnostics[0]!.message), /已遮盖/);
	assert.match(caption(plugin, trace.diagnostics[1]!.message), /错误文本.*未找到/);
	assert.ok(trace.entities.filter(item => item.kind === "copilot.toolCall").every(item => item.start === undefined && !item.status));
	assert.doesNotMatch(JSON.stringify(trace), /private-example/);
});

test("任务、诊断、待办、图片和记忆保留提议对象和独立卡片提示，原名仍可查找", () => {
	const calls = [
		{ id: "task", name: "run_task", arguments: { id: "shell: build", workspaceFolder: "file:///d%3A/demo" } },
		{ id: "errors", name: "get_errors", arguments: { filePaths: ["src/a.ts", "src/b.ts", "src/c.ts"] } },
		{ id: "todo", name: "manage_todo_list", arguments: { todoList: [
			{ status: "completed", title: "详细任务" }, { status: "in-progress" }, { status: "not-started" },
		] } },
		{ id: "image", name: "view_image", arguments: { filePath: "src/demo.png" } },
		{ id: "memory", name: "memory", arguments: { command: "insert", path: "/memories/demo.md", insert_text: "记忆正文" } },
	];
	const ids = ["run_task", "copilot_getErrors", "manage_todo_list", "copilot_viewImage", "copilot_memory"];
	const trace = replay(calls.map((call, i) => ({
		...card(ids[i]!, call.id), invocationMessage: "Running \x60task\x60 [](file:///d%3A/demo)",
	})), calls);
	const tools = trace.entities.filter(item => item.kind === "tool").map(item => item.attributes!);
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall").map(item => item.attributes!);
	assert.deepEqual(tools.map(item => item.sourceType), ids);
	assert.deepEqual(tools.map(item => item.displayName), ["运行任务", "检查错误", "管理待办事项", "查看图片", "管理记忆"]);
	assert.deepEqual(proposals.map(item => item.preview), [
		"shell: build · demo", "a.ts、b.ts", undefined, "src/demo.png", "/memories/demo.md",
	]);
	assert.ok(tools.every(item => item.input === undefined && item.inputSource === undefined));
	assert.deepEqual(proposals.map(item => item.displayName), tools.map(item => item.displayName));

	// 计数只在提供输入的模型侧展示，待办明细不进入预览
	const messages = trace.entities.filter(e => e.kind === "copilot.toolCall").map(item => previews(item)?.map(ref => [ref.key, ref.args?.count]));
	assert.deepEqual(messages, [[], [["fileCount", 3]], [
		["todoCount", 3], ["todoCompleted", 1], ["todoInProgress", 1], ["todoNotStarted", 1]
	], [], [["insert", undefined]]]);
	assert.ok(proposals.every(item => item.inputSource === "模型工具提议"));
	assert.equal(trace.relations.filter(link => link.kind === "plugin.copilot.record.observes").length, 5);
});

test("补丁只摘要目标文件，已遮盖的补丁不借用模型参数或输出", () => {
	const patch = [
		"*** Begin Patch", "*** Add File: src/price.ts", "+正文", "+*** Delete File: 非文件头",
		"*** Update File: src/price.ts", "*** Delete File: src/test.ts", "*** End Patch",
	].join("\r\n");
	const trace = replay([card("copilot_applyPatch", "ok"), card("copilot_applyPatch", "masked")], [
		{ id: "ok", name: "apply_patch", arguments: { input: patch } },
		{ id: "masked", name: "apply_patch", arguments: { input: patch.replace("正文", "token=private-example") } },
	], { masked: { content: [{ value: "输出" }] } });
	const tools = trace.entities.filter(item => item.kind === "tool");
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall");
	assert.equal(tools[0]!.attributes!.preview, undefined);
	assert.equal(proposals[0]!.attributes!.preview, "price.ts、test.ts");
	assert.equal(previews(tools[1]!)?.[0]?.key, "redactedArgumentsPreventVerification");
	assert.equal(proposals[1]!.attributes!.preview, "price.ts、test.ts");
	assert.equal(tools[1]!.attributes!.input, undefined);
	assert.equal(tools[1]!.attributes!.output, undefined);
	assert.equal(proposals[1]!.start, undefined);
	assert.doesNotMatch(JSON.stringify(trace), /private-example/);
});

test("参数来源与输入独立标记，卡片提示不携带行内代码及文件链接标记", () => {
	const trace = replay([
		{ ...card("copilot_readFile", "read"), toolSpecificData: { filePath: "price.ts" } },
		{ ...card("copilot_readFile", "other"), toolSpecificData: { filePath: "other.ts" } },
		{ ...card("run_task", "task"), invocationMessage: "Running \x60build\x60 [](file:///d%3A/demo)" },
		{ ...card("copilot_getErrors", "errors"), invocationMessage: "Checking [](file:///d%3A/demo/price.ts)" },
	], [{ id: "read", name: "read_file", arguments: { filePath: "price.ts", startLine: 1, endLine: 12 } }]);
	const tools = trace.entities.filter(item => item.kind === "tool");
	assert.equal(tools[0]!.attributes!.inputSource, undefined);
	assert.equal(tools[0]!.attributes!.parameterSource, "工作台卡片");
	assert.equal(tools[0]!.attributes!.preview, "price.ts");
	assert.deepEqual(previews(trace.entities.find(e => e.kind === "copilot.toolCall"))?.[0]?.args, { start: 1, end: 12 });
	assert.equal(previews(tools[0]!)?.[0]?.args, undefined);
	assert.doesNotMatch(tools[0]!.evidence[0]!.raw!, /parameterSource|模型工具提议|startLine/);
	assert.equal(tools[1]!.attributes!.parameterSource, "工作台卡片");
	assert.equal(tools[2]!.attributes!.preview, "Running build demo");
	assert.equal(tools[3]!.attributes!.preview, "Checking price.ts");
});
