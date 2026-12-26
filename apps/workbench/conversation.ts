import { pluginField, pluginText, quantity, w } from "./messages.ts";
import { tr } from "../../packages/i18n/index.ts";
import { commandText, scriptText } from "./command-text.ts";
import { compactionReadings } from "./compaction-readings.ts";
import { receiptText } from "./receipt-text.ts";
import type { IRow } from "../../packages/engine/protocol.ts";
import { redactionMarker } from "../../packages/engine/redact.ts";
import { primaryPoint } from "./operation-members.ts";

/** 列表摘要和完整活动提供的标题字段，工具名仅在已核实的结果摘要中提供 */
type TActivityName = Pick<IRow, "title" | "attributes" | "titleMessage" | "kind" | "toolName" | "endpoints" | "units">;

/**
 * 只为提议端加上原计划标记，不改变同行观察和回执的来源
 * @param row 已核验的展示行
 */
function proposal(row: TActivityName) {
	const action = row.endpoints?.find(item => item.role !== "receipt" && item.role !== "effect");
	return (action ?? row.units?.[0])?.role === "proposal";
}

/**
 * 翻译插件提供的活动用途，保留配对和统计依赖的原始标题
 * @param row 已脱敏的活动摘要或完整活动
 */
function activityPurpose(row: TActivityName): string {
	const name = row.attributes?.displayName;
	if (typeof name !== "string" || !name.trim()) return row.kind === "command" && !row.titleMessage ? row.title : pluginText(row.title, row.titleMessage);

	// 先翻译工具用途，再由语言包决定结果标题的语序，后台启动有独立的回执标题
	const title = pluginField(name, row.attributes?.displayNameKey);
	if (row.kind === "tool.result" && !row.attributes?.backgroundTask)
		return tr("web.toolResultTitle", "{tool}结果", "{tool} result", { tool: title });
	if (proposal(row))
		return tr("web.toolProposalTitle", "提议{tool}", "Proposed: {tool}", { tool: title });
	return title;
}

/**
 * 为时间轴和关联列表等单列标题补上已核实的工具名称
 * @param row 已脱敏的活动摘要或完整活动
 */
export function activityTitle(row: TActivityName): string {
	const title = activityPurpose(row);
	const tool = typeof row.toolName === "string" && oneLine(row.toolName);
	return tool && tool !== title ? tool + " · " + title : title;
}

/**
 * 用已确认配对的调用作为异常标识，未关联的活动按各自标识保留
 * @param row 当前活动，无需依赖原生调用名或其顺序
 */
export function failureKey(row: IRow): string {
	const point = primaryPoint(row);
	if (point) return point.respondsTo ?? point.canonical;
	const owner = row.attributes?.callEntity;
	return typeof owner === "string" && owner ? owner : row.id;
}

/**
 * 同一次失败只产生一个跳转目标，保留全部命中活动供筛选和查看证据
 * @param rows 当前范围内按执行顺序排列的活动
 */
export function failuresIn(rows: IRow[]) {
	const matched: IRow[] = [];
	const targets = new Map<string, IRow>();
	for (const row of rows) {
		if (row.outcome !== "failed" && row.outcome !== "denied") continue;
		matched.push(row);

		// 仅命中回执时仍能跳转，调用本身可见时优先定位调用
		const key = failureKey(row);
		if (!targets.has(key) || key === row.id || primaryPoint(row)?.canonical === key) targets.set(key, row);
	}
	const count = targets.size;
	const label = count === matched.length ? quantity("issues", count) : quantity("issuesGrouped", count) + " · " + quantity("records", matched.length);
	return { matched, targets: [...targets.values()], count, label };
}

/** 两次发言之间可独立展开的一段执行记录 */
export interface IProcessGroup {
	/** 第一条活动的标识，仅用于保存展开状态 */
	id: string;

	/** 按执行归属排列的真实活动，包含派发给子代理的记录 */
	activities: IRow[];
}

/** 浏览事件时可核对的主线前文，发言只说明先后顺序 */
export interface IReadingContext {
	/** 经包含关系确认的主线轮次，只有会话记录时省略 */
	turn?: IRow;

