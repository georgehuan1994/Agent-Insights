import { createHash } from "node:crypto";
import type { Entity, TraceBatch } from "@agent-insights/sdk";
import { count, list, record, type RecordData, type Replay } from "./replay.js";

/** 选定工作台快照的实体与关联 */
export type Trace = Required<TraceBatch>;

/** 区分重复标识的候选索引 */
type Candidates = Map<string, Entity[]>;

/**
 * 保留同名对象，禁止后写入者悄悄覆盖已有候选
 * @param map 请求内或会话内的索引
 * @param value 工作台标识
 * @param entity 对应活动
 */
function index(map: Candidates, value: unknown, entity: Entity): void {
	if (typeof value !== "string" || !value) return;
	const candidates = map.get(value) ?? [];
	candidates.push(entity);
	map.set(value, candidates);
}

/**
 * 读取可见的 Markdown 正文，忽略思考、信任设置和未提交草稿
 * @param value Markdown 对象或普通字符串
 * @returns 文字内容，无法识别时返回 undefined
 */
function markdown(value: any): string | undefined {
	if (typeof value === "string") return value;
	if (typeof value?.value === "string") return value.value;
	if (typeof value?.text === "string") return value.text;
	return undefined;
}

/**
 * 为缺少唯一标识的元素增加内容指纹，避免槽位被替换后指向其他活动
 * @param value 区分当前元素的字段
 * @returns SHA-256 摘要的前 20 个十六进制字符
 */
function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}

/**
 * 读取模型工具参数，保留无法解析的文本
 * @param value 模型传入的 JSON 参数串
 */
