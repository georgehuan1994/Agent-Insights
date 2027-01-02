import { caption, previews, readSource, sourceContext } from "../../tests/fixtures/source.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import plugin from "./index.js";
import { applyText } from "./edits.js";
import { Replay } from "./replay.js";

/**
 * 生成当前用例的独立 Code/User 目录
 * @param t 测试结束后清理合成资料
 */
function workspace(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "agent-insights-vscode-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scope = join(root, "workspaceStorage", "bookshop");
	const chat = join(scope, "chatSessions");
	const edit = join(scope, "chatEditingSessions", "demo");
	mkdirSync(chat, { recursive: true });
	mkdirSync(join(edit, "contents"), { recursive: true });
	return { root, scope, chat, edit };
}

/**
 * 生成不带末尾换行的完整操作日志
 * @param rows 按提交顺序排列的操作
 */
function lines(rows: unknown[]): string {
	return rows.map(row => JSON.stringify(row)).join("\n");
}

const entry = "workspaceStorage/bookshop/demo";
const initial = { kind: 0, v: { version: 3, sessionId: "demo", requests: [] } };
const response = ["requests", 0, "response"];

test("工作台图片跟随最后一次字段写入，卡片与模型回执只去除配对副本", async t => {
	const { root, chat } = workspace(t);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
	const call = { id: "t__vscode-0", name: "screenshot" };
	const result = { $mid: 20, content: [{ $mid: 24, mimeType: "image/png", data: png }] };
	const request = {
		message: { text: "" },
		variableData: { variables: [
			{ kind: "image", value: { $base64: "stale" } }, { kind: "image", uri: "file:///private.png" },
			{ kind: "image", value: { $base64: png }, isHidden: true },
		] },
		response: [
			{ kind: "toolInvocationSerialized", toolId: "screenshot", toolCallId: "t",
				resultDetails: { output: [{ type: "embed", mimeType: "image/png", value: png }] } },
			{ kind: "image", data: png }, { kind: "image", data: png, isAttachedToThinking: true },
		],
		result: { metadata: { toolCallRounds: [{ toolCalls: [call] }], toolCallResults: { [call.id]: result, orphan: result } } },
	};
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial, { kind: 2, k: ["requests"], v: [request] },
		{ kind: 1, k: ["requests", 0, "variableData", "variables", 0, "value", "$base64"], v: png },
	]));

	// 图片标记仍有入口，工作台 URI 不用于读取本地文件，孤立回执独立保留
	const { sessions } = await readSource(plugin, root, entry);
	const ctx = sourceContext(t, plugin, root);
	const seen: [string, number | undefined, string | undefined][] = [];
	ctx.image = (id, ref, value) => seen.push([id, ref.line, value]);
	const kinds = new Map<string, string>();
	for await (const batch of plugin.source!.open(ctx, sessions[0]!.entries[0]!)) {
		for (const item of batch.entities ?? []) kinds.set(item.id, item.kind);
		assert.doesNotMatch(JSON.stringify(batch), /iVBORw0K|private\.png|stale/);
	}
	assert.deepEqual(seen.map(([id, line, value]) => [kinds.get(id), line, value]), [
		["message.user", 3, png], ["message.user", 2, undefined],
		["tool", 2, png], ["message.assistant", 2, png], ["copilot.modelResult", 2, png],
	]);
});

test("单文件工作台快照只登记本机附件的原始路径，排除远程、隐藏和普通文件", async t => {
	const { root, chat } = workspace(t);
	const path = "/D:/demo/first.png";
	const uri = "file:///D:/demo/second.png";
	const variables = [
		{ kind: "image", value: { scheme: "file", path } }, { kind: "file", value: uri },
		{ kind: "image", value: { scheme: "file", authority: "server", path: "/share/private.png" } },
		{ kind: "image", value: { scheme: "vscode-remote", path: "/data/remote.png" } },
		{ kind: "image", value: "file://server/share/remote.png" },
		{ kind: "file", value: "file:///D:/demo/readme.txt" },
	];
	const output = { type: "data", mimeType: "image/png", base64Data: "iVBORw0K" };
	const card = { kind: "toolInvocationSerialized", toolSpecificData: { kind: "generatedImage" }, resultDetails: { output } };
	const request = { variableData: { variables }, response: [card, { ...card, presentation: "hidden" }] };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }, null, 2));

	// 旧格式按整个文件定位，不能把 JSON Pointer 当作物理行
	const { sessions } = await readSource(plugin, root, entry);
	const ctx = sourceContext(t, plugin, root);
	const seen: unknown[] = [];
	ctx.image = (_, ref, value, source) => seen.push([ref.line, value, source]);
	for await (const batch of plugin.source!.open(ctx, sessions[0]!.entries[0]!)) {
		assert.doesNotMatch(JSON.stringify(batch), /first\.png|second\.png|private\.png|remote\.png|iVBORw0K/);
	}
	assert.deepEqual(seen, [
		[undefined, path, "file"], [undefined, uri, "file"],
		[undefined, undefined, undefined], [undefined, undefined, undefined], [undefined, undefined, undefined],
		[undefined, output.base64Data, undefined],
	]);
});