	/** 本轮用户提问，缺少轮次时取同一来源此前的提问 */
	question?: IRow;

	/** 截至当前活动最近一次主线助手发言 */
	assistant?: IRow;

	/** 本次提问后最近一次明确标记的用户补充 */
	supplement?: IRow;
}

/** 对话顶部可能被固定摘要覆盖的正文或执行段 */
interface IReadingLine {
	/** 原消息或执行段内的真实活动标识 */
	id: string;

	/** 行首相对滚动区顶部的距离，单位为像素，负值表示已滚出一部分 */
	top: number;

	/** 主线消息标题底边相对滚动区顶部的距离，单位为像素，执行记录省略 */
	titleBottom?: number;
}

/** 当前快照的对话顺序与反向定位索引 */
export interface IConversation {
	/** 主线发言及其前后各段执行过程 */
	stream: (IRow | IProcessGroup)[];

	/** 按主线顺序排列的消息目录 */
	messages: IRow[];

	/** 活动 ID 对应的执行段，主线发言不在其中 */
	owner: Map<string, string>;

	/** 有确定派发归属的子代理活动，包含跨发言边界晚到的记录 */
	delegated: Set<string>;

	/** 按真实活动 ID 查找筛选前的主线前文，缺少依据时不登记 */
	context: Map<string, IReadingContext>;
}

/**
 * 计算对话跳转时需要留在目标上方的摘要行数，提问和补充共用一行
 * @param context 目标活动所属的主线前文
 * @param visible 目标活动标识，标题将在正文中显示时不再为它预留摘要
 */
export function readingRows(context: IReadingContext | undefined, visible: string) {
	const { question, supplement, assistant } = context ?? {};
	return Number(!!(question && question.id !== visible || supplement && supplement.id !== visible)) +
		Number(!!assistant && assistant.id !== visible);
}

/**
 * 从正文顶部推导对话摘要，下一条发言进入固定区域时让出对应位置
 * @param chat 筛选前建立的主线前文索引
 * @param lines 滚动区顶部两行高度内的可读内容，按显示顺序排列
 * @param height 每行固定摘要的高度，单位为像素
 */
export function pinnedMessages(chat: IConversation, lines: IReadingLine[], height: number): IReadingContext {
	const first = lines[0];
	if (!first) return {};
	let { question, supplement, assistant } = chat.context.get(first.id) ?? {};

	// 只核对自然位置已经滚到顶部的发言，不能沿用其他来源或轮次的旧摘要
	for (const line of lines) {
		const context = chat.context.get(line.id);
		if (line.top < height) {
			if (context?.question !== question) question = undefined;
			if (context?.supplement !== supplement) supplement = undefined;
		}
		if (line.top < height * (question || supplement ? 2 : 1) && context?.assistant !== assistant) assistant = undefined;
	}

	// 以原始标题底边为准，滚动方向和上一帧的固定高度都不参与判断
	const bottom = first.titleBottom ?? 0;
	if (question?.id === first.id && bottom > 0) question = undefined;
	if (supplement?.id === first.id && bottom > height * (Number(!!question) + Number(!!assistant))) supplement = undefined;
	if (assistant?.id === first.id && bottom > (question || supplement ? height : 0)) assistant = undefined;
	return { question, supplement, assistant };
}

/**
 * 识别用户和助手实际发言，排除宿主回放和子代理派发输入
 * @param row 已脱敏的活动摘要
 */
export function messageRole(row: IRow) {
	if (row.type === "observation" || row.message?.stage === "delegatedInput") return;
	if (row.message) return row.message.speaker === "user" || row.message.speaker === "assistant" ? row.message.speaker : undefined;
	if (row.kind === "message.user") return "user";
	if (row.kind === "message.assistant") return "assistant";
}

/**
 * 根据插件标记的发言阶段识别用户补充，旧记录沿用交付标记
 * @param row 已确认角色为用户的主线发言
 */
function isSupplement(row: IRow) {
	return row.message ? row.message.stage === "followUp" : !row.endpoints && row.attributes?.delivery === "steering";
}

/**
 * 按明确的来源标记说明发言阶段，缺失时保留角色
 * @param row 已确认属于主线的消息活动
 */
