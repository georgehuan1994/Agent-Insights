import type { Row } from "../../packages/engine/protocol.ts";

/** 两次发言之间可独立展开的一段执行记录 */
export interface ProcessGroup {
	/** 第一条活动的标识，仅用于保存展开状态 */
	id: string;

	/** 按执行归属排列的真实活动，包含派发给子代理的记录 */
	activities: Row[];
}

/** 当前快照的对话顺序与反向定位索引 */
export interface Conversation {
	/** 主线发言及其前后各段执行过程 */
	stream: (Row | ProcessGroup)[];

	/** 按主线顺序排列的消息目录 */
	messages: Row[];

	/** 活动 ID 对应的执行段，主线发言不在其中 */
	owner: Map<string, string>;

	/** 有确定派发归属的子代理活动，包含跨发言边界晚到的记录 */
	delegated: Set<string>;
}

/**
 * 识别用户和助手实际发言，排除宿主回放和子代理派发输入
 * @param row 已脱敏的活动摘要
 */
export function messageRole(row: Row) {
	if (row.type==="observation" || row.title==="派发输入") return;
	if (row.kind==="message.user") return "user";
	if (row.kind==="message.assistant") return "assistant";
}

/**
 * 按明确的来源标记说明发言阶段，缺失时保留角色
 * @param row 消息活动，Codex 的回复阶段取自属性而非宿主观察阶段
 */
export function messageLabel(row: Row): string {
	switch (messageRole(row)) {
		case "user":
			if (row.attributes?.delivery==="steering" || row.title==="用户补充") return "用户补充";
			return row.title==="图片输入" ? "用户 · 图片输入" : "用户";
		case "assistant":
			switch (row.attributes?.phase) {
				case "commentary": return "助手 · 进度";
				case "partial_answer": return "助手 · 阶段答复";
				case "final_answer": return "助手 · 最终答复";
				default: return "助手";
			}
		default: return row.title;
	}
}

/**
 * 清理预览里的换行和方向控制符，正文和复制内容保持原样
 * @param text 来自活动摘要的可见文本
 */
export function oneLine(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g," ").trim();
}

/**
 * 分离协议原名、语义标题、可见预览和保护提示，供列表按可用宽度分别排版
 * @param row 只有短标量和脱敏文本预览的活动
 * @param chat 当前对话的归属索引，消息目录中仅有主线发言，可省略
 */
export function activityParts(row: Row, chat?: Conversation) {
	const a = row.attributes;
	const role = messageRole(row);
	const child = !!role && chat?.delegated.has(row.id);

	// Codex 工具调用将函数调用类型保存在 protocol，其余上下文使用原始记录类别
	const protocol = a?.sourceType ?? (row.kind==="tool" ? a?.protocol : undefined);
	const source = typeof protocol==="string" ? oneLine(protocol) : "";
	let title = oneLine(messageLabel(row));
	const value = a?.preview ?? a?.command ?? a?.path ?? row.text ?? a?.cwd;
	let preview = typeof value==="string" ? oneLine(value) : "";

	// 命令常同时用作标题和参数，保留更完整的那份文本，避免重复占用有限的列宽
	if (row.kind==="command" && a?.command && title && preview.startsWith(title)) title = "命令执行";
	if (!role && title.includes(preview)) preview = "";

	// 环境状态只在详情说明字段遮盖范围，列表为可核对的变更摘要留出空间
	let protection = "";
	if (a?.masked===true && source!=="world_state") {
		protection = row.text ? "已遮盖" : "正文受保护";
		if (preview==="正文受保护" || preview==="内容受保护" || preview==="〔内容已遮盖〕") {
			protection = preview==="〔内容已遮盖〕" ? "已遮盖" : preview;
			preview = "";
		}
	}
	return {source:source===title ? "" : source, title, role, child, preview, protection};
}

/**
 * 生成搜索、悬停提示和复制时使用的单行说明，保留原始活动标题供统计使用
 * @param row 已脱敏的活动摘要
 * @param chat 当前对话的归属索引，主线发言可省略
 */
export function activityLabel(row: Row, chat?: Conversation): string {
	const {source,title,child,preview,protection} = activityParts(row,chat);
	return [source,child && "子代理",title,preview,protection].filter(Boolean).join(" · ");
}

/**
 * 选择能说明操作对象的简短标题，优先显示命令、文件和代理派发
 * @param rows 一个执行段中当前可见的活动
 */