test("工作台按窗口匹配会话索引，忽略空白聊天、外部来源和缺少正文的索引项", async t => {
	const { root, scope, chat } = workspace(t);
	const global = join(root, "globalStorage", "emptyWindowChatSessions");
	mkdirSync(global, { recursive: true });
	writeFileSync(join(scope, "workspace.json"), JSON.stringify({ folder: pathToFileURL(scope).href }));

	// 同名快照不应覆盖操作日志，空窗口与项目窗口可以复用同一会话 ID
	const request = { agent: { id: "github.copilot.editsAgent" }, message: { text: "核对运费" }, response: [{ value: "已核对" }] };
	writeFileSync(join(global, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	writeFileSync(join(chat, "demo.json"), "{invalid snapshot");
	writeFileSync(join(chat, "demo.jsonl"), lines([initial, { kind: 2, k: ["requests"], v: [request] }]));
	writeFileSync(join(chat, "sent.json"), JSON.stringify({ sessionId: "sent", requests: [request], customTitle: "已发送" }));
	writeFileSync(join(chat, "draft.jsonl"), lines([{ kind: 0, v: { requests: [], inputState: { text: "未提交" } } }]));
	writeFileSync(join(chat, "external.json"), JSON.stringify({ sessionId: "external", requests: [request] }));
	writeFileSync(join(chat, "other.json"), JSON.stringify({ requests: [{ agent: { id: "example.other" } }] }));

	// 索引以字节保存，sent 刚发送首条请求，空白标记还未更新
	const entries = { demo: { sessionId: "demo", title: "书店结算", lastMessageDate: 30, timing: { lastRequestEnded: 90 },
		lastResponseState: 1, hasPendingEdits: false },
		draft: { isEmpty: true }, sent: { isEmpty: true }, external: { isExternal: true }, lost: { title: "无正文" }, "copilotcli:/sdk": { isExternal: true } };
	const db = new DatabaseSync(join(scope, "state.vscdb"));
	try {
		db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
		db.prepare("INSERT INTO ItemTable VALUES (?,?)").run("chat.ChatSessionStore.index", Buffer.from(JSON.stringify({ version: 1, entries })));
	} finally {
		db.close();
	}
	const { sessions, trace } = await readSource(plugin, root, entry);
	assert.deepEqual(sessions.map(s => [s.id, s.workspace, caption(plugin, s.label), s.client]), [
		[entry, scope, "书店结算", "VS Code"], ["workspaceStorage/bookshop/sent", scope, "已发送", "VS Code"],
		["globalStorage/demo", "空窗口", "核对运费", "VS Code"],
	]);
	assert.equal(sessions[0]?.updatedAt, 30);
	const index = trace.entities.find(item => item.kind === "copilot.index")!;
	assert.equal(index.attributes?.preview, "索引记录的响应状态为完成 · 无待处理编辑");
	assert.equal(index.start, undefined);
	assert.doesNotMatch(index.evidence[0]!.raw!, /preview|explanation/);
	assert.equal(trace.entities.find(e => e.kind === "message.assistant")?.text, "已核对");
	assert.deepEqual(trace.diagnostics, []);
});

test("索引损坏时从操作日志补标题，截断预览不能当成空对话，打开前复核正文身份", async t => {
	const { root, scope, chat, edit } = workspace(t);
	writeFileSync(join(scope, "state.vscdb"), "损坏");
	const path = join(chat, "demo.jsonl");

	// 第一条请求跨过目录前缀，预览中只有初始对象和后写入的标题
	const request = { message: { text: "检查书店" }, response: [{ value: "a".repeat(140 * 1024) }] };
	writeFileSync(path, lines([initial, { kind: 1, k: ["customTitle"], v: "书店\n 项目" }, { kind: 2, k: ["requests"], v: [request] }]));
	const { sessions, trace } = await readSource(plugin, root, entry);
	assert.equal(caption(plugin, sessions[0]?.label), "书店 项目");
	assert.equal(trace.entities.find(e => e.kind === "message.user")?.text, "检查书店");

	// 用户选择后文件被替换时，不得把原编辑记录接到新会话上
	writeFileSync(path, lines([{ kind: 0, v: { ...initial.v, sessionId: "other", requests: [request] } }]));
	writeFileSync(join(edit, "state.json"), JSON.stringify({ version: 2, recentSnapshot: { entries: [{ resource: "demo.txt" }] } }));
	for await (const batch of plugin.source!.open(sourceContext(t, plugin, root), sessions[0]!.entries[0]!)) {
		assert.equal(batch.entities?.length, 0);
		assert.equal(batch.artifacts?.length, 0);
		assert.equal(batch.diagnostics?.[0]?.severity, "error");
	}
});

test("模型工具别名与工作台卡片按名称和调用标识匹配，内部抓取卡片独立保留", async t => {
	const { root, chat } = workspace(t);
	const toolCalls = ["grep_search", "file_search", "list_dir", "fetch_webpage"].map((name, i) => ({ id: "c" + i + "__vscode-0", name }));
	const cards = ["copilot_findTextInFiles", "copilot_findFiles", "copilot_listDirectory", "copilot_fetchWebPage", "vscode_fetchWebPage_internal"]
		.map((toolId, i) => ({ kind: "toolInvocationSerialized", toolId, toolCallId: "c" + Math.min(i, 3) }));
	const request = { response: cards, result: { metadata: { toolCallRounds: [{ toolCalls }] } } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const cardsInTrace = trace.entities.filter(e => e.kind === "tool");
	assert.equal(cardsInTrace.length, 5);
	assert.deepEqual(trace.relations.filter(r => r.kind === "plugin.copilot.record.observes").map(r => r.from.id), cardsInTrace.slice(0, 4).map(e => e.id));
	assert.deepEqual(trace.diagnostics, []);
});

test("模型轮次只定位记录时点，读取提议与唯一卡片分别保留回执和计时证据", async t => {
	const { root, chat } = workspace(t);

	// 整轮请求的起止和耗时都与工具不同，响应卡片的完成时间由后续操作单独写入
	const call = { id: "read__vscode-7", name: "read_file", arguments: '{"filePath":"price.ts"}' };
	const metadata = {
		toolCallRounds: [{ id: "round-1", timestamp: 11000, toolCalls: [call] }, { id: "round-2", timestamp: 17000 }],
		toolCallResults: { [call.id]: { content: [{ value: "return price;" }] } },
	};
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", startedAt: 12000 };
	const request = { timestamp: 10000, elapsedMs: 8500, modelState: { completedAt: 19000 }, response: [card], result: { metadata } };
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial, { kind: 2, k: ["requests"], v: [request] },
		{ kind: 1, k: [...response, 0, "completedAt"], v: 12345 },
	]));
	const { trace } = await readSource(plugin, root, entry);
	const rounds = trace.entities.filter(item => item.kind === "model");
	assert.deepEqual(rounds.map(item => [item.attributes?.roundTimestamp, item.start, item.end, item.duration]), [
		[11000, 11000, undefined, undefined], [17000, 17000, undefined, undefined],
	]);

	// 模型输入和返回不能附加卡片的计时证据，卡片则保留分次写入的物理位置
	const tool = trace.entities.find(item => item.kind === "tool")!;
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.deepEqual([tool.start, tool.end, tool.duration], [12000, 12345, undefined]);
	assert.deepEqual([proposal.start, proposal.end, proposal.duration], [undefined, undefined, undefined]);
	assert.equal(proposal.attributes?.timingSource, undefined);
	assert.equal(proposal.attributes?.timingEntity, undefined);
	assert.equal(proposal.attributes?.output, "return price;");
	assert.deepEqual(proposal.evidence.map(ref => [ref.line, ref.pointer]), [
		[2, "/v/0/result/metadata/toolCallRounds/0/toolCalls/0"],
		[2, "/v/0/result/metadata/toolCallResults/read__vscode-7"],
	]);
	assert.deepEqual(tool.evidence.map(ref => [ref.line, ref.pointer]), [[2, "/v/0/response/0"], [3, "/v"]]);
	assert.deepEqual(trace.measurements, []);
	assert.deepEqual(trace.diagnostics, []);
});

