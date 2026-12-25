import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { IRow } from "../packages/engine/protocol.ts";
import { activityLabel, conversation, failuresIn, messageLabel, messageRole, pinnedMessages, processSummary, readingRows, visibleLines } from "../apps/workbench/conversation.ts";

/**
 * 生成独立的活动摘要，允许使用相同正文和时刻来验证标识定位
 * @param id 合成的活动标识
 * @param kind 标准活动类别
 * @param fields 样本特有的来源字段
 */
function activity(id: string, kind: string, fields: Partial<IRow> = {}): IRow {
	return { id, anchor: id, type: "event", kind, title: id, sequence: 0, ...fields };
}

/**
 * 按给定顺序组装列表，允许子活动先于父项到达
 * @param rows 合成摘要
 * @param edges 已核实的子项和父项标识对
 */
function group(rows: IRow[], edges: [string, string][] = []) {
	return conversation(rows, new Map(rows.map(row => [row.id, row])), new Map(edges));
}

test("主线按真实发言分段，筛选保留前后边界和同文消息的独立位置", () => {
	const rows = [
		activity("rules", "context"), activity("ask", "message.user"),
		activity("before", "tool"), activity("progress", "message.assistant", { text: "正在处理", attributes: { phase: "commentary" } }),
		activity("after", "tool.result"), activity("again", "message.assistant", { text: "正在处理" }),
		activity("done", "message.assistant", { attributes: { phase: "final_answer" } }), activity("usage", "model")
	];
	const chat = group(rows);
	assert.deepEqual(chat.messages.map(messageLabel), ["用户", "助手 · 进度", "助手", "助手 · 最终答复"]);
	assert.equal(chat.owner.size, 4);

	// 相邻两次操作之间的发言不命中时，仍能单独展开其中一次操作
	const hits = new Set(["before", "after"]);
	const filtered = visibleLines(chat, new Map([["after", true]]), hits, "again");
	assert.deepEqual(filtered.map(entry => ["activities" in entry, entry.id]), [
		[true, "before"], [true, "after"], [false, "after"], [false, "again"]
	]);
	assert.equal(hits.size, 2);
	assert.equal(visibleLines(chat, new Map(), new Set()).length, 0);
	assert.deepEqual(visibleLines(chat, new Map([...chat.owner.values()].map(id => [id, true]))).filter(item => !("activities" in item)), rows);
});

test("子代理派发按已确认的包含关系收纳，跨轮次的迟到回复和重放不进入消息目录", () => {
	const root = activity("main", "turn");
	const ask = activity("ask", "message.user");
	const dispatch = activity("delegate", "agent", { attributes: { activity: "started" } });
	const sub = activity("sub", "agent");
	const answer = activity("answer", "message.assistant");
	const late = activity("late", "message.assistant", { text: "子任务完成" });
	const rows = [
		root, ask, dispatch, activity("next", "turn"), answer, late, sub, activity("input", "message.user", { title: "Task", message: { speaker: "user", stage: "delegatedInput" } }),
		activity("host", "message.assistant", { type: "observation", phase: "replay" }),
		activity("system", "message.system", { title: "系统发起" })
	];
	const chat = group(rows, [["ask", "main"], ["delegate", "main"], ["answer", "next"], ["late", "sub"], ["sub", "delegate"], ["input", "sub"]]);
	assert.deepEqual(chat.messages, [ask, answer]);
	assert.equal(chat.owner.get("late"), "delegate");
	assert.equal(chat.owner.get("input"), "delegate");
	assert.equal(chat.owner.get("next"), "next");

	// 子代理的结果晚于第二轮答复出现，仍只能带出第一轮派发时的前文
	assert.deepEqual(chat.context.get("late"), { turn: root, question: ask });
	assert.equal(chat.context.get("input"), chat.context.get("delegate"));
	assert.equal(chat.context.get("answer")?.question, undefined);
	assert.equal(activityLabel(late, chat), "子代理 · 助手 · 子任务完成");
	assert.equal(chat.owner.size + chat.messages.length, rows.length);
	assert.equal(group(rows.slice(-2)).messages.length, 0);
});

