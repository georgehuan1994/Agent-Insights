import { createHash } from "node:crypto";
import type { IEntity, ITraceBatch } from "@agent-insights/sdk";
import { toolName, string } from "./activity.js";
import { localized, phrase } from "./translations.js";

/** 已通过来源和通知头核验的任务通知，关联键不保存正文、附件或输出地址 */
interface INotice {
	/** 本地后台任务或子代理标识，如 `agent123` */
	taskId: string;

	/** 原始工具调用标识，部分子代理交付通知仅含任务标识 */
	callId?: string;

	/** 通知明确报告的终态 */
	status: string;

	/** 输出位置的临时摘要，供缺失结构化回执的子流核对启动提示 */
	fileHash: string;
}

/** 已在同一执行流核对的后台调用和启动回执 */
interface ILaunch {
	/** 原始工具声明 */
	call: IEntity;

	/** 工具返回的启动提示，时间范围只覆盖工具派发 */
	result: IEntity;

	/** 经委派关系确认的子代理，后台命令没有此字段 */
	agent?: IEntity;
}

/** 任务通知暂存到各自的活动，待全部执行流完成配对后统一核验 */
const notices = new WeakMap<IEntity, INotice>();

/** 同一执行流下的唯一调用或任务，空值表示标识重复 */
type TIndex = Map<string, IEntity | null>;

const labels = new Map([["completed", "已完成"], ["failed", "失败"], ["killed", "已终止"], ["stopped", "已停止"]]);
const header = /^<task-notification>\r?\n<task-id>([\w-]{1,96})<\/task-id>\r?\n(?:<tool-use-id>([\w-]{1,160})<\/tool-use-id>\r?\n)?<output-file>([^<>\r\n]{1,4096})<\/output-file>\r?\n<status>(completed|failed|killed|stopped)<\/status>\r?\n<summary>/;

/**
 * 对本机任务输出位置进行临时比较，不生成文件资源或读取输出文件
 * @param value 启动提示或通知头中的输出地址
 */
function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * 只从工作台交付的会话任务通知中提取受限的标识和终态，忽略用户输入和转发内容
 * @param entity 已投影为排队附件或内部消息的活动
 * @param row 客户端原始交付记录
 */
export function rememberNotification(entity: IEntity, row: any) {
	const queued = row.type === "attachment";
	const item = queued ? row.attachment : row;
	if (item?.origin?.kind !== "task-notification" || item.origin.producer !== "session-task" || row.isMeta || item.isMeta) return;
	if (queued ? item.type !== "queued_command" || item.humanTurn || !string(item.source_uuid) || !string(item.delivery_id)
		: row.type !== "user" || row.turnOrigin !== "task_notification" || row.message?.role !== "user") return;

	// 严格核对外层完整消息和固定头部，内部摘要、转发片段及重复标签都不能提供第二套标识
	const text = string(queued ? item.prompt : row.message.content);
	if (!text || !/<\/task-notification>\s*$/.test(text)) return;
	const match = header.exec(text);
	if (!match || match[3]!.split(/[\\/]/).at(-1) !== match[1] + ".output") return;
	const tail = text.slice(match[0].length, text.lastIndexOf("</task-notification>"));
	if (!tail.includes("</summary>") || /<\/?(?:task-notification|task-id|tool-use-id|output-file|status)>/.test(tail)) return;
	notices.set(entity, { taskId: match[1]!, ...(match[2] && { callId: match[2] }), status: match[4]!, fileHash: digest(match[3]!) });
}

/**
 * 限制标识的作用域，避免主线与子流复用相同的调用或任务标识
 * @param item 调用、通知或状态快照
 * @param id 对应的调用或任务标识
 */
function key(item: IEntity, id: unknown) {
	return JSON.stringify([item.actor, id]);
}

/**
 * 登记唯一候选，同号的第二次写入不能覆盖先前已登记的候选
 * @param index 调用、任务、回执或委派索引
 * @param id 已限定范围的索引键
 * @param item 候选活动
 */
function unique(index: TIndex, id: string, item: IEntity) {
	index.set(id, index.has(id) ? null : item);
}

/**
 * 核实子代理流中省略结构化背景任务字段的 Bash 启动回执
 * @param launch 已唯一配对的声明和结果
 * @param notice 来自同一执行流的客户端通知
 */
