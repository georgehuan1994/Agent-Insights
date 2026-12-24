import type { IContributions, IMeasurement } from "@agent-insights/sdk";
import type { IRow } from "../../packages/engine/protocol.ts";
import { activityLabel, activityParts, messageLabel, messageRole, oneLine } from "./conversation.ts";
import { group } from "./display.tsx";
import type { IFlameEntry, IFlameTrack } from "./flame/contract.ts";
import { groups } from "./icons.ts";
import { labelText, w } from "./messages.ts";
import type { ILoaded, TInterval } from "./model.ts";

/** 时间轴只读取列表摘要、已核实的包含关系和已去重的计量 */
type TTimeline = Pick<ILoaded, "rows" | "info" | "parent" | "byId" | "chat">;

// 操作日志中的历史变化只能按写入位置定位，不影响会话初次打开时的时钟选择
const untimedHistory = new Set([
	"copilot.modelState", "copilot.pendingRequests", "copilot.hasPendingEdits",
	"copilot.editedFileEvents", "copilot.customTitle", "copilot.toolInputRetry"
]);

/** 单个时钟域内的坐标及事件索引 */
export interface IAxis {
	/** 轴类型 */
	name: string;

	/** 按页签顺序排列的全部时钟域，最后一项为顺序轴 */
	clocks: string[];

	/** 当前所有可比较的坐标 */
	points: Map<string, TInterval>;

	/** 共用计时的记录及其来源，顺序轴上的记录各自占位 */
	timingSources: Map<string, string>;

	/** 可缩放的完整区间 */
	full: TInterval;
}

/**
 * 独立时钟禁止按时间拼接，未计时活动总能在顺序轴中访问
 * @param data 分析快照
 * @param clock 用户选择的时钟域
 */
export function axisFor(data: Pick<ILoaded, "rows" | "byId">, clock?: string): IAxis {
	const domains = new Map<string, number>();
	let candidates = 0;
	for (const row of data.rows) {
		// 中间状态只有操作顺序，保存次数不应影响原会话的默认时钟
		if (row.start === undefined && untimedHistory.has(row.kind)) continue;
		candidates++;
		const key = row.clock ?? "unix";
		if (row.start !== undefined) domains.set(key, (domains.get(key) ?? 0) + 1);
	}
	const clocks = [...domains].sort((a, b) => b[1] - a[1]).map(([key]) => key);
	const primary = clocks[0] ?? "";
	const preferred = (domains.get(primary) ?? 0) >= candidates * 0.5 && primary ? primary : "sequence";
	clocks.push("sequence");
	const name = clock && clocks.includes(clock) ? clock : preferred;
	const points = new Map<string, TInterval>();
	const timingSources = new Map<string, string>();
	let lo = Infinity, hi = -Infinity;
	for (const [i, row] of data.rows.entries()) {
		if (name !== "sequence" && (row.start === undefined || (row.clock ?? "unix") !== name)) continue;
		const start = name === "sequence" ? i + 1 : row.start!;
		const end = name === "sequence" ? start : Math.max(start, row.end ?? start + (row.duration ?? 0));
		lo = Math.min(lo, start);
		hi = Math.max(hi, end);
		points.set(row.id, [start, end]);

		// 同一工具的模型提议与实际执行卡片共享时间，仅在两端坐标一致时共用一条图形
		const source = row.attributes?.timingEntity;
		if (name !== "sequence" && row.attributes?.timingSource === "toolInvocationSerialized" && typeof source === "string" && source !== row.id) {
			const owner = data.byId.get(source);
			if (owner && owner.start === row.start && owner.end === row.end && owner.clock === row.clock) timingSources.set(row.id, source);
		}
	}
	return { name, clocks, points, timingSources, full: points.size ? [lo, Math.max(hi, lo + 1)] : [0, 1] };
}

/**
 * 区分主线发言和归入执行段的子代理发言，预览仅在工作台内使用
 * @param data 已完成对话归属计算的快照
 * @param row 时间轴对应的真实活动
 * @param preview 是否附上脱敏后的单行摘要，默认只给隔离图表提供标题
 */