test("Claude 子代理日志追加在主流末尾，仍随实际派发工具折叠并沿用当时的前文", () => {
	const question = activity("ask", "message.user");
	const progress = activity("progress", "message.assistant");
	const dispatch = activity("call", "tool", { title: "Agent", attributes: { track: "agent" } });
	const answer = activity("answer", "message.assistant");
	const child = activity("child", "agent");
	const reply = activity("late", "message.assistant");
	const rows = [activity("root", "turn"), question, progress, dispatch, activity("result", "tool.result"), answer, child, reply];
	const chat = group(rows, [["ask", "root"], ["progress", "root"], ["call", "root"], ["result", "call"],
		["answer", "root"], ["child", "call"], ["late", "child"]]);
	assert.deepEqual(chat.messages, [question, progress, answer]);
	for (const item of [child, reply]) {
		assert.equal(chat.owner.get(item.id), dispatch.id);
		assert.equal(chat.context.get(item.id), chat.context.get(dispatch.id));
		assert.equal(chat.context.get(item.id)?.assistant, progress);
		assert.ok(chat.delegated.has(item.id));
	}

	// 收起时没有独立的尾部子代理段，按回复定位仍可展开原调用所在组
	assert.equal(visibleLines(chat, new Map()).at(-1), answer);
	assert.ok(visibleLines(chat, new Map([[dispatch.id, true]])).includes(reply));
});

test("Codex 同毫秒的进度按原始顺序推进，筛选和乱序返回都不改写主线前文", () => {
	const turn = activity("first", "turn");
	const ask = activity("ask", "message.user", { start: 10 });
	const progress = activity("before", "message.assistant", { start: 10, attributes: { phase: "commentary" } });
	const update = activity("after", "message.assistant", { start: 10, attributes: { phase: "commentary" } });
	const next = activity("second", "turn");
	const rows = [
		turn, activity("rules", "context"), ask, progress,
		activity("a", "tool", { outcome: "unknown" }), activity("b", "tool"), activity("run", "command", { outcome: "success" }),
		activity("out-b", "tool.result"), update, next, activity("new", "message.user"), activity("out-a", "tool.result")
	];
	const chat = group(rows, [
		["rules", "first"], ["ask", "first"], ["before", "first"], ["a", "first"], ["b", "first"], ["run", "first"],
		["out-b", "b"], ["after", "first"], ["new", "second"], ["out-a", "a"]
	]);

	// 筛选掉所有主线发言，仍能按活动标识查到该项出现时的提问和进度
	const hits = new Set(["run", "out-a"]);
	const filtered = visibleLines(chat, new Map([...chat.owner.values()].map(id => [id, true])), hits);
	assert.deepEqual(filtered.filter(item => !("activities" in item)).map(row => row.id), ["run", "out-a"]);
	assert.deepEqual(chat.context.get("rules"), { turn });
	assert.deepEqual(chat.context.get("ask"), { turn, question: ask });
	assert.deepEqual(chat.context.get("run"), { turn, question: ask, assistant: progress });
	assert.equal(chat.context.get("out-b")?.assistant, progress);
	assert.deepEqual(chat.context.get("second"), { turn: next });
	assert.deepEqual(chat.context.get("out-a"), { turn, question: ask, assistant: update });
});

test("Copilot 同一提问下各轮次只继承提问，用户补充保留本轮进度", () => {
	const question = activity("question", "message.user", { actor: "user" });
	const first = activity("first", "turn", { actor: "copilot" });
	const second = activity("second", "turn", { actor: "copilot" });
	const assistant = activity("progress", "message.assistant");
	const supplement = activity("steering", "message.user", { attributes: { delivery: "steering" } });
	const chat = group([question, first, assistant, supplement, activity("tool", "tool"), second], [
		["first", "question"], ["progress", "first"], ["steering", "first"], ["tool", "first"], ["second", "question"]
	]);
	assert.deepEqual(chat.context.get("progress"), { turn: first, question, assistant });
	assert.deepEqual(chat.context.get("tool"), { turn: first, question, assistant, supplement });
	assert.deepEqual(chat.context.get("second"), { turn: second, question });
});