test("卡片缺失或时间无效时不借用请求时长，开始和完成同一毫秒仍有效", async t => {
	const { root, chat } = workspace(t);

	// 保留可信的单侧时点，倒序的完成时间和超过日期范围的数值不能进入时间轴
	const times = [{}, { startedAt: 15 }, { completedAt: 25 }, { startedAt: 40, completedAt: 30 },
		{ startedAt: "50", completedAt: -1 }, { startedAt: 1e99, completedAt: null }, { startedAt: 60, completedAt: 60 }];
	const cards = times.map((time, i) => ({ kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "r" + i, ...time }));
	const toolCalls = cards.map(item => ({ id: item.toolCallId, name: "read_file" }));
	const metadata = { toolCallRounds: [{ id: "round-1", timestamp: -1, toolCalls }, { id: "round-2", timestamp: "70" }] };
	const request = { timestamp: 10, elapsedMs: 120, response: cards, result: { metadata, timings: { totalElapsed: 110 } } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const expected = [[undefined, undefined], [15, undefined], [undefined, 25], [40, undefined],
		[undefined, undefined], [undefined, undefined], [60, 60]];
	assert.deepEqual(trace.entities.filter(item => item.kind === "tool").map(item => [item.start, item.end]), expected);
	assert.deepEqual(trace.entities.filter(item => item.kind === "copilot.toolCall").map(item => [item.start, item.end]),
		expected.map(() => [undefined, undefined]));
	assert.ok(trace.entities.filter(item => item.kind === "model").every(item => item.start === undefined && item.attributes?.roundTimestamp === undefined));
	assert.ok(trace.entities.filter(item => item.kind === "copilot.toolCall" && item.start === undefined && item.end === undefined)
		.every(item => !item.attributes?.timingSource && !item.attributes?.timingEntity && item.evidence.length === 1));
});

test("卡片和提议有歧义、命令冲突或跨请求复用标识时不共享计时", async t => {
	const { root, chat } = workspace(t);

	// 分别模拟多卡片、多提议、工具名不同、终端命令不同和另一请求缺少卡片
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "a", startedAt: 100, completedAt: 200 };
	const cards = [card, card, { ...card, toolCallId: "b" }, { ...card, toolCallId: "c" },
		{ ...card, toolCallId: "d", toolId: "run_in_terminal", toolSpecificData: { commandLine: { original: "npm test" } } },
		{ ...card, toolCallId: "e" }];
	const toolCalls = [
		{ id: "a", name: "read_file" }, { id: "b__vscode-1", name: "read_file" }, { id: "b__vscode-2", name: "read_file" },
		{ id: "c", name: "list_dir" }, { id: "d", name: "run_in_terminal", arguments: { command: "npm run lint" } },
	];
	const requests = [
		{ response: cards, result: { metadata: { toolCallRounds: [{ toolCalls }] } } },
		{ result: { metadata: { toolCallRounds: [{ toolCalls: [{ id: "e", name: "read_file" }] }] } } },
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readSource(plugin, root, entry);
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall");
	assert.equal(proposals.length, 6);
	assert.ok(proposals.every(item => item.start === undefined && item.end === undefined && item.evidence.length === 1
		&& !item.attributes?.timingSource && !item.attributes?.timingEntity));
	assert.ok(!trace.relations.some(item => item.kind === "plugin.copilot.record.observes"));
});

test("同号委派任务不一致或搜索参数已遮盖时，卡片不能借用提议结果和计时", async t => {
	const { root, chat } = workspace(t);
	const card = { kind: "toolInvocationSerialized", startedAt: 100, completedAt: 150 };
	const delegate = { ...card, toolId: "runSubagent", toolSpecificData: { kind: "subagent", prompt: "任务 A" } };

	// 两项委派只有一项与提议中的任务完全一致，搜索词和自定义工具的参数则在两侧都被遮盖
	const cards = [
		{ ...delegate, toolCallId: "different" }, { ...delegate, toolCallId: "same" },
		{ ...card, toolId: "copilot_findTextInFiles", toolCallId: "search", toolSpecificData: { query: "token=private-first" } },
		{ ...card, toolId: "custom", toolCallId: "custom", resultDetails: { input: { options: ["token=private-first"] } } },
	];
	const toolCalls = [
		{ id: "different", name: "run_subagent", arguments: { prompt: "任务 B" } },
		{ id: "same", name: "run_subagent", arguments: JSON.stringify({ prompt: "任务 A" }) },
		{ id: "search", name: "grep_search", arguments: { query: "token=private-second" } },
		{ id: "custom", name: "custom", arguments: { options: ["token=private-second"] } },
	];
	const toolCallResults = Object.fromEntries(toolCalls.map(call => [call.id, { content: [{ value: "结果 " + call.id }] }]));
	const request = { response: cards, result: { metadata: { toolCallRounds: [{ toolCalls }], toolCallResults } } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const actual = trace.entities.filter(item => item.kind === "agent" || item.kind === "tool");
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall");
	assert.ok(actual.every(item => item.attributes?.output === undefined));
	assert.equal(proposals[1]!.attributes?.output, "结果 same");
	assert.ok(proposals.every(item => item.start === undefined && item.attributes?.timingEntity === undefined));
	assert.equal(trace.relations.find(item => item.kind === "plugin.copilot.record.observes")?.from.id, actual[1]!.id);
	assert.equal(trace.relations.filter(item => item.kind === "plugin.copilot.record.observes").length, 1);
	assert.equal(trace.diagnostics.length, 3);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
});

test("操作重放按最终数组计数，910 个响应片段、463 张卡片和 169 项模型提议独立保留", async t => {
	const { root, chat } = workspace(t);

	// 构造模型提议少于工具卡片的长响应，第二次写入保留原卡片标识并覆盖整段响应
	const cards = Array.from({ length: 463 }, (_, i) => ({ kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read_" + i }));
	const prose = Array.from({ length: 447 }, (_, i) => ({ value: "响应 " + i }));
	const toolCalls = cards.slice(0, 169).map((item, i) => ({
		id: item.toolCallId + "__vscode-" + i, name: "read_file", arguments: JSON.stringify({ filePath: "file-" + i }),
	}));
	const metadata = { toolCallRounds: [{ id: "round", toolCalls }],
		toolCallResults: { "read_0__vscode-0": { content: [{ value: "first result" }] } } };
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial,
		{ kind: 2, k: ["requests"], v: [{ requestId: "r", response: [], result: { metadata } }] },
		{ kind: 2, k: response, v: cards },
		{ kind: 2, k: response, i: 0, v: [...cards, ...prose] },
	]));
	const { trace } = await readSource(plugin, root, entry);
	assert.equal(trace.entities.filter(item => item.attributes?.responseIndex !== undefined).length, 910);
	assert.equal(trace.entities.filter(item => item.kind === "tool").length, 463);
	assert.equal(trace.entities.filter(item => item.kind === "copilot.toolCall").length, 169);
	assert.equal(trace.relations.filter(item => item.kind === "plugin.copilot.record.observes").length, 169);

	// 同一张卡片保留新旧两行证据，参数与结果仅存在于唯一匹配的模型调用
	const first = trace.entities.find(item => item.kind === "tool")!;
	assert.equal(first.type, "observation");
	assert.equal(first.attributes?.toolName, "copilot_readFile");
	assert.deepEqual(first.evidence.map(item => item.line), [4, 3]);
	assert.equal(first.attributes?.output, undefined);
	assert.equal(first.attributes?.path, undefined);
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.equal(proposal.attributes?.output, "first result");
	assert.equal(proposal.attributes?.path, "file-0");
});

test("同一命令两次运行，按重写后卡片保留先失败后成功及交错的子代理归属", async t => {
	const { root, chat } = workspace(t);

	/**
	 * 生成命令相同但调用标识不同的终端卡片
	 * @param exitCode 测试进程退出码，非零表示失败
	 */
	const command = (exitCode: number) => ({ kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "test-" + exitCode,
		isComplete: true, toolSpecificData: { kind: "terminal", commandLine: { original: "npm test -- price" }, terminalCommandState: { exitCode } } });

	// 在两个子工具之间插入主代理命令，验证只按委派标识归属
	const delegate = { kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "delegate", toolSpecificData: { kind: "subagent" } };
	const child = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", subAgentInvocationId: "delegate" };
	const original = [delegate, child, command(1), { ...child, toolCallId: "next" }];
	const request = { requestId: "r", timestamp: 10000, responseTimestamp: 10020, message: { text: "修复免运费边界" },
		promptTokens: 10400, completionTokens: 520, lastCallCompletionTokens: 160, elapsedMs: 24980, timeSpentWaiting: 10020 };
	writeFileSync(join(chat, "demo.jsonl"), lines([
		initial, { kind: 2, k: ["requests"], v: [request] },
		{ kind: 2, k: response, v: original },
		{ kind: 2, k: response, i: 0, v: [...original, command(0), { kind: "thinking", value: "private-thinking" }] },
		{ kind: 1, k: ["requests", 0, "modelState"], v: { value: 1, completedAt: 35000 } },
		{ kind: 1, k: ["inputState"], v: { text: "private-draft" } },
	]));
	const { trace } = await readSource(plugin, root, entry);
	const commands = trace.entities.filter(item => item.kind === "command");
	assert.deepEqual(commands.map(item => item.status), ["failed", "success"]);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 2);
	assert.equal(commands.every(item => item.actor === "Copilot"), true);
	const turn = trace.entities.find(item => item.kind === "turn")!;
	assert.deepEqual([turn.start, turn.end, turn.duration], [10000, 35000, 24980]);
	assert.deepEqual(trace.measurements.map(item => [item.mode, item.value]), [["gauge", 10400], ["cumulative", 520], ["gauge", 160]]);
	assert.equal(trace.entities.find(item => item.kind === "copilot.thinking")?.text, "private-thinking");
	assert.doesNotMatch(JSON.stringify(trace), /private-draft/);
});

test("请求基线、两次游标边界及撤销停止点，内容按原始字节验证七位摘要", async t => {
	const { root, chat, edit } = workspace(t);

	// 同一文件分别使用序列化地址与 URI 对象，验证两种格式能关联到同一条修改
	const before = "return subtotal > 100 ? 0 : 8;\n";
	const after = "return subtotal >= 100 ? 0 : 8;\n";
	const resource = "file:///d%3A/Projects/bookshop/src/price.ts";
	const uri = { scheme: "file", path: "/d:/Projects/bookshop/src/price.ts" };
	const requestId = "r";
	const range = { startLineNumber: 1, startColumn: 18, endLineNumber: 1, endColumn: 18 };
	const timeline = { currentEpoch: 5, fileBaselines: [[resource + "::r", { uri, requestId, epoch: 2, content: before }]],
		operations: [{ type: "textEdit", uri, requestId, epoch: 3, edits: [{ range, text: "=" }] }],
		checkpoints: [{ checkpointId: "cp-1", epoch: 1, requestId }, { checkpointId: "cp-2", epoch: 4, requestId, undoStopId: "stop" }] };
	const state = { version: 2, timeline, initialFileContents: [[resource, "642e51f"]],
		recentSnapshot: { entries: [{ resource, originalHash: "642e51f", currentHash: "010e1aa", state: 0 }] } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [{ requestId, response: [{ kind: "undoStop", id: "stop" }] }] }));
	writeFileSync(join(edit, "contents", "642e51f"), before);
	writeFileSync(join(edit, "contents", "010e1aa"), after);

	// 游标等于操作序号时修改尚未生效，越过操作后仍能回溯同一检查点
	for (const cursor of [3, 5]) {
		timeline.currentEpoch = cursor;
		writeFileSync(join(edit, "state.json"), JSON.stringify(state));
		const { trace } = await readSource(plugin, root, entry);
		assert.equal(trace.diagnostics.length, 0);
		assert.equal(trace.artifacts.length, 1);
		assert.equal(trace.entities.find(item => item.kind === "copilot.fileBaseline")?.attributes?.epoch, 2);
		assert.equal(trace.entities.find(item => item.attributes?.sourceType === "recentSnapshot")?.attributes?.reviewStatus, "已修改，待审阅");
		assert.equal(trace.revisions.length, 4);
		assert.equal(trace.revisions.find(item => item.epoch === 2)?.after, before);
		const change = trace.revisions.find(item => item.epoch === 3)!;
		assert.deepEqual([change.before, change.after, change.active, change.checkpoint], [before, after, cursor === 5, "cp-2"]);
		assert.equal(trace.revisions.at(-1)?.after, after);
		assert.equal(trace.relations.filter(item => item.kind === "plugin.copilot.record.references").length, 1);
	}

	// 有同名文件但摘要错误时不能展示为修改后的版本
	writeFileSync(join(edit, "contents", "010e1aa"), "wrong hash");
	const { trace } = await readSource(plugin, root, entry);
	assert.equal(trace.revisions.at(-1)?.after, undefined);
	assert.match(caption(plugin, trace.diagnostics[0]!.message), /摘要/);
});

