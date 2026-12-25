import type { IContributions, IMeasurement } from "@agent-insights/sdk";
import type { IRow, ITimelinePage } from "../../packages/engine/protocol.ts";
import { activityLabel, activityParts, messageLabel, messageRole, oneLine } from "./conversation.ts";
import { group } from "./display.tsx";
import type { IFlameEntry, IFlameTrack, TTokenMetric } from "./flame/contract.ts";
import { groups } from "./icons.ts";
import { summarize } from "./measurements.ts";
import { pluginText, w } from "./messages.ts";
import type { ILoaded, TInterval } from "./model.ts";

/** 时间轴只读取列表摘要、已核实的包含关系和快照中的计量 */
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
 * @param layer 大入口当前可见的时间层，保留全域坐标，不按采样后的位置重新编号
 */
export function axisFor(data: Pick<ILoaded, "rows" | "byId">, clock?: string,
	layer?: Pick<ITimelinePage, "clock" | "start" | "end" | "clocks">): IAxis {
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
	const name = layer?.clock ?? (clock && clocks.includes(clock) ? clock : preferred);
	const points = new Map<string, TInterval>();
	const timingSources = new Map<string, string>();
	let lo = Infinity, hi = -Infinity;
	for (const [i, row] of data.rows.entries()) {
		if (name !== "sequence" && (row.start === undefined || (row.clock ?? "unix") !== name)) continue;
		const start = name === "sequence" ? layer ? row.sequence : i + 1 : row.start!;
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
	return { name, clocks: layer?.clocks ?? clocks, points, timingSources,
		full: layer ? [layer.start, Math.max(layer.end, layer.start + 1)] : points.size ? [lo, Math.max(hi, lo + 1)] : [0, 1] };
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
 * 为执行条选择展示语义，无法放到条末的回执保留在工具轨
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
	if (visual === "agent") label = a?.agentType ?? a?.agentName ?? pluginText(row.title, row.titleMessage);
	if (visual === "file") label = a?.toolName ?? a?.toolId ?? pluginText(row.title, row.titleMessage);
	if (visual === "command") {
		// 只在无引号和转义的简单命令链中提取末段，避免把字符串中的分隔符误当成新命令
		const command = oneLine(typeof a?.command === "string" ? a.command : pluginText(row.title, row.titleMessage));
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
 * 为不可累加的输入或输出读数分配独立轨道，避免将末次快照误作请求合计
 * @param m 按范围和口径去重后的读数
 * @param direction 模型调用的计量方向
 */
function tokenCounter(m: IMeasurement, direction: TTokenMetric) {
	const key = "metric." + m.metric + "." + m.mode + "." + m.unit;
	const input = direction === "input";
	if (m.unit !== "token") return { key, title: w(direction) + " (" + m.unit + ")" };

	// 请求自身的累计读数与线程等更大范围的累计读数不能共用轨道标题
	if (m.mode === "cumulative") {
		return m.scope === m.subject
			? { key, title: w(input ? "requestInputTokens" : "requestOutputTokens") }
			: { key: key + ".total", title: w(input ? "totalInputTokens" : "totalOutputTokens") };
	}
	if (m.mode === "estimate") return { key, title: w(input ? "inputEstimate" : "outputEstimate") };
	if (m.mode === "gauge") return { key, title: w(input ? "inputSample" : "outputSample") };
	return { key, title: w(input ? "inputTokens" : "outputTokens") };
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

	// 先核对双方原始坐标，不用上报耗时推算回执时刻，插件显式指定的轨道仍逐条展示
	const results = new Map<string, IFlameEntry>();
	if (!sequence) for (const row of data.rows) {
		if (row.kind === "tool.result" && row.peerId && row.type === "event" && !byKind.has(row.kind) && !byKind.has("tool")) {
			const call = data.byId.get(row.peerId);
			const point = axis.points.get(row.id);
			if (!point || point[0] !== point[1] || call?.kind !== "tool" || call.type !== "span" || call.peerId !== row.id) continue;

			// 双方都须在当前时钟独立可定位，后台启动回执不能充当执行结束
			if (!axis.points.has(call.id) || axis.timingSources.has(call.id) || axis.timingSources.has(row.id)) continue;
			if (call.start === undefined || call.start >= point[0] || call.end !== point[0] || call.outcome === "pending" || row.outcome === "pending") continue;
			results.set(call.id, { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row), outcome: row.outcome });
			continue;
		}

		// 派发可以比子调用晚写入，提前登记有真实坐标的父条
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
		if (!point || axis.timingSources.has(row.id) || (row.peerId && results.get(row.peerId)?.id === row.id)) continue;
		const visual = sequence ? undefined : visualFor(row);
		const role = !delegated(row) ? messageRole(row) : undefined;
		const entry: IFlameEntry = parents.get(row.id) ?? { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row),
			label: visual && shortLabel(row, visual), role, outcome: row.outcome };

		// 仅修改图表投影，保留双方在时间轴上的原始坐标与活动标识
		const resultPoint = results.get(row.id);
		if (resultPoint) entry.result = resultPoint;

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
			append(track, w(groups[key]![0]), entry);
		}
	}

	// 先对整个快照去重，再按时钟取可定位的增量，明确上报的零值同样可用
	const samples = { input: new Map<string, IFlameEntry>(), output: new Map<string, IFlameEntry>() };
	const inputScopes = new Map<string, string>();
	const cache: IMeasurement[] = [];
	for (const { item, values, title, rule } of summarize(data.info.measurements, extensions)) {
		const direction = item.metric === "tokens.input" ? "input" : item.metric === "tokens.output" ? "output" : undefined;
		const additive = item.mode === "delta" && item.unit === "token" && rule === "sum";

		// 插件指定的轨道标题优先，通用的输入和输出指标补足单位
		const name = titles.get(item.metric) ?? (direction && (title === item.metric || title === w(direction))
			? w(direction === "input" ? "inputTokens" : "outputTokens") : title);
		for (const m of values) {
			const point = axis.points.get(m.subject), row = data.byId.get(m.subject);
			if (!point || !row) continue;
			const entry = { id: row.id, start: point[0], end: point[1], title: timelineLabel(data, row), outcome: row.outcome, value: m.value };

			// 缓存仍有独立计量轨，关联到输入后只作明细，不改变插件给出的输入量
			if (!direction) {
				if (additive && (m.metric === "tokens.cached" || m.metric === "tokens.created")) cache.push(m);
				append("metric." + m.metric, name, entry);
				continue;
			}

			// 即使当前时钟没有用量柱，也将其余口径分轨展示
			if (!additive) {
				const counter = tokenCounter(m, direction);
				append(counter.key, counter.title, entry);
				continue;
			}

			// 同一活动可有多笔独立增量，跨范围合计时无法唯一归属缓存明细
			const existing = samples[direction].get(row.id);
			if (existing) {
				existing.value! += m.value;
				if (direction === "input" && inputScopes.get(row.id) !== m.scope) inputScopes.delete(row.id);
				continue;
			}
			const sample = { ...entry, end: point[0], child: delegated(row) };
			samples[direction].set(row.id, sample);
			if (direction === "input") inputScopes.set(row.id, m.scope);
			append("metric." + m.metric, name, sample, direction);
		}
	}

	// 缓存可能早于输入到达，只匹配相同活动与统计范围，不按相邻时刻猜测
	for (const m of cache) {
		const input = samples.input.get(m.subject);
		if (!input || inputScopes.get(m.subject) !== m.scope) continue;
		const field = m.metric === "tokens.cached" ? "cached" : "created";
		input[field] = (input[field] ?? 0) + m.value;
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