export function timelineLabel(data: Pick<ILoaded, "chat">, row: IRow, preview = false) {
	if (preview) return activityLabel(row, data.chat);
	const title = messageLabel(row);
	return data.chat.delegated.has(row.id) && messageRole(row) ? w("subagent2") + title : title;
}

/**
 * 识别真正的派发，排除同轨的协作消息、目录查询、启动状态和工具回执
 * @param row 已脱敏的活动摘要
 */
function dispatch(row: IRow) {
	const a = row.attributes;
	if (row.kind === "agent") return row.type === "span" || a?.track === "agent";
	return row.kind === "tool" && a?.track === "agent" && (row.title === "Agent" || row.title === "Task" || !!a.agentType);
}

/**
 * 按已排除歧义和环的包含关系定位最近的派发，父项可能比子项晚写入
 * @param data 含活动索引的快照
 */
function dispatchOwners(data: TTimeline) {
	const scopes = new Map<string, string | undefined>();

	// 只缓存确实有下级的活动，大量独立事件和调用回执无需额外索引
	for (const id of data.parent.values()) {
		if (scopes.has(id)) continue;
		const path: IRow[] = [];
		let current = data.byId.get(id);
		while (current && !scopes.has(current.id)) {
			path.push(current);
			current = data.byId.get(data.parent.get(current.id) ?? "");
		}

		// 经过子代理日志、轮次和模型时继承上级派发，嵌套派发只接收自己的直接子调用
		let owner = current && scopes.get(current.id);
		for (const item of path.reverse()) {
			if (dispatch(item) || item.kind === "agent" && !owner) owner = item.id;
			scopes.set(item.id, owner);
		}
	}

	// 派发自身属于上一级，只有沿包含关系找到的下级活动属于本次派发
	return (id: string) => scopes.get(data.parent.get(id) ?? "");
}

// 只认工具协议中的文件操作，不根据正文、路径或本地化标题推测用途
const fileTools = new Set([
	"read", "grep", "glob", "edit", "multiedit", "write", "notebookedit", "applypatch",
	"readfile", "createfile", "replacestringinfile", "multireplacestringinfile",
	"findtextinfiles", "findfiles", "listdirectory", "grepsearch", "filesearch", "listdir",
]);

/**
 * 为执行条选择展示语义，已确认的返回记录仍可在工具轨单独访问
 * @param row 当前活动
 */
function visualFor(row: IRow) {
	if (dispatch(row)) return "agent";
	const a = row.attributes;
	if (row.kind === "command" || row.kind === "tool" && a?.track === "command") return "command";
	if (row.kind === "file" || a?.track === "file" && row.kind !== "tool.result") return "file";
	if (row.kind !== "tool" || a?.track && a.track !== "tool") return;
	const name = a?.toolName ?? a?.toolId ?? row.title;
	if (typeof name === "string" && fileTools.has(name.replace(/^copilot_/, "").replaceAll("_", "").toLowerCase())) return "file";
}

/**
 * 仅向图表传递有长度上限的单行可见标签，完整预览在工作台中按活动查询
 * @param row 当前活动摘要
 * @param visual 专用轨道类型
 */