export function messageLabel(row: IRow): string {
	switch (messageRole(row)) {
		case "user":
			if (isSupplement(row)) return w("followUp");
			return row.attributes?.inputKind === "image" ? w("userImageInput") : w("user");
		case "assistant":
			if (row.message?.stage === "progress") return w("assistantProgress");
			if (row.message?.stage === "final") return w("assistantFinalAnswer");
			if (row.message?.stage === "turnEnd") return tr("web.assistantTurnEnd", "助手 · 轮次结束", "Assistant · Turn end");
			if (row.message || row.endpoints) return w("assistant");
			switch (row.attributes?.phase) {
				case "commentary": return w("assistantProgress");
				case "partial_answer": return w("assistantPartialAnswer");
				case "final_answer": return w("assistantFinalAnswer");
				default: return w("assistant");
			}
		default: return activityTitle(row);
	}
}

/**
 * 清理预览里的换行和方向控制符，正文和复制内容保持原样
 * @param text 来自活动摘要的可见文本
 */
export function oneLine(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
}

/**
 * 将操作目的与可区分的目标放在首行，路径和命令原文由两种列表分别换行展示
 * @param row 已脱敏的活动摘要，缺少结构化信息时保留原有活动标题
 */
export function activityHeading(row: IRow): string | undefined {
	// 主活动明确标出压缩和前后读数，只有可直接比较的实测占用才附带降幅
	if (row.kind === "compaction") {
		const { values, percent } = compactionReadings(row);
		const stage = row.attributes?.compactionStage;
		const point = stage === "started" ? w("tokenStart") : stage === "completed" ? w("tokenEnd") : undefined;
		return [w("tokenCompaction"), values || point, percent && "−" + percent].filter(Boolean).join(" · ");
	}

	const { path, pattern, glob, command, script } = row.activity ?? {};

	// 只为有静态命令步骤的脚本附加用途，其余脚本保留原生工具名
	if (script) return script.steps?.length ? scriptText(script.steps) : oneLine(activityTitle(row));
	if (command) {
		const action = commandText(command);
		const source = command.agent ? tr("web.agentDescription", "Agent 说明", "Agent description") : undefined;
		const planned = proposal(row) ? tr("web.commandProposal", "提议", "Proposed") : undefined;
		const note = command.inferredPurpose && tr("web.inferredProposalPurpose", "提议用途（推断关联）{purpose}",
			"Proposed purpose (inferred link) {purpose}", { purpose: command.inferredPurpose });
		// 部分识别时把 Agent 自述和提取的动作分开标记
		return [planned, command.steps.length ? action : undefined, source, command.description, note].filter(Boolean).join(" · ");
	}
	if (!path && !pattern && !glob) return;

	// 保留原始路径中的空格，在标题中仅使用末段区分相邻的文件
	const name = path?.split(/[\\/]/).filter(Boolean).at(-1);
	const target = [pattern, glob].filter(Boolean).join(" · ") || name;
	const label = activityPurpose(row);
	const a = row.attributes;
	const start = a?.offset ?? a?.startLine;
	const end = a?.endLine;
	const range = typeof start === "number" && typeof end === "number" && end >= start
		? tr("web.requestLines", "第 {start}–{end} 行", "lines {start}–{end}", { start, end })
		: typeof start === "number" ? tr("web.requestStart", "从第 {start} 行", "from line {start}", { start }) : undefined;
	const limit = typeof a?.limit === "number" ? tr("web.requestLimit", "最多 {limit} 行", "up to {limit} lines", { limit: a.limit }) : undefined;
	const action = target && !label.includes(target) ?
		tr("web.activityTarget", "{action} {target}", "{action} {target}", { action: label, target: oneLine(target) }) : label;
	return [action, range, limit].filter(Boolean).join(" · ");
}

/**
 * 分离协议原名、语义标题、可见预览和保护提示，供列表按可用宽度分别排版
 * @param row 只有短标量和脱敏文本预览的活动
 * @param chat 当前对话的归属索引，消息目录中仅有主线发言，可省略
 */