function argumentsOf(value: unknown): any {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/**
 * 统一模型与工作台对同一工具的命名，如 `read_file` 和 `copilot_readFile`
 * @param value 模型工具名或工作台工具标识
 */
function toolName(value: unknown): string {
	// 搜索和目录枚举的模型名称与工作台卡片使用不同的词根
	if (value === "grep_search") return "findtextinfiles";
	if (value === "file_search") return "findfiles";
	if (value === "list_dir") return "listdirectory";
	return String(value ?? "").replace(/^copilot_/, "").replaceAll("_", "").toLowerCase();
}

/**
 * 读取工作台记录的 Unix 毫秒时间戳，忽略负数、非数字和超出日期范围的值
 * @param value 卡片或模型轮次中的时间字段
 */
function timestamp(value: unknown): number | undefined {
	const ms = count(value);
	return ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

/**
 * 提取工具卡片、终端和子代理结果，不将 isComplete 误作调用成功
 * @param entity 卡片对应的展示观察
 * @param part 最终响应片段
 */
function card(entity: Entity, part: RecordData): void {
	const data = record(part.toolSpecificData);
	const details = record(part.resultDetails);
	const confirmed = part.isConfirmed?.type;
	const exitCode = Number.isInteger(data.terminalCommandState?.exitCode) ? data.terminalCommandState.exitCode : undefined;
	const command = markdown(data.commandLine?.original ?? data.commandLine);
	const terminal = data.kind === "terminal" || part.toolId === "run_in_terminal";
	const delegate = data.kind === "subagent" || part.toolId === "runSubagent";

	// 优先展示实际命令或委派说明，普通卡片沿用工作台的调用提示
	entity.kind = terminal ? "command" : delegate ? "agent" : "tool";
	entity.title = command ?? markdown(data.description) ?? markdown(part.invocationMessage) ?? markdown(part.toolId) ?? "工具卡片";

	// 只保留卡片明确报告的时点，结束时间倒退时仍可定位开始时间
	entity.start = timestamp(part.startedAt);
	const end = timestamp(part.completedAt);
	if (end !== undefined && (entity.start === undefined || end >= entity.start)) entity.end = end;

	// 拒绝和取消优先于工具结果，缺少结果时只区分执行中与未知
	entity.outcome = confirmed === 0 || part.isConfirmed === false ? "denied" : confirmed === 5 ? "cancelled"
		: part.resultError || details.isError === true || exitCode !== undefined && exitCode !== 0 ? "failed"
		: exitCode === 0 || details.isError === false ? "success" : part.isComplete === false ? "pending" : "unknown";

	// 工具列沿用 SDK 的 toolName 字段，工作台原始标识仍保留在 toolId 中
	Object.assign(entity.attributes!, {
		toolId: part.toolId, toolName: part.toolId, toolCallId: part.toolCallId, subAgentInvocationId: part.subAgentInvocationId,
		confirmation: part.isConfirmed, complete: part.isComplete, error: part.resultError, command, exitCode,
		input: data.prompt ?? details.input ?? command,
		output: data.terminalCommandOutput?.text ?? data.result ?? details.output ?? part.resultError,
		truncated: data.terminalCommandOutput?.truncated, agentName: data.agentName, model: data.modelId ?? data.modelName,
	});
}

/**
 * 由最终响应生成一次展示，先登记全部卡片再关联交错的子代理工具
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param request 请求字段
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 * @returns 按工具调用标识归组的卡片，重复标识保留所有候选
 */
function response(trace: Trace, log: Replay, request: RecordData, row: number, turn: Entity): Candidates {
	const calls: Candidates = new Map();
	const parts: Entity[] = [];
	for (const [position, raw] of list(request.response).entries()) {
		// 工作台可将 Markdown 直接保存为带 value 的对象，省略外层 kind
		const part = record(raw);
		const category = part.kind ?? (markdown(raw) !== undefined ? "markdown" : "unknown");
		const id = turn.id + "/response/" + position + "/" + fingerprint([category, part.toolCallId ?? part.id ?? markdown(raw)]);
		const entity: Entity = {
			id, type: "observation", kind: "copilot." + category, title: String(category), actor: turn.actor,
			sequence: trace.entities.length, evidence: [],
			attributes: { requestId: request.requestId, responseIndex: position, responseKind: category, subAgentInvocationId: part.subAgentInvocationId },
		};
		switch (category) {
			case "toolInvocationSerialized":
				card(entity, part);
				index(calls, part.toolCallId, entity);
				if (entity.kind === "agent") {
					trace.actors.push({ id, name: markdown(entity.attributes?.agentName) ?? entity.title, role: "subagent" });
				}
				break;
			case "markdown":
			case "markdownContent":
				entity.type = "event";
				entity.kind = "message.assistant";
				entity.title = "Copilot";
				entity.text = markdown(raw) ?? markdown(part.content);
				break;
			case "undoStop":
				entity.title = "撤销边界";
				entity.attributes!.undoStopId = part.id;
				break;
			case "inlineReference":
			case "textEditGroup":
			case "notebookEditGroup":
				entity.attributes!.resource = part.uri ?? part.inlineReference;
				entity.attributes!.editGroups = list(part.edits).length;
				break;
			case "questionCarousel":
				entity.title = "提问";
				entity.attributes!.questions = list(part.questions).map(item => item?.title ?? item?.message);
				break;
		}

		// 只保存展示所需的字段，思考片段保留位置并标记遮盖
		entity.evidence = log.evidence(["requests", row, "response", position], {
			...entity.attributes, text: entity.text, startedAt: entity.start, completedAt: entity.end,
		});
		if (category === "thinking") entity.evidence[0]!.masked = true;
		trace.entities.push(entity);
		parts.push(entity);
	}

	// 子工具可能与主代理的工具交错，仅凭最近出现的代理不能确定归属
	const parents = new Map<string, string>();
	for (const entity of parts) {
		const parent = entity.attributes?.subAgentInvocationId;
		const agents = typeof parent === "string" ? calls.get(parent)?.filter(item => item.kind === "agent" && item !== entity) ?? [] : [];
		let owner = turn;

		// 仅接受唯一且不会成环的上级，无法确认时仍由原请求收纳
		let ancestor = agents.length === 1 ? agents[0]!.id : undefined;
		while (ancestor && ancestor !== entity.id) ancestor = parents.get(ancestor);
		if (ancestor === entity.id) {
			trace.diagnostics.push({ entity: entity.id, message: "子代理归属构成循环，停止展开", candidates: agents.map(item => item.id) });
		} else if (parent && agents.length === 1) {
			owner = agents[0]!;
			parents.set(entity.id, owner.id);
			entity.actor = owner.id;
			trace.relations.push({ from: owner.id, to: entity.id, kind: "delegates", confidence: "confirmed" });
		} else if (parent) {
			trace.diagnostics.push({ entity: entity.id, message: "子代理调用缺失或不唯一", candidates: agents.map(item => item.id) });
		}
		trace.relations.push({ from: owner.id, to: entity.id, kind: "contains", confidence: "confirmed" });
	}
	return calls;
}

/**
 * 对照模型调用与工作台卡片，保留每一项模型提议及原标识对应的返回值
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param metadata 当前请求的模型元数据
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 * @param cards 当前请求内全部卡片
 * @param rounds 会话内轮次候选，用于跨请求摘要
 */
function models(trace: Trace, log: Replay, metadata: RecordData, row: number, turn: Entity, cards: Candidates, rounds: Candidates): void {
	const root = ["requests", row, "result", "metadata"];
	const results = record(metadata.toolCallResults);
	const issued: Candidates = new Map();
	for (const [position, round] of list(metadata.toolCallRounds).entries()) {
		if (round !== record(round)) continue;
		const ref = [...root, "toolCallRounds", position];
		const id = turn.id + "/model/" + position + "/" + fingerprint([round.id, round.modelId]);

		// 轮次只记录一个时点，后续工具调用或下一轮的时间无法证明本轮耗时
		const roundTimestamp = timestamp(round.timestamp);
		const attrs = { roundId: round.id, model: round.modelId ?? turn.attributes?.model, output: markdown(round.response), roundTimestamp };
		const entity: Entity = { id, type: "span", kind: "model", title: "模型轮次 " + (position + 1), actor: turn.actor,
			start: roundTimestamp, sequence: trace.entities.length, attributes: attrs, evidence: log.evidence(ref, attrs) };
		trace.entities.push(entity);
		index(rounds, round.id, entity);
		trace.relations.push({ from: turn.id, to: id, kind: "contains", confidence: "confirmed" });

		// 先使用完整标识提取模型返回值，关联工作台卡片时才去掉形如 `__vscode-0` 的后缀
		for (const [i, call] of list(round.toolCalls).entries()) {
			if (call !== record(call)) continue;
			const full = typeof call.id === "string" ? call.id : "";
			const result = full && Object.hasOwn(results, full) ? results[full] : undefined;
			const input = argumentsOf(call.arguments);
			const output = list(result?.content).map(markdown).filter(Boolean).join("\n") || undefined;
			const info = { toolCallId: full, toolId: call.name, input, output, path: input?.filePath };
			const proposal: Entity = { id: id + "/call/" + i + "/" + fingerprint([full, call.name]), type: "event",
				kind: "copilot.toolCall", title: markdown(call.name) ?? "模型工具调用", attributes: info, actor: turn.actor,
				sequence: trace.entities.length, evidence: log.evidence([...ref, "toolCalls", i], info) };
			if (result) proposal.evidence.push(...log.evidence([...root, "toolCallResults", full], { output }));
			trace.entities.push(proposal);
			trace.relations.push({ from: id, to: proposal.id, kind: "contains", confidence: "confirmed" });
			index(issued, full.replace(/__vscode-\d+$/, ""), proposal);
		}
	}

	// 同一网页调用可能同时生成 Copilot 卡片和内部抓取卡片，只关联名称吻合的唯一候选
	for (const [key, proposals] of issued) {
		const candidates = cards.get(key) ?? [];
		for (const proposal of proposals) {
			const name = toolName(proposal.attributes?.toolId);
			const matched = candidates.filter(item => name && toolName(item.attributes?.toolId) === name);
			const target = matched[0];
			const command = record(proposal.attributes?.input).command;
			if (proposals.length === 1 && matched.length === 1 && target
				&& (!command || !target.attributes?.command || command === target.attributes.command)) {
				trace.relations.push({ from: target.id, to: proposal.id, kind: "observes", confidence: "inferred" });
				target.attributes!.input ??= proposal.attributes?.input;
				target.attributes!.output ??= proposal.attributes?.output;
				target.attributes!.path ??= proposal.attributes?.path;

				// 提议没有独立计时，标明复用的卡片，供时间轴和统计识别同一次工具执行
				if (target.start !== undefined || target.end !== undefined) {
					proposal.start = target.start;
					proposal.end = target.end;
					proposal.attributes!.timingSource = "toolInvocationSerialized";
					proposal.attributes!.timingEntity = target.id;

					// 开始与完成可能分两次写入，分别定位最终字段，避免复制整张卡片的输出
					const path = ["requests", row, "response", target.attributes!.responseIndex as number];
					for (const [field, time] of [["startedAt", target.start], ["completedAt", target.end]] as const) {
						if (time === undefined) continue;
						proposal.evidence.push({ ...log.evidence([...path, field], time)[0]!, label: "工具卡片计时 · " + field });
					}
				}
			} else {
				trace.diagnostics.push({ entity: proposal.id, message: candidates.length ? "候选卡片不唯一或记录冲突" : "未找到对应工具卡片",
					candidates: candidates.map(item => item.id) });
			}
		}
	}

	// 多份摘要可以指向同一轮次，保留各自的统计字段并省略摘要正文
	for (const [i, summary] of list(metadata.summaries).entries()) {
		if (!summary) continue;
		const { toolCallRoundId, source, outcome, summarizationMode, numRounds, usage } = summary;
		const attrs = { toolCallRoundId, source, outcome, summarizationMode, numRounds, usage };
		const id = turn.id + "/summary/" + i;
		trace.entities.push({ id, title: "上下文摘要", type: "event", kind: "compaction", actor: turn.actor, attributes: attrs,
			sequence: trace.entities.length, duration: count(summary.durationMs), evidence: log.evidence([...root, "summaries", i], attrs) });
		trace.relations.push({ from: turn.id, to: id, kind: "contains", confidence: "confirmed" });
		const targets = rounds.get(toolCallRoundId) ?? [];
		if (targets.length === 1) trace.relations.push({ from: id, to: targets[0]!.id, kind: "summarizes", confidence: "confirmed" });
		else trace.diagnostics.push({ entity: id, message: "摘要轮次缺失或不唯一", candidates: targets.map(item => item.id) });
	}
}

/**
 * 根据最终请求状态区分最近一次输入、累计输出和最近一次输出
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param request 已提交请求
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 */
function usage(trace: Trace, log: Replay, request: RecordData, row: number, turn: Entity): void {
	const totals = list(request.modelTotals);
	const metrics = [
		["promptTokens", "tokens.input", "inputTokens"],
		["completionTokens", "tokens.output", "outputTokens"],
		["lastCallCompletionTokens", "copilot.lastOutput", ""],
		["cachedTokens", "tokens.cached", "cachedTokens"],
	] as const;
	for (const [field, metric, aggregate] of metrics) {
		// 各模型均有读数时使用汇总值，否则保留请求自己的读数，避免重复计数
		const complete = aggregate && totals.length > 0 && totals.every(item => count(item?.[aggregate]) !== undefined);
		const value = complete ? totals.reduce((sum, item) => sum + item[aggregate], 0) : count(request[field]);
		if (value === undefined) continue;
		const source = complete ? "modelTotals" : field;
		trace.measurements.push({ metric, subject: turn.id, value, unit: "token",
			mode: complete || field === "completionTokens" ? "cumulative" : "gauge", scope: turn.id,
			evidence: log.evidence(["requests", row, source], request[source]) });
	}
}

/**
 * 从已还原状态生成交互、对话、上下文和模型活动
 * @param trace 待填充的追踪
 * @param log 唯一工作台快照
 */
export function conversation(trace: Trace, log: Replay): void {
	const rounds: Candidates = new Map();
	const actors = new Set<string>();
	for (const [row, request] of list(log.state?.requests).entries()) {
		// 保持原请求下标，跳过已删除或损坏的槽位
		if (request !== record(request)) {
			trace.diagnostics.push({ message: "请求槽位无有效对象", evidence: log.evidence(["requests", row]) });
			continue;
		}
		const actor = markdown(request.agent?.id) || "Copilot";
		if (!actors.has(actor)) {
			trace.actors.push({ id: actor, name: actor, role: "agent" });
			actors.add(actor);
		}

		// 同时保留工作台的响应状态、实际耗时和请求时间，避免用时间差覆盖独立读数
		const id = "request/" + row + "/" + fingerprint([request.requestId, request.timestamp, request.message?.text ?? request.message]);
		const { requestId, responseId, responseTimestamp, modelId, modeInfo, isSystemInitiated, modelState, timeSpentWaiting,
			promptTokens, completionTokens, lastCallCompletionTokens, promptTokenDetails, outputBuffer, copilotCredits, modelTotals } = request;
		const metadata = record(request.result?.metadata);
		const attrs = { requestId, responseId, responseTimestamp, model: modelId, mode: modeInfo?.kind, isSystemInitiated,
			state: modelState?.value, timeSpentWaiting, promptTokens, completionTokens, lastCallCompletionTokens, promptTokenDetails,
			outputBuffer, copilotCredits, modelTotals, latestModelCall: request.latestModelCall, usage: metadata.usage,
			metadataPromptTokens: count(metadata.promptTokens), metadataCompletionTokens: count(metadata.completionTokens),
			timings: request.result?.timings, error: request.result?.errorDetails };
		const statuses = ["pending", "success", "cancelled", "failed", "pending"] as const;
		const root = ["requests", row];
		const input = markdown(request.message) ?? list(request.message?.parts).map(markdown).join("");
		const turn: Entity = { id, type: "span", kind: "turn", actor, title: input.slice(0, 100) || "请求 " + (row + 1),
			start: count(request.timestamp), end: count(modelState?.completedAt), duration: count(request.elapsedMs),
			sequence: trace.entities.length, outcome: statuses[modelState?.value as number] ?? "unknown", attributes: attrs,
			evidence: log.evidence(root, attrs) };
		trace.entities.push(turn);

		// 系统发起的请求独立标注，避免统计为用户提问
		const user = id + "/user";
		trace.entities.push({ id: user, type: "event", kind: isSystemInitiated ? "message.system" : "message.user",
			title: isSystemInitiated ? "系统发起" : "用户", text: input, start: turn.start, sequence: trace.entities.length,
			evidence: log.evidence([...root, "message"], { text: input }) });
		trace.relations.push({ from: id, to: user, kind: "contains", confidence: "confirmed" });

		// 区分输入附件和响应引用，正文中不暴露隐含提示或大块文件数据
		for (const field of ["variables", "contentReferences"]) {
			const keys = field === "variables" ? ["variableData", field] : [field];
			const items = field === "variables" ? request.variableData?.variables : request.contentReferences;
			for (const [i, item] of list(items).entries()) {
				const child = id + "/" + field + "/" + i;
				const data = { type: item?.kind, name: item?.name, resource: item?.reference?.uri ?? item?.value?.uri ?? item?.value?.path };
				trace.entities.push({ id: child, type: "event", kind: "context", title: markdown(item?.name) ?? field, attributes: data,
					sequence: trace.entities.length, evidence: log.evidence([...root, ...keys, i], data) });
				trace.relations.push({ from: id, to: child, kind: "contains", confidence: "confirmed" });
			}
		}

		// 先还原最终展示的响应，再核对模型提议与用量
		const cards = response(trace, log, request, row, turn);
		models(trace, log, metadata, row, turn, cards, rounds);
		usage(trace, log, request, row, turn);
	}
}