function matchesTextReceipt(launch: ILaunch, notice: INotice): boolean {
	const { call, result } = launch;
	const output = string(result.attributes?.output);
	if (!output || result.attributes?.receipt || result.status !== "success" || !call.attributes?.uuid
		|| result.attributes?.assistant !== call.attributes.uuid) return false;

	// 只有命令启动信息、任务标识和完整输出地址同时吻合才接受，普通命令输出中的孤立标识无效
	const match = /^Command\b[^\r\n]{0,512}?\bbackground\b[^\r\n]{0,120}?\bID: ([\w-]{1,96})\)?\.? Output is being written to: ([^\r\n]{1,4096}?\.output)(?=[.\s(]|$)/i.exec(output);
	return !!match && match[1] === notice.taskId && digest(match[2]!) === notice.fileHash;
}

/**
 * 将核实后的任务终态记录在通知活动，并保留指向原调用和委派目标的独立关系
 * @param trace 本次主会话的追踪
 * @param event 工作台任务通知
 * @param notice 已与任务核对的通知头
 * @param launch 唯一的启动回执与调用
 */
function connect(trace: Required<ITraceBatch>, event: IEntity, notice: INotice, launch: ILaunch) {
	const { call, agent } = launch;
	const { taskId, callId, status } = notice;
	const attrs = event.attributes!;
	const subject = agent ? "子代理" : "后台命令";
	event.status = status === "completed" ? "success" : status === "failed" ? "failed" : "cancelled";
	const state = status === "completed" ? "completed" : status === "failed" ? "failed" : status === "killed" ? "terminated" : "stopped";
	event.annotations = [{ message: phrase(state) }, ...event.annotations ?? []];
	Object.assign(attrs, {
		taskId, ...(callId && { callId }), taskType: agent ? "local_agent" : "local_bash", taskStatus: status, callEntity: call.id,
		...localized("displayName", agent ? "subagentNotification" : "backgroundCommandNotification"),
		explanationKey: "taskNoticeSummary", explanationArgs: { subject: { key: agent ? "subagent" : "backgroundCommand" }, state: { key: state } },
		explanation: "已按任务标识核对原调用，通知报告" + subject + labels.get(status) + "，其中的用量不重复统计",
	});

	// 只在原始交付证据上追加通知头的公开字段，排队移除等额外证据保留各自的位置
	const ref = event.evidence[0]!;
	ref.raw = JSON.stringify({ ...JSON.parse(ref.raw ?? "{}"), taskId, callId, taskStatus: status });
	trace.relations.push({ from: { type: "entity", id: event.id }, to: { type: "entity", id: call.id },
		kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
	if (agent) trace.relations.push({ from: { type: "entity", id: event.id }, to: { type: "entity", id: agent.id },
		kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
}

/**
 * 保留启动回执和实际任务结果的区别，不用通知时间代替工具返回时刻
 * @param trace 本次主会话的追踪
 * @param launch 已验证的后台调用
 * @param events 同一后台任务的所有可信交付通知
 */
function finish(trace: Required<ITraceBatch>, launch: ILaunch, events: IEntity[]) {
	const { call, result, agent } = launch;
	const final = events.find(item => item.attributes?.callId) ?? events[0]!;
	const status = notices.get(final)!.status;
	if (events.some(item => notices.get(item)!.status !== status) || agent?.status === "cancelled" && final.status !== "cancelled") {
		trace.diagnostics.push({ evidence: [], entity: call.id, ...localized("message", "conflictingBackgroundTaskOutcomesAllNotifications"), candidates: events.map(item => item.id) });
		return;
	}

	// 同一任务可能再次交付不含调用标识的通知，优先选用标识完整的记录作为依据
	for (const item of agent ? [result, agent] : [result]) {
		const attrs = item.attributes!;
		attrs.notificationStatus = status;
		attrs.notificationEntity = final.id;
		item.evidence.push({ ...final.evidence[0]!, ...localized("label", "subsequentTaskNotification") });
	}
	const state = { key: status === "killed" ? "terminated" : status };
	if (agent) {
		if (final.status) agent.status = final.status;
		agent.attributes!.callEntity = call.id;
	}

	// 子流的纯文本 Bash 启动在通知核实后才成立，保留原始回执的证据和摘要
	if (!result.attributes!.backgroundTask) {
		result.attributes!.backgroundTask = true;
		const receipt = result.facts?.find(fact => fact.role === "receipt");
		if (receipt) receipt.stage = "accepted";
	}
	Object.assign(result.attributes!, localized("displayName", agent ? "subagentLaunchReceipt" : "backgroundCommandLaunchReceipt"));
	result.attributes!.explanation = "回执确认后台任务已启动，后续通知报告任务" + labels.get(status);
	Object.assign(result.attributes!, { explanationKey: "taskReceiptSummary", explanationArgs: { state } });
}

/**
 * 在全部工具与代理配对完成后核对本流的后台任务、状态快照和终态通知
 * @param trace 同一主会话下的所有已核验执行流
 */
export function linkNotifications(trace: Required<ITraceBatch>) {
	const calls: TIndex = new Map(), tasks: TIndex = new Map(), results: TIndex = new Map(), agents: TIndex = new Map();
	const byId = new Map(trace.entities.map(item => [item.id, item]));
	for (const item of trace.entities) {
		const attrs = item.attributes;
		if (item.kind === "tool" && string(attrs?.callId)) {
			unique(calls, key(item, attrs!.callId), item);
			const taskId = string(attrs?.backgroundTaskId ?? attrs?.agentId);
			if (taskId) unique(tasks, key(item, taskId), item);
		} else if (item.kind === "tool.result" && typeof attrs?.callEntity === "string") {
			unique(results, attrs.callEntity, item);
		}
	}
	for (const link of trace.relations) {
		const target = byId.get(link.to.id);
		if (link.kind === "contains" && target?.kind === "agent") unique(agents, link.from.id, target);
	}

	const matched = new Map<IEntity, IEntity[]>();
	for (const event of trace.entities) {
		const attrs = event.attributes;

		// 任务快照只描述当时的状态，运行中或完成快照都不代替最终交付的独立通知
		if (attrs?.attachmentType === "task_status" && attrs.taskType === "local_bash" && string(attrs.taskId)) {
			const call = tasks.get(key(event, attrs.taskId));
			if (call && toolName(call) === "Bash" && call.sequence < event.sequence) {
				attrs.callEntity = call.id;
				trace.relations.push({ from: { type: "entity", id: event.id }, to: { type: "entity", id: call.id },
					kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
			}
		}
		const notice = notices.get(event);
		if (!notice) continue;
		const task = tasks.get(key(event, notice.taskId));
		const call = notice.callId ? calls.get(key(event, notice.callId)) : task;
		if (!call || task === null || task && task !== call) continue;
		const result = results.get(call.id);
		if (!result || result.sequence >= event.sequence || result.actor !== event.actor) continue;

		// 代理通知须同时对应已确认的委派目标和异步启动回执，缺少工具标识时仅接受同一任务的唯一委派
		const agent = agents.get(call.id) ?? undefined;
		const launch = { call, result, ...(agent && { agent }) };
		if (toolName(call) === "Agent" || toolName(call) === "Task") {
			if (!agent || agent.id !== notice.taskId || task !== call || result.attributes?.status !== "async_launched"
					|| !result.attributes.backgroundTask) continue;
		} else if (toolName(call) === "Bash" && notice.callId) {
			const structured = call.attributes?.backgroundTaskId;
			if (structured ? structured !== notice.taskId || !result.attributes?.backgroundTask
				: byId.get(event.actor!)?.kind !== "agent" || !matchesTextReceipt(launch, notice)) continue;
		} else continue;

		connect(trace, event, notice, launch);
		const list = matched.get(call) ?? [];
		list.push(event);
		matched.set(call, list);
	}
	for (const [call, events] of matched) {
		const agent = agents.get(call.id);
		finish(trace, { call, result: results.get(call.id)!, ...(agent && { agent }) }, events);
	}

	// 只有启动回执的任务仍待确认，不能把日志结束时的等待标记解读为当前仍在运行
	for (const call of calls.values()) {
		if (!call || matched.has(call)) continue;
		const result = results.get(call.id);
		if (!result?.attributes?.backgroundTask) continue;
		Object.assign(result.attributes, localized("explanation", "backgroundLaunchConfirmedNoVerifiedCompletion"));
	}
}