test("无效后缀终止回放，拒绝原型路径和稀疏数组，Delete 保持原数组长度", () => {
	// 对象属性删除后消失，数组元素删除后保留空槽
	const prefix = [initial, { kind: 2, k: ["requests"], v: [{}, {}, {}] }, { kind: 2, k: ["requests"], i: 2 },
		{ kind: 3, k: ["requests", 0] }, { kind: 1, k: ["title"], v: "valid" }, { kind: 3, k: ["title"] }];
	for (const bad of [initial, { kind: 2, k: ["requests"], i: 8 }, { kind: 1, k: ["__proto__", "unsafe"], v: true },
		{ kind: 1, k: ["requests", 8], v: {} }, { kind: 1, k: ["missing", "path"], v: 1 }]) {
		const result = new Replay({ root: "default", path: "a.jsonl", resourceVersion: "fixture" }, lines([...prefix, bad, { kind: 1, k: ["requests"], v: [] }]));
		assert.deepEqual(result.state?.requests, [null, {}]);
		assert.equal(result.issue?.evidence?.[0]?.line, 7);
		assert.equal(Object.hasOwn(result.state!, "title"), false);
	}

	// 中文和 CRLF 使 UTF-8 字节偏移与字符下标不同，诊断应指向坏行开头
	const start = lines(prefix).replace("valid", "书店").replaceAll("\n", "\r\n") + "\r\n";
	const partial = new Replay({ root: "default", path: "a.jsonl", resourceVersion: "fixture" }, start + "{");
	assert.deepEqual(partial.issue?.evidence?.[0], { path: "a.jsonl", root: "default", resourceVersion: "fixture", line: 7, offset: Buffer.byteLength(start) });

	// 空白行计入物理行号，却不改变操作顺序
	const spaced = new Replay({ root: "default", path: "a.jsonl", resourceVersion: "fixture" }, "\r\n" + lines(prefix).replaceAll("\n", "\r\n\r\n"));
	assert.equal(spaced.issue, undefined);
	assert.equal(spaced.evidence(["requests", 1])[0]?.line, 4);
	assert.equal(Object.hasOwn(Object.prototype, "unsafe"), false);
});

