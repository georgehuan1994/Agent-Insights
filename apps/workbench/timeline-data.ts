import type { IContributions, IMeasurement } from "@agent-insights/sdk";
import type { IRow, IRowEndpoint, ITimelinePage } from "../../packages/engine/protocol.ts";
import { timeMarks } from "../../packages/engine/timeline.ts";
import { tr } from "./i18n.ts";
import { roleLabels } from "./operation-members.ts";
import { activityLabel, activityParts, messageLabel, messageRole, oneLine } from "./conversation.ts";
import { group } from "./display.tsx";
import type { IFlameEntry, IFlameTrack, TTokenMetric } from "./flame/contract.ts";
import { groups } from "./icons.ts";
import { summarize } from "./measurements.ts";
import { pluginText, w } from "./messages.ts";
import type { ILoaded, TInterval } from "./model.ts";

/** 时间轴只读取列表摘要、已核实的包含关系和快照中的计量 */
type TTimeline = Pick<ILoaded, "rows" | "info" | "parent" | "byId" | "chat">;

/** 图表上能独立选中的真实端点或原始记录 */
interface ITarget {
	/** 图表内部键，同一载体出现多次时区分端点 */
	id: string;

	/** 当前行的只读索引 */
	row: IRow;

	/** 需要在检查器中揭示的精确事实 */
	endpoint?: IRowEndpoint;

	/** 当前时钟的起止值 */
	point: TInterval;
}

/** 单个时钟域内的坐标及端点索引 */
export interface IAxis {
	/** 轴类型 */
	name: string;

	/** 按页签顺序排列的全部时钟域，最后一项为顺序轴 */
	clocks: string[];

	/** 每条记录的首个坐标，供消息与同一载体的采样定位 */
	points: Map<string, TInterval>;

	/** 图形到原始实体及其独立端点的反向定位 */
	targets: Map<string, ITarget>;

	/** 事实到当前时钟图形的定位键 */
	facts: Map<string, string>;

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
	const groups = data.rows.map(timeMarks);
	for (const [i, marks] of groups.entries()) {
		// 只有顺序信息的辅助记录不应影响真实活动的默认时钟
		if (!marks.length && data.rows[i]!.auxiliaryKind) continue;
		candidates++;
		for (const key of new Set(marks.map(mark => mark.clock))) domains.set(key, (domains.get(key) ?? 0) + 1);
	}
	const clocks = [...domains].sort((a, b) => b[1] - a[1]).map(([key]) => key);
	const primary = clocks[0] ?? "";
	const preferred = (domains.get(primary) ?? 0) >= candidates * 0.5 && primary ? primary : "sequence";
	clocks.push("sequence");
	const name = layer?.clock ?? (clock && clocks.includes(clock) ? clock : preferred);
	const points = new Map<string, TInterval>();
	const targets = new Map<string, ITarget>();
	const facts = new Map<string, string>();
	let lo = Infinity, hi = -Infinity;
	for (const [i, row] of data.rows.entries()) {
		// 每条原始记录保留一个顺序位置，内联的多个事实在真实时钟下可分别定位
		const seq = layer || row.scope ? row.sequence : i + 1;
		const marks = name === "sequence" ? [{ start: seq, end: seq, endpoint: undefined }] : groups[i]!.filter(mark => mark.clock === name);
		for (const [position, { start, end, endpoint }] of marks.entries()) {
			const point: TInterval = [start, end];
			lo = Math.min(lo, start);
			hi = Math.max(hi, end);
			let id = row.id;
			if (!position) points.set(id, point);
			else {
				// 内联回执与请求共享实体 ID，内部键不写入历史链接或传给宿主
				id = JSON.stringify([row.id, endpoint?.fact, position]);
				while (data.byId.has(id)) id = "_" + id;
			}
			targets.set(id, { id, row, endpoint, point });
			if (endpoint && !facts.has(endpoint.fact)) facts.set(endpoint.fact, id);
		}
	}
	return { name, clocks: layer?.clocks ?? clocks, points, targets, facts,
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
 * 只使用标准委派动作，旧来源的代理跨度仍可按确认的包含关系绘制
 * @param row 已脱敏的活动摘要
 * @param endpoint 当前图形对应的规范端点
 */
function dispatch(row: IRow, endpoint?: IRowEndpoint) {
	if (!row.endpoints) return row.kind === "agent" && row.type === "span";
	return (endpoint ? [endpoint] : row.endpoints).some(item => item.action === "agent.delegate" && item.role !== "proposal");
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
			if (dispatch(item)) owner = item.id;
			scopes.set(item.id, owner);
		}
	}

	// 派发自身属于上一级，只有沿确认关系找到的下级活动属于本次派发
	return (id: string) => data.byId.get(id)?.delegatedBy ?? scopes.get(data.parent.get(id) ?? "");
}

/**
 * 按标准动作区分专用轨道，不从产品名、原始工具或自然语言标题推断
 * @param row 当前活动
 * @param endpoint 当前图形对应的端点
 */