function shortLabel(row: IRow, visual: IFlameTrack["visual"]) {
	const a = row.attributes;
	if (a?.masked === true) return w("protectedContent");
	let label: unknown;
	if (visual === "prompt") label = activityParts(row).preview;
	if (visual === "agent") label = a?.agentType ?? a?.agentName ?? row.title;
	if (visual === "file") label = a?.toolName ?? a?.toolId ?? row.title;
	if (visual === "command") {
		// 只在无引号和转义的简单命令链中提取末段，避免把字符串中的分隔符误当成新命令
		const command = oneLine(typeof a?.command === "string" ? a.command : row.title);
		const last = /["'\\]/.test(command) ? command : command.split(/\s+&&\s+/).at(-1)!;
		const program = last.split(/\s+/)[0]!.split(/[\\/]/).at(-1);
		label = typeof a?.command !== "string" ? command : last.match(/^git\s+[\w-]+/)?.[0] ?? program;
	}
	if (typeof label !== "string") return;
	const line = oneLine(label);
	return line.length > 80 ? line.slice(0, 79) + "…" : line || undefined;
}

/**
 * 沿同一时钟上核实的提问与轮次关系记录区间，未结束的提问保持点事件
 * @param data 含主线前文的快照
 * @param axis 当前时钟
 */
function promptEnds(data: TTimeline, axis: IAxis) {
	const ends = new Map<string, number>();
	for (const row of data.rows) {
		// Claude 与 Codex 的提问位于轮次内部，Copilot 一条提问可以包含多轮助手执行
		if (row.kind !== "turn" && row.kind !== "message.user") continue;
		const context = data.chat.context.get(row.id);
		if (!context?.question || !context.turn) continue;
		const { question, turn } = context;
		if (question !== row && data.parent.get(turn.id) !== question.id) continue;
		const input = axis.points.get(question.id), point = axis.points.get(turn.id);
		if (!input || !point || (question === row ? point[0] > input[0] : point[0] < input[0])) continue;

		// 精确的结束标记可用于点状轮次，不用下一条提问时间补全缺失的终点
		const observed = turn.attributes?.observedEnd;
		const until = typeof observed === "number" ? observed : point[1];
		if (until > point[0] && until >= input[1] && until <= axis.full[1]) {
			ends.set(question.id, Math.max(ends.get(question.id) ?? until, until));
		}
	}
	return ends;
}

/**
 * 识别可直接合计的输出 Token，保留来源明确上报的零值
 * @param m 已由宿主按来源去重的读数
 */
function outputDelta(m: IMeasurement) {
	return m.metric === "tokens.output" && m.mode === "delta" && m.unit === "token";
}

/**
 * 将插件声明和活动摘要投影到同一个时钟，额外保留原始消息轨用于逐条定位
 * @param data 当前快照与计量读数
 * @param axis 可比较的时间或顺序
 * @param extensions 会话来源声明的轨道
 */
export function tracks(data: TTimeline, axis: IAxis, extensions?: IContributions) {
	const result = new Map<string, IFlameTrack>();
	const sequence = axis.name === "sequence";
	const ownerOf = dispatchOwners(data);
	const ends = !sequence && promptEnds(data, axis);
	const actors = new Set(data.info.actors.filter(a => a.role === "subagent").map(a => a.id));
	const parents = new Map<string, IFlameEntry>();
	const names = { prompt: w("timelinePrompt"), file: w("timelineFile"), command: w("timelineCommand"), agent: w("subagent") };

	/**
	 * 归属仅由结构或显式的参与者角色决定，同刻有其他代理运行不影响判断
	 * @param row 需要标注来源的活动
	 */
	function delegated(row: IRow) {
		return data.chat.delegated.has(row.id) || !!ownerOf(row.id) || !!row.actor && actors.has(row.actor);
	}

	/**
	 * 将轻量活动摘要加入非空轨道
	 * @param key 稳定轨道键，扩展轨道如 `ext.tests`
	 * @param title 轨道标题
	 * @param entry 可点击的活动摘要
	 * @param visual 可选的专用布局
	 */
	function append(key: string, title: string, entry: IFlameEntry, visual?: IFlameTrack["visual"]) {
		let track = result.get(key);
		if (!track) {
			track = { key, title, visual, entries: [] };
			result.set(key, track);
		}

		// 同类扩展可能先收到无跨度的状态，再收到带子调用的代理派发
		track.visual ??= visual;
		track.entries.push(entry);
	}

	// 将扩展规则索引到类型，避免为每个事件遍历所有插件声明
	const byKind = new Map<string, Array<NonNullable<IContributions["tracks"]>[number]>>();
	const titles = new Map<string, string>();
	for (const t of extensions?.tracks ?? []) {
		if (t.type === "counter") {
			if (t.metric && !titles.has(t.metric)) titles.set(t.metric, t.title);
			continue;
		}
		if (!t.kind) continue;
		const items = byKind.get(t.kind) ?? [];
		items.push(t);
		byKind.set(t.kind, items);
	}

	// 先登记有真实坐标的派发，插件显式接管混合工具轨时保留其逐条展示
	if (!sequence) for (const row of data.rows) {
		if (!dispatch(row) || (row.kind === "tool" && byKind.has(row.kind))) continue;
		const point = axis.points.get(row.id);
		if (point && !axis.timingSources.has(row.id)) {
			parents.set(row.id, { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row),
				label: shortLabel(row, "agent"), outcome: row.outcome, children: [] });
		}
	}

	// 顺序轴不推算跨度或折叠单独的记录
	for (const row of data.rows) {
		const point = axis.points.get(row.id);
		if (!point || axis.timingSources.has(row.id)) continue;
		const visual = sequence ? undefined : visualFor(row);
		const role = !delegated(row) ? messageRole(row) : undefined;
		const entry = parents.get(row.id) ?? { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row),
			label: visual && shortLabel(row, visual), role, outcome: row.outcome };

		// 后台启动回执不会覆盖后续执行，越界、异钟及未配对的工具仍在独立轨道可见
		const matches = byKind.get(row.kind);
		const parent = parents.get(ownerOf(row.id) ?? "");
		if (!matches && parent && (row.kind === "tool" || row.kind === "command" || visual === "agent") &&
			row.attributes?.sourceType !== "tool.execution_complete" && parent.start < parent.end &&
			entry.start >= parent.start && entry.end <= parent.end) {
			parent.children!.push(entry);
			continue;
		}

		// 主线提问同时提供转到原消息的入口，插件显式指定的轨道优先
		if (matches) {
			// 工具类扩展可能混排文件、命令和普通调用，不能按首条记录决定整轨样式
			for (const t of matches) append("ext." + t.id, t.title, entry, visual === row.kind ? visual : undefined);
		} else if (visual) {
			append(visual, names[visual], entry, visual);
		} else {
			if (ends && role === "user") {
				append("prompt", names.prompt, { ...entry, role: undefined, end: ends.get(row.id) ?? entry.end, label: shortLabel(row, "prompt") }, "prompt");
			}
			const key = !sequence && row.kind === "tool.result" ? "tool" : group(row);
			const track = parents.size && key === "agent" ? "agent.events" : key;
			append(track, labelText(groups[key]![0]), entry);
		}
	}

	// 计量轨道标题优先于指标名，通用的输出指标补足单位
	const explicit = titles.has("tokens.output");
	for (const m of extensions?.metrics ?? []) if (!titles.has(m.id)) titles.set(m.id, m.title);
	const name = titles.get("tokens.output");
	const outputTitle = !name || !explicit && name === w("output") ? w("outputTokens") : name;

	// 计量已按来源去重，只叠加同一活动的独立增量，不将请求累计值、快照或估算值当作模型输出
	const output = new Map<string, IFlameEntry>();
	for (const m of data.info.measurements) {
		const point = axis.points.get(m.subject), row = data.byId.get(m.subject);
		if (!point || !row) continue;
		const entry = { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row), outcome: row.outcome, value: m.value };
		if (outputDelta(m)) {
			const existing = output.get(row.id);
			if (existing) existing.value! += m.value;
			else {
				const sample = { ...entry, end: point[0], child: delegated(row) };
				output.set(row.id, sample);
				append("metric.tokens.output", outputTitle, sample, "output");
			}
		} else {
			// 请求合计与快照的统计口径不同，即使没有增量轨也要分开
			if (m.metric === "tokens.output") {
				const title = m.unit !== "token" ? (name ?? m.metric) + " (" + m.unit + ")" :
					m.mode === "cumulative" ? w(m.scope === row.id ? "requestOutputTokens" : "totalOutputTokens") : w("outputSample");
				append("metric." + m.metric + "." + m.mode + "." + m.unit, title, entry);
			} else append("metric." + m.metric, titles.get(m.metric) ?? m.metric, entry);
		}
	}

	/**
	 * 子日志可以晚于主线写入，父条和内部调用都按时间稳定排序
	 * @param a 参与比较的前一条活动
	 * @param b 参与比较的后一条活动
	 */
	const compare = (a: IFlameEntry, b: IFlameEntry) => a.start - b.start || b.end - a.end;
	for (const track of result.values()) track.entries.sort(compare);
	for (const parent of parents.values()) parent.children!.sort(compare);
	return [...result.values()];
}
