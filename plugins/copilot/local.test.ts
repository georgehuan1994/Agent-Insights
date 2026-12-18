import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { context, readPlugin } from "@agent-insights/testing";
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
	const entries = { demo: { sessionId: "demo", title: "书店结算", lastMessageDate: 30, timing: { lastRequestEnded: 90 } },
		draft: { isEmpty: true }, sent: { isEmpty: true }, external: { isExternal: true }, lost: { title: "无正文" }, "copilotcli:/sdk": { isExternal: true } };
	const db = new DatabaseSync(join(scope, "state.vscdb"));
	try {
		db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
		db.prepare("INSERT INTO ItemTable VALUES (?,?)").run("chat.ChatSessionStore.index", Buffer.from(JSON.stringify({ version: 1, entries })));
	} finally {
		db.close();
	}
	const { sessions, trace } = await readPlugin(plugin, root, entry);
	assert.deepEqual(sessions.map(s => [s.id, s.workspace, s.title, s.client]), [
		[entry, scope, "书店结算", "VS Code"], ["workspaceStorage/bookshop/sent", scope, "已发送", "VS Code"],
		["globalStorage/demo", "空窗口", "核对运费", "VS Code"],
	]);
	assert.equal(sessions[0]?.updatedAt, 30);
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
	const { sessions, trace } = await readPlugin(plugin, root, entry);
	assert.equal(sessions[0]?.title, "书店 项目");
	assert.equal(trace.entities.find(e => e.kind === "message.user")?.text, "检查书店");

	// 用户选择后文件被替换时，不得把原编辑记录接到新会话上
	writeFileSync(path, lines([{ kind: 0, v: { ...initial.v, sessionId: "other", requests: [request] } }]));
	writeFileSync(join(edit, "state.json"), JSON.stringify({ version: 2, recentSnapshot: { entries: [{ resource: "demo.txt" }] } }));
	for await (const batch of plugin.source!.open(context(root), sessions[0]!.entries[0]!)) {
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
	const { trace } = await readPlugin(plugin, root, entry);
	const cardsInTrace = trace.entities.filter(e => e.kind === "tool");
	assert.equal(cardsInTrace.length, 5);
	assert.deepEqual(trace.relations.filter(r => r.kind === "observes").map(r => r.from), cardsInTrace.slice(0, 4).map(e => e.id));
	assert.deepEqual(trace.diagnostics, []);
});

test("模型轮次只定位记录时点，读取提议沿用唯一卡片的计时及分次写入证据", async t => {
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
	const { trace } = await readPlugin(plugin, root, entry);
	const rounds = trace.entities.filter(item => item.kind === "model");
	assert.deepEqual(rounds.map(item => [item.attributes?.roundTimestamp, item.start, item.end, item.duration]), [
		[11000, 11000, undefined, undefined], [17000, 17000, undefined, undefined],
	]);

	// 复用的区间只记录两个端点，提议原有输入和返回证据仍排在卡片计时前面
	const tool = trace.entities.find(item => item.kind === "tool")!;
	const proposal = trace.entities.find(item => item.kind === "copilot.toolCall")!;
	assert.deepEqual([tool.start, tool.end, tool.duration], [12000, 12345, undefined]);
	assert.deepEqual([proposal.start, proposal.end, proposal.duration], [tool.start, tool.end, undefined]);
	assert.equal(proposal.attributes?.timingSource, "toolInvocationSerialized");
	assert.equal(proposal.attributes?.timingEntity, tool.id);
	assert.equal(proposal.attributes?.output, "return price;");
	assert.deepEqual(proposal.evidence.map(ref => [ref.line, ref.pointer]), [
		[2, "/v/0/result/metadata/toolCallRounds/0/toolCalls/0"],
		[2, "/v/0/result/metadata/toolCallResults/read__vscode-7"],
		[2, "/v/0/response/0/startedAt"], [3, "/v"],
	]);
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
	const { trace } = await readPlugin(plugin, root, entry);
	const expected = [[undefined, undefined], [15, undefined], [undefined, 25], [40, undefined],
		[undefined, undefined], [undefined, undefined], [60, 60]];
	for (const kind of ["tool", "copilot.toolCall"]) {
		assert.deepEqual(trace.entities.filter(item => item.kind === kind).map(item => [item.start, item.end]), expected);
	}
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
	const { trace } = await readPlugin(plugin, root, entry);
	const proposals = trace.entities.filter(item => item.kind === "copilot.toolCall");
	assert.equal(proposals.length, 6);
	assert.ok(proposals.every(item => item.start === undefined && item.end === undefined && item.evidence.length === 1
		&& !item.attributes?.timingSource && !item.attributes?.timingEntity));
	assert.ok(!trace.relations.some(item => item.kind === "observes"));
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
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.entities.filter(item => item.attributes?.responseIndex !== undefined).length, 910);
	assert.equal(trace.entities.filter(item => item.kind === "tool").length, 463);
	assert.equal(trace.entities.filter(item => item.kind === "copilot.toolCall").length, 169);
	assert.equal(trace.relations.filter(item => item.kind === "observes").length, 169);

	// 同一张卡片保留新旧两行证据，参数与结果来自唯一匹配的模型调用
	const first = trace.entities.find(item => item.kind === "tool")!;
	assert.equal(first.type, "observation");
	assert.equal(first.attributes?.toolName, "copilot_readFile");
	assert.deepEqual(first.evidence.map(item => item.line), [4, 3]);
	assert.equal(first.attributes?.output, "first result");
	assert.equal(first.attributes?.path, "file-0");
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
	const { trace } = await readPlugin(plugin, root, entry);
	const commands = trace.entities.filter(item => item.kind === "command");
	assert.deepEqual(commands.map(item => item.outcome), ["failed", "success"]);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 2);
	assert.equal(commands.every(item => item.actor === "Copilot"), true);
	const turn = trace.entities.find(item => item.kind === "turn")!;
	assert.deepEqual([turn.start, turn.end, turn.duration], [10000, 35000, 24980]);
	assert.deepEqual(trace.measurements.map(item => [item.mode, item.value]), [["gauge", 10400], ["cumulative", 520], ["gauge", 160]]);
	assert.doesNotMatch(JSON.stringify(trace), /private-/);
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
		const { trace } = await readPlugin(plugin, root, entry);
		assert.equal(trace.diagnostics.length, 0);
		assert.equal(trace.artifacts.length, 1);
		const change = trace.revisions.find(item => item.epoch === 3)!;
		assert.deepEqual([change.before, change.after, change.active, change.checkpoint], [before, after, cursor === 5, "cp-2"]);
		assert.equal(trace.revisions.at(-1)?.after, after);
		assert.equal(trace.relations.filter(item => item.kind === "references").length, 1);
	}

	// 有同名文件但摘要错误时不能展示为修改后的版本
	writeFileSync(join(edit, "contents", "010e1aa"), "wrong hash");
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.revisions.at(-1)?.after, undefined);
	assert.match(trace.diagnostics[0]!.message, /摘要/);
});