export function activityParts(row: IRow, chat?: IConversation) {
	const a = row.attributes;
	const role = messageRole(row);
	const child = !!role && chat?.delegated.has(row.id);

	// 配对结果与原调用共用工具名称，未确认的记录保留原始类别，兼容 Codex 工具的 protocol
	const protocol = row.toolName ?? a?.sourceType ?? (row.kind === "tool" ? a?.protocol : undefined);
	const source = typeof protocol === "string" ? oneLine(protocol) : "";
	let title = oneLine(row.toolName ? activityPurpose(row) : messageLabel(row));

	// 插件只给出保护提示时仍优先展示独立保存的可见正文
	const protectedPreview = a?.previewKey === "protectedContent";
	const value = protectedPreview ? row.text : receiptText(row) ?? a?.preview ?? a?.command ?? a?.path ?? row.text ?? a?.cwd;
	let preview = typeof value === "string" ? oneLine(value) : "";

	// 命令常同时用作标题和参数，保留更完整的那份文本，避免重复占用有限的列宽
	if (row.kind === "command" && !a?.displayName && a?.command && title && preview.startsWith(title)) title = w("runCommand");
	if (!role && title.includes(preview)) preview = "";

	// 遮盖标记不代表整条活动不可见，完整占位符只显示一次，其他内容照常保留
	let protection = "";
	if (preview === redactionMarker) {
		protection = w("redacted");
		preview = "";
	} else if (a?.masked === true && !a.stateDelta) {
		protection = protectedPreview && !preview ? w("protectedContent") : w("partlyRedacted");
	}
	return { source: source === title ? "" : source, title, role, child, preview, protection };
}

/**
 * 生成搜索、悬停提示和复制时使用的单行说明，保留原始活动标题供统计使用
 * @param row 已脱敏的活动摘要
 * @param chat 当前对话的归属索引，主线发言可省略
 */
export function activityLabel(row: IRow, chat?: IConversation): string {
	const { source, title, child, preview, protection } = activityParts(row, chat);
	const heading = activityHeading(row);
	const target = row.activity?.path ?? row.activity?.command?.preview ?? (row.activity?.script && oneLine(row.activity.script.preview));
	return [source, child && w("subagent"), heading ?? title, heading ? target : preview, protection].filter(Boolean).join(" · ");
}

/**
 * 选择能说明操作对象的简短标题，优先显示命令、文件和代理派发
 * @param rows 一个执行段中当前可见的活动
 */
export function processSummary(rows: IRow[]): string {
	const actions = new Set<string>();
	const agents = new Set<string>();
	const other = new Set<string>();
	for (const row of rows) {
		// 返回活动会沿用对应命令或代理的轨道，折叠摘要只统计一次调用
		const point = primaryPoint(row);
		if (row.auxiliaryKind || row.kind === "tool.result" || point?.role === "receipt" || point?.role === "effect") continue;
		const title = oneLine(activityTitle(row));
		const a = row.attributes;
		const heading = activityHeading(row);
		const body = row.activity?.command?.body ?? row.activity?.command?.preview ?? row.activity?.script?.preview;
		if (heading && body) actions.add(heading + " · " + oneLine(body));
		else if (heading) actions.add(heading);
		else if (row.kind === "command" || a?.track === "command") actions.add(oneLine(String(a?.command ?? a?.preview ?? title)));
		else if (row.kind === "file") actions.add(a?.path ? w("file") + oneLine(String(a.path)).split(/[\\/]/).at(-1) : title);
		else if (typeof a?.editCount === "number") {
			const file = typeof a?.resource === "string" ? oneLine(a.resource).split(/[\\/]/).at(-1) : undefined;
			actions.add([title, file, typeof a?.editCount === "number" ? quantity("edits", a.editCount) : undefined].filter(Boolean).join(" · "));
		}
		else if (row.kind === "agent" || a?.track === "agent") {
			if (agents.size < 2) agents.add(a?.activity === "started" ? w("delegateToSubagent") : title);
		} else if (row.kind === "tool" && (row.previewMessages || a?.preview || a?.displayName || point?.action)) {
			// 折叠后优先指出操作对象，展开时再展示调用协议
			const { preview } = activityParts(row);
			actions.add(preview ? title + " " + preview : title);
		} else if (other.size < 3 && !["session", "turn"].includes(row.kind)) {
			// 有明确用途的队列和状态记录按操作区分，保留上下文原有的分组名称
			const source = a?.sourceType;
			if (row.kind === "context" && !a?.displayName) other.add(typeof source === "string" && source !== "message" ? oneLine(source) : title);
			else {
				const preview = oneLine(receiptText(row) ?? (typeof a?.preview === "string" ? a.preview : ""));
				other.add(preview && !title.includes(preview) ? title + " · " + preview : title);
			}
		}
		if (actions.size >= 3) break;
	}

	// 优先在两项的宽度内同时交代主操作和代理派发，避免并列显示启动标记和子线程标题
	const names = [...actions];
	if (agents.size) names.splice(1, 0, ...Array.from(agents));
	if (!names.length) names.push(...other);
	if (!names.length) return rows.length ? oneLine(activityTitle(rows.at(-1)!)) : w("activity");
	return names.slice(0, 2).map(s => s.length > 48 ? s.slice(0, 47) + "…" : s).join("、") + (names.length > 2 ? w("andMore") : "");
}