test("对话按原始标题底边切换摘要，补充与提问共用一行，下一条发言不会被旧摘要盖住", () => {
	const question = activity("q", "message.user");
	const assistant = activity("a", "message.assistant");
	const supplement = activity("s", "message.user", { attributes: { delivery: "steering" } });
	const update = activity("b", "message.assistant");
	const rows = [question, assistant, supplement, activity("run", "tool"), update, activity("next", "message.user")];
	const chat = group([activity("t", "turn"), ...rows], rows.map(row => [row.id, "t"]));

	// 标题仍露出一个像素时保留原文，滚出或反向滚回同一位置时判断一致
	const title = { id: "a", top: -4, titleBottom: 25 };
	assert.equal(pinnedMessages(chat, [title], 24).assistant, undefined);
	assert.equal(pinnedMessages(chat, [{ ...title, top: -5, titleBottom: 24 }], 24).assistant, assistant);
	assert.equal(pinnedMessages(chat, [title], 24).question, question);

	// 点击提问、助手、补充和执行记录时按目标去重，避免多留一行空白
	assert.deepEqual(["q", "a", "s", "run"].map(id => readingRows(chat.context.get(id), id)), [0, 1, 2, 2]);
	const run = { id: "run", top: -5 };
	assert.deepEqual(pinnedMessages(chat, [run], 24), { question, supplement, assistant });
	assert.equal(pinnedMessages(chat, [run, { id: "b", top: 30 }], 24).assistant, undefined);
	assert.equal(pinnedMessages(chat, [{ id: "b", top: -70, titleBottom: -44 }], 24).assistant, update);
	assert.equal(pinnedMessages(chat, [{ id: "b", top: -70 }, { id: "next", top: 10 }], 24).question, undefined);
	assert.equal(pinnedMessages(chat, [{ id: "next", top: 0, titleBottom: 24 }], 24).assistant, undefined);
});

test("Claude Code 保留图文提问和排队补充，模型内嵌的发言更新同轮工具前文", () => {
	const turn = activity("turn", "turn");
	const question = activity("text", "message.user");
	const assistant = activity("progress", "message.assistant");
	const supplement = activity("queue", "message.user", { title: "Follow-up", message: { speaker: "user", stage: "followUp" } });
	const chat = group([
		turn, question, activity("image", "message.user", { title: "Image", attributes: { inputKind: "image" } }), activity("model", "model"),
		assistant, supplement, activity("invoke", "tool")
	], [
		["text", "turn"], ["image", "turn"], ["model", "turn"], ["progress", "model"], ["queue", "turn"], ["invoke", "model"]
	]);
	assert.deepEqual(chat.context.get("invoke"), { turn, question, assistant, supplement });
});

test("无轮次时仅沿同会话或明确执行者展示此前发言，不借用同名来源或后续轮次的内容", () => {
	const question = activity("ask", "message.user");
	const assistant = activity("reply", "message.assistant");
	const rows = [
		activity("main", "session"), activity("other", "session"), question, assistant,
		activity("replay", "message.assistant", { type: "observation" }), activity("own", "tool"), activity("outside", "tool"),
		activity("unknown", "command"), activity("same", "command", { actor: "main" }), activity("turn", "turn"), activity("tail", "tool"),
		activity("actor-message", "message.assistant", { actor: "review" }), activity("actor-tool", "tool", { actor: "review" })
	];
	const chat = group(rows, [
		["ask", "main"], ["reply", "main"], ["replay", "main"], ["own", "main"], ["outside", "other"], ["turn", "main"], ["tail", "main"]
	]);
	assert.deepEqual(chat.context.get("own"), { question, assistant });
	for (const id of ["outside", "unknown", "same", "tail"]) assert.equal(chat.context.has(id), false);
	assert.equal(chat.context.get("actor-tool")?.assistant?.id, "actor-message");

	// 仅有轮次时保留已知上级，不生成对话发言或执行段
	const turn = activity("single", "turn");
	const bare = group([activity("early", "tool"), turn], [["early", "single"]]);
	assert.deepEqual(bare.context.get("early"), { turn });
	assert.deepEqual(bare.stream, []);
	assert.equal(bare.owner.size, 0);
});

test("主线区分补充和答复阶段，预览清理控制符并保留原文及统计名称", () => {
	const supplement = activity("steer", "message.user", { attributes: { delivery: "steering" }, text: "请先处理\n\u202e第二项" });
	assert.equal(activityLabel(supplement), "用户补充 · 请先处理 第二项");
	assert.equal(supplement.text, "请先处理\n\u202e第二项");
	assert.equal(supplement.title, "steer");
	assert.equal(messageRole(activity("system", "message.system")), undefined);
	assert.equal(messageLabel(activity("reply", "message.assistant", { phase: "live" })), "助手");
	assert.equal(messageLabel(activity("partial", "message.assistant", { attributes: { phase: "partial_answer" } })), "助手 · 阶段答复");

	// 同一时刻的不同来源没有包含关系，不能因为挨在一起就合并成一个执行段
	const chat = group([supplement, activity("a", "tool", { actor: "first" }), activity("b", "tool", { actor: "second" })]);
	assert.notEqual(chat.owner.get("a"), chat.owner.get("b"));
});