test("无效后缀终止回放，拒绝原型路径和稀疏数组，Delete 保持原数组长度", () => {
	// 对象属性删除后消失，数组元素删除后保留空槽
	const prefix = [initial, { kind: 2, k: ["requests"], v: [{}, {}, {}] }, { kind: 2, k: ["requests"], i: 2 },
		{ kind: 3, k: ["requests", 0] }, { kind: 1, k: ["title"], v: "valid" }, { kind: 3, k: ["title"] }];
	for (const bad of [initial, { kind: 2, k: ["requests"], i: 8 }, { kind: 1, k: ["__proto__", "unsafe"], v: true },
		{ kind: 1, k: ["requests", 8], v: {} }, { kind: 1, k: ["missing", "path"], v: 1 }]) {
		const result = new Replay("a.jsonl", lines([...prefix, bad, { kind: 1, k: ["requests"], v: [] }]));
		assert.deepEqual(result.state?.requests, [null, {}]);
		assert.equal(result.issue?.evidence?.[0]?.line, 7);
		assert.equal(Object.hasOwn(result.state!, "title"), false);
	}

	// 中文和 CRLF 使 UTF-8 字节偏移与字符下标不同，诊断应指向坏行开头
	const start = lines(prefix).replace("valid", "书店").replaceAll("\n", "\r\n") + "\r\n";
	const partial = new Replay("a.jsonl", start + "{");
	assert.deepEqual(partial.issue?.evidence?.[0], { path: "a.jsonl", line: 7, offset: Buffer.byteLength(start) });

	// 空白行计入物理行号，却不改变操作顺序
	const spaced = new Replay("a.jsonl", "\r\n" + lines(prefix).replaceAll("\n", "\r\n\r\n"));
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
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "summarizes").length, 1);
	assert.equal(trace.diagnostics[0]?.candidates?.length, 2);
	assert.deepEqual(trace.entities.filter(item => item.kind === "tool").map(item => item.outcome), ["denied", "unknown"]);
	assert.deepEqual(trace.measurements.map(item => item.value), [30800, 630, 6500]);
	assert.doesNotMatch(JSON.stringify(trace), /private-summary/);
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
	const { trace } = await readPlugin(plugin, root, entry);
	assert.equal(trace.relations.filter(item => item.kind === "delegates").length, 1);
	assert.ok(trace.diagnostics.some(item => item.message.includes("循环")));
	assert.ok(trace.diagnostics.some(item => item.message.includes("缺失")));
});
