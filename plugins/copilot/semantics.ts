import type { IEntity, IEntryPoint } from "@agent-insights/sdk";
import { action, serialized } from "./actions.js";
import { displayFields, attach, connect, identity, result, fileEffect, type TTrace } from "./facts.js";
import { list } from "./replay.js";
import { describeTool } from "./local-tools.js";
import { visible } from "./sdk-display.js";

/**
 * 按已确认的包含关系确定轮次与发言阶段，恢复分段由各格式在读取时写入
 * @param batch 已核实包含关系的会话活动
 */
export function messages(batch: TTrace) {
	const owners = new Map(batch.relations.filter(edge => edge.kind === "contains" && edge.confidence === "confirmed").map(edge => [edge.to.id, edge.from.id]));
	const turns = new Map(batch.entities.filter(row => row.kind === "turn").map(row => [row.id, row]));
	const last = new Map<string, IEntity>();
	for (const row of batch.entities) {
		const attrs = row.attributes ?? {};
		const type = attrs.responseKind ?? attrs.sourceType;

		let owner: string | undefined = row.id;
		while (owner && !turns.has(owner)) owner = owners.get(owner);
		const turn = owner ? turns.get(owner) : undefined;
		if (owner) row.scope.turn = owner;
		if (row.kind === "message.user") {
			row.message = { speaker: "user", stage: attrs.delivery === "steering" ? "followUp"
				: row.message?.stage ?? "input" };
		} else if (row.kind === "message.system") {
			row.message = { speaker: "system", stage: "input" };
		} else if (row.kind === "message.assistant") {
			const progress = list(attrs.toolRequests).length > 0;
			row.message = { speaker: "assistant", stage: progress ? "progress" : "unknown" };
		}
		if (turn && row.scope.stream === turn.actor && (row.kind === "message.assistant" || attrs.responseKind === "toolInvocationSerialized"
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
				const id = attach(row, { role: "proposal", ...(key && { identity: key }), evidence: indexes.slice(0, boundary), action: action(attrs),
					modelResponse: attrs.modelResultsAvailable ? "observable" : "unknown" });
				proposals.set(row.id, id);
			}
			if (boundary < indexes.length) {
				const output = serialized(attrs.output);
				const receipt = attach(row, { role: "receipt", ...(key && { identity: key }), evidence: indexes.slice(boundary), channel: "model",
					stage: "completed", finalForRequest: true, result: { ...(output !== undefined && { output }),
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
			const preview = describeTool(attrs, false, row.label && "raw" in row.label ? row.label.raw : "");
			displayFields(attrs);
			const status = result(row, serialized(attrs.output));
			if (preview?.length) status.summaries = preview.map(message => ({ message }));
			const card = attach(row, { role: "observation", observer: "vscode", evidence: indexes, action: action(attrs, true),
				...(key && { identity: key }),
				progress: attrs.complete === true ? "complete" : attrs.complete === false ? "pending" : "unknown",
				result: status, ...(typeof at === "number" && { at: { clock: "unix", ms: at } }),
				...(typeof value === "number" && { reported: [{ value, ms: value, unit: "ms", source: "terminalCommandState.duration" }] }) });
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

/**
 * 按请求槽位划分 VS Code 快照，回退只影响该活动的历史范围
 * @param batch 已完成本地卡片配对与文件回放的快照
 * @param entry 选定的工作台会话
 */
export function localSemantics(batch: TTrace, entry: IEntryPoint) {
	const rows = new Map(batch.entities.map(row => [row.id, row]));
	for (const row of batch.entities) {
		const delegate = visible(row.attributes?.subAgentInvocationId);
		const turn = row.scope.turn;
		const stream = delegate ? JSON.stringify([turn, delegate]) : (turn && rows.get(turn)?.actor) || row.actor || entry.id;
		row.scope = { stream, segment: entry.id, history: row.attributes?.active === false ? "superseded" : "current" };
	}
	messages(batch);
	localFacts(batch);

	// 本地编辑来源于时间线，不把宿主卡片当作执行依据
	for (const revision of batch.revisions) {
		const row = rows.get(revision.entity)!;
		const attrs = row.attributes ?? {};
		const type = attrs.sourceType;
		if (type === "initialFileContents" || type === "fileBaselines" || type === "recentSnapshot") {
			revision.kind = type === "recentSnapshot" ? "snapshot" : "baseline";
			continue;
		}
		fileEffect(batch, row, revision, type, 0, "timeline.operations");
	}
}