test("同名队列操作按用途区分，补充的状态变更沿用折叠和筛选定位", () => {
	const queue = [
		activity("in", "claude.queue", { title: "queue-operation", attributes: { sourceType: "queue-operation", displayName: "输入入队" } }),
		activity("out", "claude.queue", { title: "queue-operation", attributes: { sourceType: "queue-operation", displayName: "输入出队" } })
	];
	assert.equal(processSummary(queue), "输入入队、输入出队");
	assert.equal(activityLabel(queue[1]!), "queue-operation · 输入出队");
	assert.equal(queue[1]!.title, "queue-operation");

	// 状态变化不会增加主线消息，按命中记录展开后仍能单独选中
	const wait = activity("waiting", "copilot.modelState", { type: "observation", title: "等待输入", attributes: { sourceType: "modelState", track: "event" } });
	const resume = activity("resume", "copilot.modelState", { type: "observation", title: "恢复执行", attributes: { sourceType: "modelState", track: "event" } });
	const chat = group([activity("ask", "message.user"), wait, resume]);
	assert.equal(chat.messages.length, 1);
	assert.equal(visibleLines(chat, new Map()).length, 2);
	const rows = visibleLines(chat, new Map([["waiting", true]]), new Set(["resume"]));
	assert.equal(rows.length, 2);
	assert.equal(rows[1], resume);
});

test("观察卡片保留原始工具名，折叠摘要显示中文操作与对象", () => {
	const row = activity("card", "tool", { title: "Reading [](file:///demo/src/app.ts)", type: "observation", attributes: {
		sourceType: "copilot_readFile", displayName: "读取文件", preview: "src/app.ts 第 1–40 行", track: "tool"
	} });
	assert.equal(activityLabel(row), "copilot_readFile · 读取文件 · src/app.ts 第 1–40 行");
	assert.equal(processSummary([row]), "读取文件 src/app.ts 第 1–40 行");
	assert.equal(messageRole(row), undefined);

	// 同一条命令的返回在命令轨道可定位，收起时不能被当成第二条命令
	const run = activity("run", "tool", { attributes: { track: "command", command: "pnpm test" } });
	const reply = activity("reply", "tool.result", { attributes: { track: "command", preview: "全部通过" } });
	assert.equal(processSummary([run, reply]), "pnpm test");
});

test("同次调用的异常按已确认的调用去重，筛选到单独回执时仍能定位", () => {
	const call = activity("run", "tool", { outcome: "denied" });
	const result = activity("output", "tool.result", { outcome: "denied", attributes: { callEntity: "run" } });
	const denied = activity("permission", "permission", { outcome: "denied", attributes: { callEntity: "run" } });
	const retry = activity("retry", "tool", { outcome: "failed", title: call.title });
	const failure = failuresIn([call, result, denied, retry]);
	assert.deepEqual(failure.targets, [call, retry]);
	assert.equal(failure.matched.length, 4);
	assert.deepEqual(failuresIn([result]).targets, [result]);
	assert.deepEqual(failuresIn([result, call]).targets, [call]);
});

test("长段只展开主动选择的范围，优先展示实际操作与代理派发", () => {
	const ask = activity("ask", "message.user");
	const actions = [
		activity("delegate", "agent", { attributes: { activity: "started" } }),
		activity("child", "agent"),
		activity("exec", "tool", { attributes: { preview: "pnpm test" } }),
		...Array.from({ length: 5000 }, (_, i) => activity("check " + i, "command"))
	];
	const chat = group([ask, ...actions, activity("done", "message.assistant")], [["child", "delegate"]]);
	assert.match(processSummary(actions), /pnpm test、派发子代理/);
	assert.equal(visibleLines(chat, new Map()).length, 3);
	assert.equal(visibleLines(chat, new Map([["delegate", true]])).length, actions.length + 3);
	assert.equal(chat.owner.get("check 4999"), "delegate");
});