test("批量文本修改按 UTF-16 和 CRLF 定位，拒绝重叠或越界范围", () => {
	/**
	 * 构造单行替换，验证表情和换行对行列定位的影响
	 * @param line 从 1 开始的行号
	 * @param start 从 1 开始的起始列，单位为 UTF-16 码元
	 * @param end 从 1 开始的结束列，不含该位置
	 * @param text 替换文本
	 */
	const replace = (line: number, start: number, end: number, text: string) => ({
		range: { startLineNumber: line, endLineNumber: line, startColumn: start, endColumn: end }, text,
	});
	assert.equal(applyText("😀a\r\nb", [replace(1, 3, 4, "A"), replace(2, 1, 2, "B")]), "😀A\r\nB");
	assert.equal(applyText("123", [replace(1, 1, 3, ""), replace(1, 2, 4, "")]), undefined);
	assert.equal(applyText("123", [replace(2, 1, 1, "")]), undefined);

	// 整文件替换的终点可以是新文本末行的下一行行首，其他越界值不能截断为文件末尾
	const range = { startLineNumber: 1, startColumn: 1, endLineNumber: 4, endColumn: 1 };
	const text = "甲\r\n乙\r\n";
	assert.equal(applyText("旧\r\n", [{ range, text }]), text);
	assert.equal(applyText("旧\r\n", [{ range: { ...range, endLineNumber: 5 }, text }]), undefined);
	assert.equal(applyText("旧\r\n", [{ range: { ...range, startColumn: 2 }, text }]), undefined);
});

test("跨请求摘要定位原轮次，重复卡片保留候选，模型汇总覆盖已有累计输出", async t => {
	const { root, chat } = workspace(t);

	// 首轮两张卡片共用调用标识，第二轮摘要仍能通过模型轮次标识引用首轮
	const card = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "same", isComplete: true };
	const metadata = { toolCallRounds: [{ id: "round", toolCalls: [{ id: "same__vscode-1", name: "read_file" }] }] };
	const requests = [
		{ requestId: "r1", response: [{ ...card, isConfirmed: { type: 0 } }, card], result: { metadata } },
		{ requestId: "r2", result: { metadata: { summaries: [{ toolCallRoundId: "round", text: "private-summary" }] } }, completionTokens: 630,
			modelTotals: [{ inputTokens: 27600, outputTokens: 520, cachedTokens: 6000 }, { inputTokens: 3200, outputTokens: 110, cachedTokens: 500 }] },
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readSource(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "plugin.copilot.record.summarizes").length, 1);
	assert.equal(trace.diagnostics[0]?.candidates?.length, 2);
	assert.deepEqual(trace.entities.filter(item => item.kind === "tool").map(item => item.status), ["denied", "unknown"]);
	assert.deepEqual(trace.measurements.map(item => item.value), [30800, 630, 6500]);
	assert.equal(trace.entities.find(item => item.kind === "compaction")?.text, "private-summary");
});

test("循环委派停止展开，未出现的调用不会成为默认父工具", async t => {
	const { root, chat } = workspace(t);

	/**
	 * 生成带上级调用的委派卡片
	 * @param toolCallId 本次委派调用标识
	 * @param subAgentInvocationId 上级委派调用标识
	 */
	const task = (toolCallId: string, subAgentInvocationId: string) => ({
		kind: "toolInvocationSerialized", toolCallId, subAgentInvocationId, toolId: "runSubagent",
	});
	const requests = [{ requestId: "r", response: [task("a", "b"), task("b", "a"), task("c", "missing")] }];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readSource(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 1);
	assert.ok(trace.diagnostics.some(item => caption(plugin, item.message).includes("循环")));
	assert.ok(trace.diagnostics.some(item => caption(plugin, item.message).includes("缺失")));
});

