import type { IEntity, IEntryPoint, TFactOf } from "@agent-insights/sdk";
import { action, serialized } from "./actions.js";
import { attach, connect, identity, instant, result, type TTrace } from "./facts.js";
import { list } from "./replay.js";
import { sdkFacts } from "./sdk-facts.js";
import { visible } from "./sdk-display.js";

/**
 * 用已核实的归属关系找到实际轮次，工作台下标只用于恢复轮次，不用来配对调用
 * @param batch 已完成协议配对的标准活动
 * @param entry 目录中实际打开的会话
 * @param sdk 是否为 CLI 或 SDK 事件流
 */
function scopes(batch: TTrace, entry: IEntryPoint, sdk: boolean) {
	const owners = new Map(batch.relations.filter(edge => edge.kind === "contains" && edge.confidence === "confirmed").map(edge => [edge.to.id, edge.from.id]));
	const turns = new Map(batch.entities.filter(row => row.kind === "turn").map(row => [row.id, row]));
	const last = new Map<string, IEntity>();
	let segment = entry.id;
	for (const row of batch.entities) {
		const attrs = row.attributes ?? {};
		const type = attrs.responseKind ?? attrs.sourceType;
		if (type === "session.resume" && !attrs.continuePendingWork && !attrs.sessionWasActive) segment = JSON.stringify([entry.id, row.id]);

		// 提议直接归属模型轮次，卡片可嵌套在委派之下，两者都回到同一请求核对
		let owner: string | undefined = row.id;
		while (owner && !turns.has(owner)) owner = owners.get(owner);
		const turn = owner && turns.get(owner);
		const delegate = visible(attrs.subAgentInvocationId);
		const stream = sdk ? attrs.agentId ? "agent:" + attrs.agentId : attrs.parentToolCallId ? "call:" + attrs.parentToolCallId : "copilot"
			: delegate ? JSON.stringify([owner, delegate]) : turn && turn.actor || row.actor || entry.id;
		row.scope = { stream, segment, history: attrs.active === false ? "superseded" : "current", turn: owner };

		// 不根据每个流最后出现的文本推定最终答复，已闭合的轮次才有结束发言
		if (row.kind === "message.user") {
			row.message = { speaker: "user", stage: attrs.delivery === "steering" ? "followUp"
				: sdk && stream !== "copilot" ? "delegatedInput" : "input" };
		} else if (row.kind === "message.system") {
			row.message = { speaker: "system", stage: "input" };
		} else if (row.kind === "message.assistant") {
			const progress = list(attrs.toolRequests).length > 0;
			row.message = { speaker: "assistant", stage: progress ? "progress" : "unknown" };
		}
		if (turn && !delegate && (!sdk || stream === turn.actor) && (row.kind === "message.assistant" || attrs.responseKind === "toolInvocationSerialized"
			|| type === "tool.execution_start" || list(attrs.toolRequests).length > 0)) {
			const previous = last.get(turn.id);
			if (previous?.message) previous.message.stage = "progress";
			last.set(turn.id, row);
		}

		// 用协议字段分类，保留原始端点供辅助记录展开与反向定位
		if (row.kind === "copilot.editBoundary" || type === "undoStop" || type === "checkpoints" || type === "session.resume") row.auxiliary = "boundary";
		else if (row.kind === "copilot.messageFragment" || type === "inlineReference") row.auxiliary = "fragment";
		else if (row.kind === "copilot.record" || row.kind === "copilot.index" || type === "assistant.usage"
			|| type === "session.start" || type === "session.model_change" || type === "modelState" || type === "pendingRequests"
			|| type === "initialFileContents" || type === "recentSnapshot" || type === "fileBaselines") row.auxiliary = "metadata";
	}
	for (const [id, row] of last) {
		if (turns.get(id)?.status === "success" && row.message?.stage === "unknown") row.message.stage = "turnEnd";
	}
}

/**
 * 将 VS Code 的模型提议、模型回执和宿主卡片分别映射到原始端点
 * @param batch 带物理证据的待发布记录
 */
