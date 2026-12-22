import type { IEntity, IEvidenceRef } from "@agent-insights/sdk";
import type { TTrace } from "./conversation.js";
import { resource } from "./edits.js";
import { list, record, type Replay } from "./replay.js";
import { visible } from "./sdk-display.js";

/**
 * 按写入位置生成会话状态记录，稍后由对话层与队列和请求活动按行号合并
 * @param log 已回放的操作日志，初始快照本身不能证明发生过改名或审阅
 */
export function historyEvents(log: Replay): IEntity[] {
	const events: IEntity[] = [];
	for (const { previousValue, currentValue, ref } of log.pendingEdits) {
		// 工作台保存的是是否仍有待处理编辑，不能从清除标记推断用户选择
		events.push({
			id: "hasPendingEdits/" + ref.line, type: "observation", kind: "copilot.hasPendingEdits", sequence: 0,
			title: "待处理编辑状态变化",
			attributes: {
				sourceType: "hasPendingEdits", track: "file", previousValue, currentValue,
				preview: currentValue ? "出现待处理编辑" : "已无待处理编辑",
				explanation: "工作台记录了待处理编辑标记的变化，标记消失不能说明修改已接受、已拒绝或已撤销",
			},
			evidence: [{ ...ref, projected: true, raw: JSON.stringify(currentValue) }],
		});
	}
	for (const { currentValue, ref } of log.titles) {
		// 对完整标题执行保护后再生成摘要，删除操作的指针只指向字段名
		const title = visible(currentValue);
		const masked = title !== currentValue || undefined;
		const value = ref.pointer === "/k/0" ? "customTitle" : title;
		events.push({
			id: "customTitle/" + ref.line, type: "observation", kind: "copilot.customTitle", sequence: 0,
			title: currentValue === undefined ? "清除会话标题" : "会话标题变更",
			attributes: { sourceType: "customTitle", track: "event", title, preview: title, masked,
				explanation: "工作台在这一行更新了会话标题，目录中的标题可能来自较新的索引" },
			evidence: [{ ...ref, projected: true, masked, raw: JSON.stringify(value) }],
		});
	}
	return events;
}

/**
 * 追加隶属于请求或模型轮次的观察，保留来源顺序且不借用上级时间
 * @param trace 当前会话追踪
 * @param owner 包含该观察的请求或模型轮次
 * @param suffix 相对上级的稳定标识，如 `editedFileEvents/0`
 * @param title 中文名称
 * @param attributes 经筛选的工作台字段和说明
 * @param evidence 原始写入及可见字段
 */
function append(trace: TTrace, owner: IEntity, suffix: string, title: string, attributes: Record<string, unknown>, evidence: IEvidenceRef[]) {
	const id = owner.id + "/" + suffix;
	trace.entities.push({
		id, type: "observation", kind: "copilot." + attributes.sourceType, sequence: trace.entities.length,
		title, attributes, evidence,
	});
	trace.relations.push({ from: owner.id, to: id, kind: "contains", confidence: "confirmed" });
}

/**
 * 记录请求附带的文件事件，事件编号与快照审阅状态属于不同字段
 * @param trace 当前会话追踪
 * @param log 已还原的工作台日志
 * @param row 请求在最终数组中的下标，从 0 开始
 * @param turn 携带这些事件的请求
 */
export function requestEvents(trace: TTrace, log: Replay, row: number, turn: IEntity): void {
	const events = list(log.state?.requests?.[row]?.editedFileEvents);
	for (const [i, raw] of events.entries()) {
		const event = record(raw);
		const path = resource(event.uri);
		const eventKind = Number.isSafeInteger(event.eventKind) ? event.eventKind : undefined;
		if (!path && eventKind === undefined) continue;

		// 只公开资源地址和事件编号，不将携带事件的请求视为执行修改的请求
		const attributes = {
			sourceType: "editedFileEvents", track: "file", requestId: turn.attributes?.requestId, path, eventKind,
			preview: [path, eventKind === undefined ? undefined : "事件编号 " + eventKind].filter(Boolean).join(" · "),
			explanation: "请求携带的文件事件，仅列出原始编号和地址。实际修改及审阅结果需分别核对编辑时间线和文件快照",
		};
		append(trace, turn, "editedFileEvents/" + i, "文件编辑事件", attributes,
			log.evidence(["requests", row, "editedFileEvents", i], { path, eventKind }));
	}
}

/**
 * 仅为明确报告重试的模型轮次保留一条观察，避免按次数虚构工具执行
 * @param trace 当前会话追踪
 * @param log 已还原的工作台日志
 * @param row 请求在最终数组中的下标，从 0 开始
 * @param position 模型轮次在该请求中的下标，从 0 开始
 * @param model 记录重试次数的模型轮次
 */
export function retryEvent(trace: TTrace, log: Replay, row: number, position: number, model: IEntity): void {
	const value = log.state?.requests?.[row]?.result?.metadata?.toolCallRounds?.[position]?.toolInputRetry;
	if (!Number.isSafeInteger(value) || value <= 0) return;
	const attributes = {
		sourceType: "toolInputRetry", track: "event", roundId: model.attributes?.roundId, toolInputRetry: value,
		preview: value + " 次", explanation: "模型轮次记录的工具输入重试次数，无法据此确认具体工具或执行结果",
	};
	append(trace, model, "toolInputRetry", "工具输入重试", attributes,
		log.evidence(["requests", row, "result", "metadata", "toolCallRounds", position, "toolInputRetry"], value));
}