test("等待、恢复和队列变化按写入顺序独立定位，重写与损坏后缀不重复产生历史", async t => {
	const { root, chat } = workspace(t);
	const request = { requestId: "r", message: "检查文件", modelState: { value: 0 }, response: [] };
	const state = ["requests", 0, "modelState"];
	const pending = ["pendingRequests"];

	// 等待状态和队列内容分别重复写入，截短未提供 v 字段，证据应定位到 i
	const ops = [
		{ kind: 0, v: { ...initial.v, pendingRequests: [], requests: [request] } },
		{ kind: 2, k: response, v: [{ kind: "questionCarousel", questions: [{ title: "继续吗" }] }] },
		{ kind: 1, k: state, v: { value: 4 } },
		{ kind: 1, k: [...state, "value"], v: 4 },
		{ kind: 2, k: pending, v: [{ message: "private-queued" }] },
		{ kind: 1, k: pending, v: [{ message: "private-replaced" }] },
		{ kind: 1, k: [...state, "value"], v: 0 },
		{ kind: 2, k: pending, i: 0 },
		{ kind: 2, k: response, v: [{ value: "已完成" }] },
		{ kind: 1, k: state, v: { value: 1, completedAt: 500 } },
		{ kind: 2, k: pending, i: 2 },
		{ kind: 2, k: pending, v: [{ message: "private-invalid" }] },
	];
	writeFileSync(join(chat, "demo.jsonl"), lines(ops));
	const { trace } = await readSource(plugin, root, entry);
	assert.deepEqual(trace.entities.map(item => caption(plugin, item.label)), ["检查文件", "用户", "提问", "等待输入", "待处理请求", "恢复执行", "待处理请求", "Copilot"]);
	const history = trace.entities.slice(3, 7);
	assert.deepEqual(history.map(item => [item.evidence[0]!.line, item.evidence[0]!.pointer, item.attributes?.preview]), [
		[3, "/v/value", "进行中 → 等待输入"], [5, "/v", "0 → 1"], [7, "/v", "等待输入 → 进行中"], [8, "/i", "1 → 0"],
	]);
	assert.equal(trace.diagnostics[0]?.evidence?.[0]?.line, 11);
	assert.equal(trace.entities[0]!.status, "success");
	assert.ok(trace.entities.every((item, i) => item.sequence === i));
	assert.ok(history.every(item => item.start === undefined && item.duration === undefined && item.attributes?.track === "event"));
	assert.deepEqual(history.map(item => trace.relations.some(r => r.to.id === item.id)), [true, false, true, false]);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);

	// 再次打开同一份日志应能使用完全相同的定位标识
	const again = await readSource(plugin, root, entry);
	assert.deepEqual(again.trace.entities.map(item => item.id), trace.entities.map(item => item.id));
});

test("请求整体替换时核对身份，旧槽位和单份快照都不能补造状态切换", async t => {
	const { root, chat } = workspace(t);
	const first = { requestId: "first", modelState: { value: 0 } };
	const second = { requestId: "second", modelState: { value: 0 } };
	const waiting = { value: 4 };
	const state = ["requests", 0, "modelState"];
	const ops = [
		{ kind: 0, v: { ...initial.v, requests: [first] } },
		{ kind: 1, k: state, v: waiting },
		{ kind: 2, k: ["requests"], i: 0, v: [second] },
		{ kind: 1, k: ["requests", 0], v: { ...second, modelState: waiting } },
		{ kind: 1, k: ["requests"], v: [second] },
	];
	writeFileSync(join(chat, "demo.jsonl"), lines(ops));
	const { trace } = await readSource(plugin, root, entry);
	const history = trace.entities.filter(e => e.kind === "copilot.modelState");
	assert.deepEqual(history.map(item => [caption(plugin, item.label), item.attributes?.requestId, item.evidence[0]!.line]),
		[["等待输入", "second", 4], ["恢复执行", "second", 5]]);
	assert.equal(trace.entities[0]!.kind, "turn");
	assert.equal(trace.entities[1]!.kind, "message.user");
	const snapshot = new Replay({ root: "default", path: "demo.json", resourceVersion: "fixture" }, JSON.stringify({ requests: [{ ...first, modelState: waiting }], pendingRequests: [{}] }));
	assert.deepEqual(snapshot.queue, []);
	assert.equal(snapshot.transitions.get(snapshot.state?.requests[0]), undefined);

	// 同一对象若原地改写请求标识，之后的第一次状态赋值也不能和上一请求配对
	const switched = new Replay({ root: "default", path: "demo.jsonl", resourceVersion: "fixture" }, lines([...ops.slice(0, 2),
		{ kind: 1, k: ["requests", 0, "requestId"], v: "replacement" },
		{ kind: 1, k: state, v: { value: 0 } },
	]));
	assert.equal(switched.transitions.get(switched.state?.requests[0]), undefined);
});

test("附件、变量引用、MCP 和未知响应保留各自正文与来源", async t => {
	const { root, chat } = workspace(t);
	const uri = { scheme: "file", path: "/d:/src/price.ts" };
	const range = { startLineNumber: 1, startColumn: 2, endLineNumber: 4, endColumn: 6 };
	const request = {
		variableData: { variables: [{ kind: "file", value: { uri, range }, range: { start: 0, endExclusive: 5 } },
			{ kind: "paste", value: "private-pasted" }] },
		contentReferences: [{ reference: uri }, { reference: { variableName: "price.ts", value: uri }, options: { status: { kind: 2 } } }],
		response: [{ kind: "mcpServersStarting" }, { kind: "inlineReference", inlineReference: { uri, range } },
			{ kind: "textEditGroup", uri, edits: [[], []] }, { kind: "unknown-part", value: "private-response" },
			{ kind: "thinking", value: "private-thought" }],
	};
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const contexts = trace.entities.filter(item => item.kind === "context");
	assert.equal(contexts.length, 4);
	assert.deepEqual(contexts[0]?.attributes?.range, range);
	assert.equal(contexts[2]?.attributes?.resource, "file:///d:/src/price.ts");
	assert.equal(contexts[3]?.attributes?.resource, contexts[2]?.attributes?.resource);
	assert.equal(contexts[3]?.attributes?.availability, "部分");
	assert.equal(contexts[2]?.attributes?.availability, undefined);
	const mcp = trace.entities.find(item => item.kind === "copilot.mcpServersStarting")!;
	assert.equal(mcp.attributes?.displayName, "正在启动 MCP 服务器");
	assert.equal(mcp.status, undefined);
	assert.equal(trace.entities.find(item => item.kind === "copilot.textEditGroup")!.attributes?.editGroups, 2);
	assert.equal(contexts[1]!.attributes?.value, "private-pasted");
	assert.equal(trace.entities.at(-1)?.text, "private-thought");
	assert.match(trace.entities.at(-2)!.evidence[0]!.raw!, /private-response/);
});