export function processSummary(rows: Row[]): string {
	const actions = new Set<string>();
	const agents = new Set<string>();
	const other = new Set<string>();
	for (const row of rows) {
		const title = oneLine(row.title);
		const a = row.attributes;
		if (row.kind==="command") actions.add(oneLine(String(a?.command ?? title)));
		else if (row.kind==="file") actions.add(a?.path ? "文件 · "+oneLine(String(a.path)).split(/[\\/]/).at(-1) : title);
		else if (row.kind==="tool" && (a?.preview || !/^(exec|exec_command|工具调用)$/.test(title))) {
			// 折叠后优先指出操作对象，展开时再展示调用协议
			const {preview} = activityParts(row);
			actions.add(preview ? title+" "+preview : title);
		} else if (row.kind==="agent" && agents.size<2) agents.add(a?.activity==="started" ? "派发子代理" : title);
		else if (other.size<3 && !["session","turn","tool.result"].includes(row.kind)) {
			// 上下文仅在有独立协议名时使用原名，普通 message 仍按用途区分
			const source = a?.sourceType;
			other.add(row.kind==="context" && typeof source==="string" && source!=="message" ? oneLine(source) : title);
		}
		if (actions.size>=3) break;
	}

	// 优先在两项的宽度内同时交代主操作和代理派发，避免并列显示启动标记和子线程标题
	const names = [...actions];
	if (agents.size) names.splice(1,0, ...Array.from(agents));
	if (!names.length) names.push(...other);
	return names.length ? names.slice(0,2).map(s=>s.length>48?s.slice(0,47)+"…":s).join("、")+(names.length>2?" 等":"") :
		oneLine(rows.at(-1)?.title ?? "执行过程");
}

/** 按已确认的包含关系继承的执行范围 */
interface Scope {
	/** 所属会话，缺少会话根节点时按执行者分隔无归属活动 */
	source?: string;

	/** 当前轮次标识，来源未提供时省略 */
	turn?: string;

	/** 最外层代理派发标识，主线活动省略 */
	agent?: string;
}

/**
 * 在筛选前划分对话，按已确认的派发归属收纳晚到的子代理活动
 * @param rows 按来源顺序排列的完整摘要
 * @param byId 当前快照中的活动索引
 * @param parent 已消除歧义和环的包含关系
 */
export function conversation(rows: Row[], byId: Map<string, Row>, parent: Map<string, string>): Conversation {
	const result: Conversation = {stream:[], messages:[], owner:new Map(), delegated:new Set()};
	if (!rows.some(messageRole)) return result;

	// 父项可能晚于子项，按需向上找已知范围并缓存，避免深层调用反复遍历
	const scopes = new Map<string, Scope>();
	const children = new Map<string, Row[]>();
	for (const row of rows) {
		const path: Row[] = [];
		let current: Row | undefined = row;
		while (current && !scopes.has(current.id)) {
			path.push(current);
			current = byId.get(parent.get(current.id) ?? "");
		}
		let scope: Scope = current ? scopes.get(current.id)! : {source:path.at(-1)?.actor};
		for (const part of path.reverse()) {
			if (part.kind==="session") scope = {...scope,source:part.id};
			else if (part.kind==="agent" && !scope.agent) scope = {...scope,agent:part.id};
			else if (part.kind==="turn") scope = {...scope,turn:part.id};
			scopes.set(part.id,scope);
		}
		if (scope.agent && scope.agent!==row.id) {
			result.delegated.add(row.id);
			if (!children.has(scope.agent)) children.set(scope.agent,[]);
			children.get(scope.agent)!.push(row);
		}
	}

	// 主线发言和轮次切换均截断执行段，筛选不能把不相邻的活动合并
	let block: ProcessGroup | undefined;
	let previous: Scope | undefined;
	for (const row of rows) {
		const scope = scopes.get(row.id)!;
		if (scope.agent && scope.agent!==row.id) continue;
		if (messageRole(row)) {
			result.stream.push(row);
			result.messages.push(row);
			block = undefined;
		} else {
			if (!block || previous?.source!==scope.source || scope.turn!==previous?.turn && previous?.turn!==undefined) {
				block = {id:row.id,activities:[]};
				result.stream.push(block);
			}
			block.activities.push(row);
			result.owner.set(row.id,block.id);
			for (const child of children.get(row.id) ?? []) {
				block.activities.push(child);
				result.owner.set(child.id,block.id);
			}
		}
		previous = scope;
	}
	return result;
}

/**
 * 沿原有分段展开当前命中的活动，筛选外的定位目标只在原位置临时展示
 * @param chat 当前快照的主线和归属索引
 * @param expanded 需要展开的段标识
 * @param hits 查询、时钟区间和异常筛选的交集，未限制时省略
 * @param show 即使不在筛选结果中也要显示的目标
 */
export function visibleLines(chat: Conversation, expanded: ReadonlySet<string>, hits?: ReadonlySet<string>, show?: string) {
	const items: Conversation["stream"] = [];
	for (const entry of chat.stream) {
		if (!("activities" in entry)) {
			if (!hits || hits.has(entry.id) || entry.id===show) items.push(entry);
			continue;
		}
		const activities = hits ? entry.activities.filter(row=>hits.has(row.id) || row.id===show) : entry.activities;
		if (!activities.length) continue;
		items.push(hits ? {id:entry.id,activities} : entry);

		// 长会话可能在相邻发言之间积累数万条记录，逐项追加以免超过调用参数上限
		if (expanded.has(entry.id)) for (const row of activities) items.push(row);
	}
	return items;
}