function localFacts(batch: TTrace) {
	const proposals = new Map<string, string>();
	const cards = new Map<string, string>();
	// VS Code 保存请求级累计值或最近一次读数，与 SDK 以 API 调用去重的增量指标隔离
	for (const reading of batch.measurements) {
		if (!reading.metric.startsWith("tokens.")) continue;
		const prefix = reading.mode === "gauge" ? "copilot.last." : "copilot.turn.";
		reading.metric = prefix + reading.metric.slice("tokens.".length);
	}
	for (const row of batch.entities) {
		const attrs = row.attributes ?? {};
		const indexes = row.evidence.map((_, n) => n);
		if (row.kind === "copilot.toolCall" || row.kind === "copilot.modelResult") {
			// 回执可为空。使用解码时记录的证据分界，不能按输出是否为真判定有无回执
			const boundary = row.kind === "copilot.modelResult" ? 0 : Number(attrs.modelResultFrom ?? indexes.length);
			const key = identity(row, "copilot.vscode.call", attrs.toolCallId);
			if (row.kind === "copilot.toolCall") {
				// 重复的完整调用键只能定位一组候选，保留原值、缩小作用域，防止同参数提议被宿主去重
				if (key && attrs.modelCallSlot) key.scope = JSON.stringify([key.scope, attrs.modelCallSlot]);
				const id = attach(row, { role: "proposal", identity: key, evidence: indexes.slice(0, boundary), action: action(attrs),
					modelResponse: attrs.modelResultsAvailable ? "observable" : "unknown" });
				proposals.set(row.id, id);
			}
			if (boundary < indexes.length) {
				const receipt = attach(row, { role: "receipt", identity: key, evidence: indexes.slice(boundary), channel: "model",
					stage: "completed", finalForRequest: true, result: { output: serialized(attrs.output),
						outcome: attrs.modelError === true ? "failed" : attrs.modelError === false ? "success" : "unknown" } });
				const proposal = proposals.get(row.id);
				if (proposal) connect(batch, "respondsTo", receipt, proposal, "metadata.toolCallResults[toolCall.id]");
			}
		} else if (attrs.responseKind === "toolInvocationSerialized") {
			// 终端状态的 Unix 时间与毫秒耗时独立于卡片起止。重复卡片保留各自槽位，不按短调用键合并
			const value = attrs.terminalDuration;
			const at = attrs.terminalTimestamp;
			const key = identity(row, "copilot.vscode.card", attrs.toolCallId);
			if (key) key.scope = JSON.stringify([key.scope, attrs.responseIndex]);
			const card = attach(row, { role: "observation", observer: "vscode", evidence: indexes, action: action(attrs, true),
				identity: key,
				progress: attrs.complete === true ? "complete" : attrs.complete === false ? "pending" : "unknown",
				result: result(row, serialized(attrs.output)), at: typeof at === "number" ? instant(at) : undefined,
				reported: typeof value === "number" ? [{ value, ms: value, unit: "ms", source: "terminalCommandState.duration" }] : undefined });
			cards.set(row.id, card);
		}
	}

	// 只消费已在请求内核验名称、参数和唯一性的候选边。跨请求续接仍然是推断
	for (const edge of batch.relations) {
		const card = cards.get(edge.from.id);
		const proposal = proposals.get(edge.to.id);
		if (edge.kind === "plugin.copilot.record.observes" && card && proposal) connect(batch, "observes", card, proposal, "toolCallId+toolId", true);
	}
}

/** 可由编辑协议直接核实的文件效果，未知操作只保留原始修订 */
const changes = new Map<string, TFactOf<"effect">["change"]>([
	["edit", "modify"], ["modify", "modify"], ["textEdit", "modify"], ["notebookEdit", "modify"],
	["create", "create"], ["delete", "delete"], ["rename", "move"],
]);

/**
 * 区分版本、快照和真正的编辑，只有 SDK 明确给出工具执行归属
 * @param batch 当前已登记工具事实的产品批次
 * @param sdk 是否为 CLI 或 SDK 日志
 */
function files(batch: TTrace, sdk: boolean) {
	const rows = new Map(batch.entities.map(row => [row.id, row]));
	for (const revision of batch.revisions) {
		const row = rows.get(revision.entity)!;
		const attrs = row.attributes ?? {};
		const type = attrs.sourceType;
		if (type === "initialFileContents" || type === "fileBaselines" || type === "recentSnapshot") {
			revision.kind = type === "recentSnapshot" ? "snapshot" : "baseline";
			continue;
		}

		// SDK 数组可能含无路径条目，按证据指针取原始下标，不能借用修订列表的位置
		const index = Number(revision.evidence?.[0]?.pointer?.split("/").at(-1));
		const edit = list(attrs.fileEdits)[index];
		const change = changes.get(sdk ? edit?.kind ?? edit?.type : type);
		if (!change || change === "move" && !attrs.previousArtifact) continue;
		const execution = row.facts?.find(fact => fact.role === "execution");
		const effect = attach(row, { role: "effect", change, artifact: revision.artifact, previousArtifact: visible(attrs.previousArtifact),
			evidence: [sdk ? row.evidence.length - 1 : 0] });
		connect(batch, "materializes", effect, revision.id, sdk ? "data.fileEdits" : "timeline.operations");
		if (execution) connect(batch, "produces", execution.id, effect, "data.fileEdits");
	}
}

/**
 * 两种来源确认轮次和协议配对后，将事实附到原活动上
 * @param batch 本次打开的标准活动
 * @param entry 已核实的会话入口
 * @param sdk 是否使用 CLI 事件日志
 */
export function semantics(batch: TTrace, entry: IEntryPoint, sdk: boolean) {
	scopes(batch, entry, sdk);
	if (sdk) sdkFacts(batch);
	else localFacts(batch);
	files(batch, sdk);

	// 只把无提议、无请求且结果唯一的摘要归入结果
	for (const row of batch.entities) {
		if (!row.annotations?.length || !row.facts) continue;
		const results = row.facts.flatMap(f => "result" in f && f.result ? [f.result] : []);
		if (results.length === 1 && !row.facts.some(f => f.role === "invocation" || f.role === "proposal")) {
			results[0]!.summaries ??= row.annotations;
			delete row.annotations;
		}
	}
}