test("编辑围栏只保留为事件，嵌套引用两侧的正文按原顺序合并，来源可单独核对", async t => {
	const { root, chat } = workspace(t);
	const uri = { scheme: "file", path: "/d:/src/price.ts" };
	const range = { startLineNumber: 3, startColumn: 2, endLineNumber: 4, endColumn: 5 };
	const group = { kind: "textEditGroup", uri, done: true, edits: [[{ range, text: "2" }], []] };
	const response = [
		{ value: "请看" }, { kind: "inlineReference", inlineReference: { name: "price", location: { uri, range } } },
		{ value: "和" }, { kind: "inlineReference", name: "单价", inlineReference: uri }, { value: "。" },
		{ value: "\n```\n" }, { kind: "undoStop", id: "edit" }, { kind: "codeblockUri", uri, isEdit: true }, group,
		{ value: "\n```\n\n```\n" }, group, { value: "\n```\n" },
		{ value: "普通围栏" }, { value: "```" },
	];
	const request = { requestId: "r1", response, message: { text: "展开单价" },
		variableData: { variables: [{ kind: "image", isPasted: true, name: "private-image-name", value: "private-image" }] } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const parts = trace.entities.filter(item => item.attributes?.responseIndex !== undefined);
	assert.equal(parts.length, response.length);
	assert.deepEqual(parts.map(item => item.attributes?.responseIndex), response.map((_, i) => i));
	assert.deepEqual(parts.filter(item => item.kind === "message.assistant").map(item => item.text),
		["请看`price`和`单价`。", "普通围栏", "```"]);
	assert.equal(parts[0]?.evidence.length, 5);
	assert.equal(parts[1]?.attributes?.resource, "file:///d:/src/price.ts");
	assert.deepEqual(parts[1]?.attributes?.range, range);
	assert.equal(parts[2]?.kind, "copilot.messageFragment");
	assert.equal(parts[2]?.evidence[0]?.pointer, "/requests/0/response/2");
	assert.equal(parts.filter(item => item.kind === "copilot.editBoundary").length, 3);
	assert.equal(parts[7]?.attributes?.displayName, "编辑目标文件");
	assert.equal(parts[7]?.attributes?.track, "file");
	assert.equal(parts[8]?.attributes?.editCount, 1);
	assert.equal(parts[8]?.attributes?.editGroups, 2);
	assert.equal(trace.entities.find(item => item.kind === "context")?.attributes?.displayName, "图片附件");
	assert.doesNotMatch(JSON.stringify(trace), /private-image/);
});

test("行内引用不能跨请求、子代理或执行活动连接助手正文", async t => {
	const { root, chat } = workspace(t);
	const ref = { kind: "inlineReference", inlineReference: { uri: "file:///d:/demo.ts" } };
	const main = { requestId: "main", response: [{ value: "上文" }, ref, { value: "其他执行者", subAgentInvocationId: "job" },
		ref, { kind: "mcpServersStarting" }, { value: "下文" }, ref] };
	const next = { requestId: "next", response: [{ value: "下一轮" }] };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [main, next] }));
	const { trace } = await readSource(plugin, root, entry);
	assert.deepEqual(trace.entities.filter(e => e.kind === "message.assistant").map(e => e.text), ["上文", "其他执行者", "下文", "下一轮"]);
});

test("引用名称的编码查询不进入合并正文，外部代理的编辑不能改变主线消息归属", async t => {
	const { root, chat } = workspace(t);
	const uri = "file:///d:/demo.ts?token%3Dprivate-synthetic";
	const response = [
		{ value: "开始" }, { kind: "inlineReference", name: uri, inlineReference: uri }, { value: "结束" },
		{ value: "```" }, { kind: "textEditGroup", subAgentInvocationId: "job", edits: [] }, { value: "```" }
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [{ requestId: "main", response }] }));
	const { trace } = await readSource(plugin, root, entry);
	assert.doesNotMatch(JSON.stringify(trace), /private-synthetic/);
	assert.deepEqual(trace.entities.filter(e => e.kind === "message.assistant").map(e => e.text), ["开始〔行内引用〕结束", "```", "```"]);
});

test("不同角色的 Markdown 单独保留在证据里，不通过行内引用拼入主线发言", async t => {
	const { root, chat } = workspace(t);
	const response = [
		{ value: "可见正文" }, { kind: "inlineReference", name: "item", inlineReference: "file:///d:/demo.ts" },
		{ kind: "markdownContent", type: "thinking", value: "private-thinking" },
		{ kind: "markdownContent", role: "system", content: "private-system" },
		{ kind: "markdownContent", content: { role: "developer", value: "private-developer" } },
		{ kind: "markdownContent", type: "image", value: "private-image" }
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [{ requestId: "main", response }] }));
	const { trace } = await readSource(plugin, root, entry);
	assert.doesNotMatch(JSON.stringify(trace), /private-image/);
	for (const label of ["private-thinking", "private-system", "private-developer"]) {
		assert.ok(trace.entities.some(item => item.evidence[0]?.raw?.includes(label)));
	}
	assert.deepEqual(trace.entities.filter(e => e.kind === "message.assistant").map(e => e.text), ["可见正文"]);
	assert.equal(trace.entities.filter(e => e.evidence[0]?.masked).length, 1);
});