/** 按已确认的包含关系继承的执行范围 */
interface IScope {
	/** 所属会话，缺少会话根节点时按执行者分隔无归属活动 */
	source?: string;

	/** 会话根活动，区分会话标识和同名的执行者 */
	session?: IRow;

	/** 当前轮次，来源未提供时省略 */
	turn?: IRow;

	/** 作为包含关系上级的提问，Copilot 的多个助手轮次可由同一提问发起 */
	question?: IRow;

	/** 最外层代理派发标识，主线活动省略 */
	agent?: string;
}

/**
 * 按来源中的记录顺序更新主线前文，同一段内的活动共享不可变的前文快照
 * @param row 当前主线活动或最外层代理派发
 * @param scope 已核实的活动范围
 * @param latest 每个轮次、提问或无轮次来源最近一次的前文
 * @returns 当前活动可展示的前文，无法确定时返回空值
 */
function readingContext(row: IRow, scope: IScope, latest: Map<IRow | string, IReadingContext>) {
	// 有轮次时按真实活动隔离交错记录，没有轮次时优先沿提问的包含关系查找
	const source = scope.session ?? scope.source;
	const key = scope.turn ?? scope.question ?? source;
	let context = key ? latest.get(key) : undefined;
	if (scope.turn && !context) {
		// 缺少轮次的旧发言不能跨过新的轮次边界
		if (source) latest.delete(source);
		context = { turn: scope.turn };
	}

	// Copilot 的多个轮次只共享已出现的上级提问，不沿用其他轮次的助手进度和补充
	if (scope.turn && scope.question && !context?.question && latest.has(scope.question)) {
		context = { ...context, question: scope.question };
	}

	// 补充和助手进度各自更新，Claude Code 同条输入中的图片块不覆盖已有文本提问
	const role = messageRole(row);
	if (role === "assistant") context = { ...context, assistant: row };
	else if (role === "user") {
		if (isSupplement(row)) context = { ...context, supplement: row };
		else if (!scope.turn) context = { question: row };
		else if (!context?.question || row.attributes?.inputKind !== "image") context = { turn: scope.turn, question: row };
	}

	// 无轮次时只让当前提问及其后续发言更新来源前文，旧提问下迟到的记录保留自己的范围
	if (!scope.turn && scope.question && source && context && (row === scope.question || latest.get(source)?.question === scope.question)) {
		latest.set(source, context);
	}
	if (key && context) latest.set(key, context);
	return context;
}

/**
 * 在筛选前划分对话，按已确认的派发归属收纳晚到的子代理活动
 * @param rows 按来源顺序排列的完整摘要
 * @param byId 当前快照中的活动索引
 * @param parent 已消除歧义和环的包含关系
 */