function visualFor(row: IRow, endpoint?: IRowEndpoint) {
	if (dispatch(row, endpoint)) return "agent";
	const action = endpoint?.action;
	if (action?.startsWith("command.")) return "command";
	if (action?.startsWith("file.") || action === "text.search") return "file";
	if (row.kind === "command" || row.kind === "file") return row.kind;
	if (!row.endpoints && row.kind === "tool") {
		if (row.attributes?.track === "command" || row.activity?.command) return "command";
		if (row.attributes?.track === "file" || row.activity?.path || row.activity?.pattern || row.activity?.glob) return "file";
	}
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
		// 短标签直接取共享解析结果，子命令按已确认的标准动作显示
		const command = row.activity?.command;
		const kind = command?.steps.at(-1)?.action.kind;
		label = kind?.startsWith("gitDiff") ? "git diff" : kind === "gitLog" ? "git log" :
			kind === "gitShow" ? "git show" : kind === "gitStatus" ? "git status" :
			command?.program || command?.preview || a?.command || pluginText(row.title, row.titleMessage);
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
		// 提问可以位于轮次内部，也可以包含多轮助手执行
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

	// 先核验完整的时点，再按规范身份挂接回执，允许结果先于请求写入
	const entries = new Map<string, IFlameEntry>();
	const requests = new Map<string, IFlameEntry>();
	const attempts = new Map<string, IFlameEntry>();
	const grouped = new Set<string>();
	for (const { id, row, endpoint, point: [start, end] } of axis.targets.values()) {
		const visual = sequence ? undefined : visualFor(row, endpoint);
		const title = timelineLabel(data, row);
		const entry: IFlameEntry = {
			id, start, end, label: visual && shortLabel(row, visual),
			title: endpoint ? w(roleLabels[endpoint.role]) + " · " + title : title,
			outcome: endpoint ? endpoint.outcome : row.outcome,
			role: !endpoint && !delegated(row) ? messageRole(row) : undefined,
		};
		entries.set(id, entry);
		if (sequence) continue;
		if (visual === "agent") {
			entry.children = [];
			parents.set(row.id, entry);
		}
		if (!endpoint || endpoint.conflict) continue;
		const { canonical, role } = endpoint;
		if (role === "invocation" && (!requests.has(canonical) || canonical === endpoint.fact)) requests.set(canonical, entry);
		if (role === "execution" && (!attempts.has(canonical) || endpoint.lifecycle === "started")) attempts.set(canonical, entry);
	}

	for (const { id, row, endpoint } of axis.targets.values()) {
		if (sequence || byKind.has(row.kind)) continue;
		const entry = entries.get(id)!;
		if (endpoint?.role === "execution" && !endpoint.conflict) {
			// 进程启动与终态可以来自不同实体，合并的跨度只画一次，保留各阶段的反查入口
			const attempt = attempts.get(endpoint.canonical);
			if (attempt && attempt !== entry && attempt.start === entry.start && attempt.end === entry.end) {
				const time = endpoint.lifecycle === "ended" ? entry.end : endpoint.at?.clock === axis.name ? endpoint.at.ms : entry.start;
				if (time < entry.start || time > entry.end) continue;
				(attempt.markers ??= []).push({ ...entry, start: time, end: time });
				grouped.add(id);
			}
			continue;
		}

		// 主通道唯一终回执必须落在请求末端，中间交付只按各自的真实时刻标记
		if (endpoint?.role === "receipt" && endpoint.respondsTo && !endpoint.conflict) {
			const call = requests.get(endpoint.respondsTo);
			if (!call || call.start > entry.start || entry.end > call.end || call.start === call.end &&
				axis.targets.get(call.id)?.endpoint?.durationMs === undefined) continue;
			if (endpoint.terminal) {
				if (call.end !== entry.start || call.result) continue;
				call.result = entry;
			} else (call.markers ??= []).push(entry);
			grouped.add(id);
			continue;
		}

		// 旧来源仅接受双向唯一的同钟端点，不从持续时间或名称猜测工具关系
		if (row.endpoints || row.kind !== "tool.result" || row.companions?.length !== 1 || byKind.has("tool")) continue;
		const call = data.byId.get(row.companions[0]!);
		if (call?.kind !== "tool" || call.companions?.length !== 1 || call.companions[0] !== row.id ||
			call.outcome === "pending" || row.outcome === "pending" || call.end !== entry.start) continue;
		const owner = entries.get(call.id);
		if (!owner || owner.start >= entry.start || entry.start !== entry.end) continue;
		owner.result = entry;
		grouped.add(id);
	}

	for (const { row, endpoint, id } of axis.targets.values()) {
		if (grouped.has(id)) continue;
		const entry = entries.get(id)!;
		const visual = sequence ? undefined : visualFor(row, endpoint);
		const matches = byKind.get(row.kind);
		const parent = parents.get(ownerOf(row.id) ?? "");
		const role = endpoint?.role;
		const nested = role ? role === "invocation" :
			row.kind === "tool" || row.kind === "command" || visual === "agent";

		// 只有同钟、完整落在明确派发区间内的子请求可内嵌，执行尝试始终在独立泳道
		if (!matches && nested && parent && parent !== entry && parent.start < parent.end &&
			entry.start >= parent.start && entry.end <= parent.end) {
			parent.children!.push(entry);
			continue;
		}

		// 用户声明的轨道仍按来源类别筛选，尝试、观察与提议和请求各自分轨
		const separate = role === "execution" || role === "proposal" || role === "observation" || role === "receipt";
		if (separate && endpoint) {
			const key = matches?.[0]?.id ?? visual ?? "tool";
			const base = matches?.[0]?.title ?? (visual && names[visual]);
			const name = w(roleLabels[endpoint.role]);
			const title = base ? tr("web.timelineRoleTrack", "{track} · {role}", "{track} · {role}", { track: base, role: name }) : name;
			append(role + "." + key, title, entry, visual);
		} else if (matches) {
			for (const t of matches) append("ext." + t.id, t.title, entry, visual === row.kind ? visual : undefined);
		} else if (visual) {
			append(visual, names[visual], entry, visual);
		} else {
			if (ends && entry.role === "user") {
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
		const name = titles.get(item.metric) ?? (direction ? w(direction === "input" ? "inputTokens" : "outputTokens") : title);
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