test("模型提议仅关联一致的卡片，分别保留参数、确认、命令展示和输出来源", async t => {
	const { root, chat } = workspace(t);
	const read = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read", isComplete: true };
	const file = { filePath: "src/price.ts", startLine: 1, endLine: 40 };
	const request = {
		response: [
			read, { ...read, toolCallId: "conflict", resultDetails: { input: { ...file, endLine: 30 } } },
			{ ...read, toolCallId: "hint", invocationMessage: "Reading [](file:///d%3A/src/price.ts)" },
			{ ...read, toolId: "run_in_terminal", toolCallId: "test", isConfirmed: { type: 4 }, toolSpecificData: {
				kind: "terminal", commandLine: { original: "npm test", forDisplay: "测试", userEdited: "npm test -- price" },
				terminalCommandOutput: { text: "FAIL", truncated: true }, terminalCommandState: { exitCode: 1 },
			} },
		],
		result: { metadata: { toolCallRounds: [{ toolCalls: ["read", "conflict"].map(id => ({ id, name: "read_file", arguments: file })) }] } },
	};
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	const [matched, conflict, hint] = trace.entities.filter(item => item.kind === "tool");
	assert.equal(matched!.attributes?.displayName, "读取文件");
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.equal(matched!.attributes?.preview, undefined);
	assert.equal(matched!.attributes?.inputSource, undefined);
	assert.equal(proposal.attributes?.preview, "src/price.ts");
	assert.deepEqual(previews(proposal)?.[0]?.args, { start: 1, end: 40 });
	assert.equal(proposal.attributes?.inputSource, "模型工具提议");
	assert.equal(matched!.status, "unknown");
	assert.equal(conflict!.attributes?.preview, "src/price.ts");
	assert.deepEqual(previews(conflict!)?.[0]?.args, { start: 1, end: 30 });
	assert.equal(hint!.attributes?.preview, "file:///d:/src/price.ts");
	assert.equal(trace.relations.filter(r => r.kind === "plugin.copilot.record.observes").length, 1);
	const command = trace.entities.find(item => item.kind === "command")!;
	assert.equal(command.attributes?.track, "command");
	assert.equal(command.attributes?.confirmationLabel, "用户操作");
	assert.equal(command.attributes?.preview, "npm test");
	assert.equal(command.attributes?.truncated, true);
	assert.equal(command.status, "failed");
	assert.ok(trace.entities.every(item => item.evidence.every(ref => !/"(preview|displayName|explanation|track)"/.test(ref.raw ?? ""))));
});

test("旧版摘要只补独立记录，同轮摘要不按轮次标识合并", async t => {
	const { root, chat } = workspace(t);
	const legacy = { toolCallRoundId: "r", text: "private-legacy", numRounds: 1 };
	const requests = [
		{ result: { metadata: { toolCallRounds: [{ id: "r", summary: legacy.text }], summary: legacy } } },
		{ result: { metadata: { summary: legacy, summaries: [{ ...legacy, durationMs: 12 }, { ...legacy, text: "private-new" }] } } },
	];
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests }));
	const { trace } = await readSource(plugin, root, entry);
	assert.deepEqual(trace.entities.filter(item => item.kind === "compaction").map(item => item.attributes?.sourceType),
		["metadata.summary", "metadata.summaries", "metadata.summaries"]);
	assert.equal(trace.relations.filter(r => r.kind === "plugin.copilot.record.summarizes").length, 3);
	assert.deepEqual(trace.entities.filter(item => item.kind === "compaction").map(item => item.text),
		["private-legacy", "private-legacy", "private-new"]);
});

test("超长凭据跨越标题截断位置，普通环境变量与附件仍可核对", async t => {
	const { root, chat } = workspace(t);
	// 让凭据跨过旧标题和列表预览的截断点，同时保留能够安全核对的搜索条件
	const secret = "x".repeat(80) + " password=private-" + "a".repeat(150);
	const command = { kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "shell",
		toolSpecificData: { commandLine: { original: secret } } };
	const search = { kind: "toolInvocationSerialized", toolId: "copilot_findTextInFiles", toolCallId: "grep" };
	const call = { id: "grep", name: "grep_search", arguments: {
		query: "shippingFee", includePattern: "src/**/*.ts", isRegexp: false, env: { KEY: "private-env" }, attachments: ["private-file"],
	} };
	const result = { content: [{ kind: "thinking", text: "private-thought" }, { value: "src/price.ts" }] };
	const metadata = { toolCallRounds: [{ toolCalls: [call] }], toolCallResults: { grep: result } };
	const request = { message: secret, response: [command, search], result: { metadata } };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	assert.doesNotMatch(JSON.stringify(trace), /private-aaa/);
	assert.match(JSON.stringify(trace), /private-env/);
	assert.match(JSON.stringify(trace), /private-file/);
	const tool = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.equal(trace.entities.find(item => item.kind === "tool")?.attributes?.output, undefined);
	assert.equal(tool.attributes!.preview, "shippingFee · src/**/*.ts");
	assert.equal(tool.attributes!.isRegexp, false);
	assert.equal(tool.attributes!.output, "private-thought\nsrc/price.ts");
});

test("保留粘贴正文，非法地址不作为资源，工具参数只隐藏凭据", async t => {
	const { root, chat } = workspace(t);
	const uri = "file:///demo.ts";
	// 粘贴内容和图片载荷即使伪装为单行文件地址，也不能按文件附件解析
	const variables = [
		{ kind: "paste", value: uri + "\nsynthetic-pasted-text" },
		{ kind: "paste", value: uri + "/synthetic-paste" },
		{ kind: "image", value: { uri: uri + "/synthetic-image" } },
		{ kind: "file", value: uri + "\nsynthetic-line" },
		{ kind: "file", value: uri + "%0Asynthetic-encoded" },
		{ kind: "file", value: { uri: { scheme: "file", path: "/demo.ts%00synthetic-null" } } },
		{ kind: "file", value: "file:///d%3A/src/demo.ts" },
	];
	const request = { variableData: { variables }, response: [
		{ kind: "inlineReference", inlineReference: uri + "?token=synthetic-secret" },
		{ kind: "inlineReference", inlineReference: uri + "%3Ftoken%3Dsynthetic-encoded-secret" },
		{ kind: "toolInvocationSerialized", toolId: "copilot_findTextInFiles",
			toolSpecificData: { query: "token=synthetic-test", includePattern: "password=synthetic-pattern", filePath: uri + "?token=synthetic-path" } },
	] };
	writeFileSync(join(chat, "demo.json"), JSON.stringify({ ...initial.v, requests: [request] }));
	const { trace } = await readSource(plugin, root, entry);
	assert.match(JSON.stringify(trace), /synthetic-pasted-text/);
	assert.doesNotMatch(JSON.stringify(trace), /synthetic-(?:image|line|encoded|null|secret|test|pattern|path)/);
	assert.deepEqual(trace.entities.filter(item => item.kind === "context").map(item => item.attributes?.resource).filter(Boolean),
		["file:///d:/src/demo.ts"]);
});