export function conversation(rows: IRow[], byId: Map<string, IRow>, parent: Map<string, string>): IConversation {
	const result: IConversation = { stream: [], messages: [], owner: new Map(), delegated: new Set(), context: new Map() };

	// 纯事件树无需建立对话索引，只有轮次没有发言时仍可提供实际轮次
	const hasMessages = rows.some(messageRole);
	if (!hasMessages && !rows.some(row => row.kind === "turn" && row.type !== "observation")) return result;

	// 父项可能晚于子项，按需向上找已知范围并缓存，避免深层调用反复遍历
	const scopes = new Map<string, IScope>();
	const children = new Map<string, IRow[]>();
	for (const row of rows) {
		const path: IRow[] = [];
		let current: IRow | undefined = row;
		while (current && !scopes.has(current.id)) {
			path.push(current);
			current = byId.get(parent.get(current.id) ?? "");
		}
		let scope: IScope = current ? scopes.get(current.id)! : { source: path.at(-1)?.actor };
		for (const part of path.reverse()) {
			if (part.kind === "session") scope = { source: part.id, session: part, agent: scope.agent };
			else if ((part.kind === "agent" || part.delegatedBy) && !scope.agent) {
				// 优先采用已确认的委派，缺少派发所在页时不把子流的消息认作主线
				const dispatch = byId.get(part.delegatedBy ?? parent.get(part.id) ?? "");
				scope = { ...scope, agent: dispatch && (part.delegatedBy || dispatch.kind === "tool") ? dispatch.id : part.id };
			}
			else if (part.kind === "turn") scope = { ...scope, turn: part };
			else if (!scope.turn && messageRole(part) === "user" && !isSupplement(part)) scope = { ...scope, question: part };
			scopes.set(part.id, scope);
		}
		if (hasMessages && scope.agent && scope.agent !== row.id) {
			result.delegated.add(row.id);
			if (!children.has(scope.agent)) children.set(scope.agent, []);
			children.get(scope.agent)!.push(row);
		}
	}

	// 主线发言和轮次切换均截断执行段，筛选不能把不相邻的活动合并
	let block: IProcessGroup | undefined;
	let previous: IScope | undefined;
	const latest = new Map<IRow | string, IReadingContext>();
	for (const row of rows) {
		const scope = scopes.get(row.id)!;
		if (scope.agent && scope.agent !== row.id) continue;

		// 宿主观察轮次没有主线发言，不能冒充原生对话
		const context = scope.turn?.type === "observation" ? undefined : readingContext(row, scope, latest);
		if (context) result.context.set(row.id, context);
		if (!hasMessages) continue;

		if (messageRole(row)) {
			result.stream.push(row);
			result.messages.push(row);
			block = undefined;
		} else {
			if (!block || previous?.source !== scope.source || scope.turn !== previous?.turn && previous?.turn !== undefined) {
				block = { id: row.id, activities: [] };
				result.stream.push(block);
			}
			block.activities.push(row);
			result.owner.set(row.id, block.id);

			// 子代理沿用派发时的主线前文，即使回复晚于下一轮也不会更新主线
			for (const child of children.get(row.id) ?? []) {
				block.activities.push(child);
				result.owner.set(child.id, block.id);
				if (context) result.context.set(child.id, context);
			}
		}
		previous = scope;
	}
	return result;
}

/**
 * 沿原有分段展开当前命中的活动，筛选外的定位目标只在原位置临时展示
 * @param chat 当前快照的主线和归属索引
 * @param expanded 各执行段的展开状态，未登记时默认收起
 * @param hits 查询、时钟区间和异常筛选的交集，未限制时省略
 * @param show 即使不在筛选结果中也要显示的目标
 */
export function visibleLines(chat: IConversation, expanded: ReadonlyMap<string, boolean>, hits?: ReadonlySet<string>, show?: string) {
	const items: IConversation["stream"] = [];
	for (const entry of chat.stream) {
		if (!("activities" in entry)) {
			if (!hits || hits.has(entry.id) || entry.id === show) items.push(entry);
			continue;
		}
		const activities = hits ? entry.activities.filter(row => hits.has(row.id) || row.id === show) : entry.activities;
		if (!activities.length) continue;
		items.push(hits ? { id: entry.id, activities } : entry);

		// 长会话可能在相邻发言之间积累数万条记录，逐项追加以免超过调用参数上限
		if (expanded.get(entry.id)) for (const row of activities) items.push(row);
	}
	return items;
}
