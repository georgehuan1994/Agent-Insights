import type { TEntry, THostReplay, TOrigin, TRecordLine, TReplay, TRound } from "../shared/replay.js";
import { isRouteId, providerRoutes, type TProvider } from "../shared/provider.js";
import type { TFrame } from "./protocol.js";
import { validId, type TWindowLog } from "./catalog.js";

/** 一条可与原生记录关联的宿主事件及其会话范围 */
interface IObservationBase {
	/** 宿主协议中的外层会话 ID，如 `demo01` */
	outer: string;

	/** 用于匹配原生记录的会话 ID，优先使用当前区间的 SDK 内层 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	session: string;

	/** 工具调用、消息或变更标识，调用如 `call_demo01`，消息如 `msg_demo01` */
	id: string;

	/** 事件在宿主回放中的展示条目 */
	item: TEntry;

	/** 来源文件简称，窗口日志如 `W1`，变更索引如 `F1` */
	source: string;

	/** 用于返回宿主会话的目录键，如 `claude~demo01` */
	host: string;

	/** 声明外层会话与 SDK 会话映射的初始化记录 */
	init?: TRecordLine;
}

/** 同一窗口中可关联的工具、消息或权限记录 */
interface IWindowObservation extends IObservationBase {
	/** 由连接、外层会话、请求区间和 SDK 初始化行号组成的匹配范围，如 `claude-code#demo/demo01/12/13` */
	scope: string;

	/** 事件是否来自历史加载区间 */
	history: boolean;

	/** Claude Code 在协议中声明的工具名称，如 `Edit` */
	name?: string;
}

/** 窗口工具和消息的后续增量都可能包含路径和补丁 */
interface IIncrement extends IWindowObservation {
	/** 工具响应中用于核对文件变更的路径，如 `D:\Projects\demo\app.ts` */
	path?: string;

	/** 宿主返回的结构化补丁 */
	patch?: unknown[];
}

/** 能挂接文件变更证据的工具调用 */
export interface IToolObservation extends IIncrement {
	/** 窗口中的工具事件 */
	kind: "tool";

	/** 与工具调用关联的变更索引记录 */
	related?: TRecordLine[];
}

/** 同一标识下按原始顺序拼接的消息分块 */
interface IMessageObservation extends IIncrement {
	/** 窗口中的用户或助手消息 */
	kind: "message";
}

/** 保留独立展示条目并按工具 ID 关联的权限请求 */
interface IPermissionObservation extends IWindowObservation {
	/** 窗口中的权限事件 */
	kind: "permission";
}

/** 来自窗口中的协议帧且可参与原生匹配的观察 */
type TWindowObservation = IToolObservation | IMessageObservation | IPermissionObservation;

/** 宿主观察按窗口事件或保存的变更批次选择不同的原生匹配依据 */
export type TObservation = TWindowObservation | (IObservationBase & {
	/** 文件追踪中的单个变更批次 */
	kind: "change";

	/** 用于核对原生变更的工作区路径，如 `D:\Projects\demo\app.ts` */
	path: string;

	/** 已保存且未遮盖的批次补丁 */
	patch?: unknown[];

	/** 汇集同一文件各批次证据的文件列表条目 */
	fileEntry: TEntry;
});

/**
 * 向回放登记文件来源并返回其简称
 * @param replay 目标视图
 * @param origin 新增来源
 * @returns 该路径首次登记的来源简称，如 `W1`、`F1` 或 `N2`
 */
export function addSource(replay: TReplay, origin: TOrigin): string {
	const existing = replay.files.find((f) => f.path === origin.path);

	// 同一路径沿用已有简称，只扩展可定位的行号范围
	if (existing) {
		existing.last = Math.max(existing.last, origin.last);
		return existing.label;
	}
	replay.files.push(origin);
	return origin.label;
}

/**
 * 为回放条目添加指向目标会话或窗口的跳转链接
 * @param item 需要显示链接的回放条目
 * @param label 链接文案
 * @param target 目标目录标识，宿主如 `claude~demo01`，Claude 子代理如 `123e4567-e89b-12d3-a456-426614174000~demo01`
 * @param at 编码前的来源定位，窗口日志如 `W1:12`，原生内容块如 `A:12[1]`，留空时只打开目标
 * @param provider 目标所属的已注册数据源
 */
export function jump(item: TEntry, label: string, target: string, at = "", provider: TProvider = "ued"): void {
	// 只允许目录标识出现在本地路由中，定位参数单独编码
	if (!isRouteId(target)) return;
	const href = "#" + providerRoutes[provider].path + "/" + target + (at ? "?at=" + encodeURIComponent(at) : "");

	// 按完整链接去重，保留同一会话中指向不同记录的入口
	const links = item.links ??= [];
	if (!links.some((link) => link.href === href)) links.push({ label, href });
}

/**
 * 将协议值读取为字段表，非对象或数组返回空表
 * @param value 记录中的未知值
 */
function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 提取协议字段中的限长文本，非字符串返回空字符串
 * @param value 任意协议字段
 */
function text(value: unknown): string {
	return typeof value === "string" ? value.slice(0, 8192) : "";
}

/**
 * 按原始顺序拼接 ACP 内容块中的可见文本
 * @param value ACP 文本块或块数组
 */
function content(value: unknown): string {
	// 把单个内容块和块数组统一为有序列表
	const blocks = Array.isArray(value) ? value : [value];

	// 仅保留文本块，排除媒体、思考和配置内容，并限制摘要总长度
	return blocks.map((b) => fields(b).type === "text" ? text(fields(b).text) : "").join("").slice(0, 8192);
}

/**
 * 将协议帧转换为可定位的回放来源记录
 * @param frame 已解析并过滤敏感内容的协议帧
 * @param source 相应日志文件短名，如 `W1`
 * @param label 来源页签的名称，如 `应答`
 */
function record(frame: TFrame, source: string, label: string): TRecordLine {
	const { data, kind, originalMethod, method, ...header } = { kind: undefined, originalMethod: undefined, ...frame };

	// 响应方法名经过校正时并列保存原始名称和匹配结果
	const raw = JSON.stringify({ ...header, method: originalMethod ?? method,
		matchedMethod: originalMethod ? method : undefined, [kind ?? "gapInfo"]: data });

	// 保留物理行号和字节偏移，并标明正文已经过整理
	return { sourceKind: "window", source, line: frame.line, offset: frame.offset, label, raw, masked: frame.masked, projected: true };
}

/** 协议方法或更新类型对应的回放标题 */
const events: Record<string, string> = {
	"initialize": "建立连接", "session/new": "新建会话", "session/list": "获取会话目录",
	"session/prompt": "提交请求", "session/cancel": "取消通知", "session/load": "加载历史",
	"session/resume": "恢复连接", "session/request_permission": "权限请求", "session/set_config_option": "变更配置",
	"_claude/sdkMessage": "SDK 初始化", "_universe/compaction": "上下文压缩",
	"usage_update": "用量快照", "available_commands_update": "可用命令更新", "session_info_update": "会话状态",
	"agent_message_chunk": "助手消息", "user_message_chunk": "用户消息", "agent_thought_chunk": "思考内容已遮盖",
	"_universe/background_activity": "后台活动", "current_mode_update": "模式变更", "config_option_update": "配置更新",
};

/**
 * 生成协议事件在回放中的类别、标题和摘要
 * @param frame 帧头与已遮盖的正文
 * @param event 事件标识，优先取通知类型如 `tool_call_update`，缺省时取方法名如 `session/prompt`
 * @param tool 是否为工具声明或局部更新
 */
function describe(frame: TFrame, event: string, tool: boolean): Pick<TEntry, "title" | "text" | "kind"> {
	const data = frame.data;
	const u = fields(data.update);

	// 区分宿主主动省略的大帧和无法解析的记录
	if (frame.type === "Gap") return { kind: "ued_gap", title: frame.gap === "elided" ? "宿主省略了大帧" : "记录无法解析", text: "缺少可复核的协议正文" };

	// 权限请求独立显示，优先展示工具标题
	if (frame.method === "session/request_permission") {
		return { kind: "ued_permission", title: "权限请求", text: text(fields(data.toolCall).title) || frame.tool || "" };
	}

	// 优先显示 Claude Code 声明的工具名，并标出未合并的工具更新
	if (tool) {
		const cc = fields(fields(u._meta).claudeCode);
		return { kind: "ued_tool", title: (event === "tool_call_update" ? "独立更新 · " : "") + (text(cc.toolName) || text(u.name) || text(u.kind) || "工具"),
			text: text(u.title) || frame.tool || "" };
	}

	// 已知事件采用中文标题，未知事件保留协议原名
	const title = Object.hasOwn(events, event) ? events[event]! : event;
	if (event === "agent_message_chunk" || event === "user_message_chunk") {
		return { kind: "ued_message", title, text: content(u.content) || "非文本消息" };
	}

	// 请求显示提问摘要，SDK 初始化显示内外层会话映射
	const inner = frame.inner && frame.inner !== frame.session;
	const summary = event === "session/prompt" ? content(data.prompt) : event === "_claude/sdkMessage" && inner
		? "外层 " + frame.session + " → SDK " + frame.inner : frame.session || frame.channel;
	return { kind: frame.phase === "load" ? "ued_history" : "ued_session", title, text: summary };
}

/**
 * 把一个窗口的协议帧整理为回放轮次，并收集可与原生记录关联的事件
 * @param replay 宿主时间线
 * @param log 本次枚举的窗口
 * @param frames 仅属于该日志的帧
 * @param target 目标目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3`
 * @param observations 接收本窗口中可用于原生关联的事件
 */
export function appendWindow(replay: THostReplay, log: TWindowLog, frames: TFrame[], target: string, observations: TObservation[]): void {
	const window = log.id === target;
	const relevant = new Set<string>();

	// 记录目标会话出现过的连接，便于保留缺少会话 ID 的初始化事件
	for (const f of frames) {
		if (f.type === "Gap") continue;
		if (f.backend + "~" + f.session === target || f.backend + "~" + f.inner === target) relevant.add(f.channel);
	}
	const source = addSource(replay, { role: "window", label: log.label, path: log.path, window: log.id, first: 1, last: frames.length });
	const byCall = new Map<string, IToolObservation | IMessageObservation>();
	const exchange = new Map<number, TEntry>();
	const permissions: IPermissionObservation[] = [];
	let lastMessage: IMessageObservation | undefined;
	let round: TRound | undefined;
	let lastGroup = "";
	for (const f of frames) {
		// 窗口视图保留全部帧，会话视图只保留目标会话及相关连接的初始化帧
		const message = f.type === "Gap" ? undefined : f;
		const host = f.backend + "~" + message?.session;
		const scope = window || target === host || message?.inner && f.backend + "~" + message.inner === target;
		if (!scope && !(relevant.has(f.channel) && f.method === "initialize")) continue;
		const update = fields(f.data.update);
		const event = text(update.sessionUpdate) || f.method;

		// 按连接、会话和请求区间分组，合并增量时还要区分 SDK 初始化位置
		const phase = message?.phase;
		const group = [f.channel, message?.session, message?.phaseStart ?? phase].join("/");
		const stem = group + "/" + (message?.innerLine ?? "");
		const cc = fields(fields(update._meta).claudeCode);

		// 将已配对的响应补入请求条目，保留响应行和请求结果
		const reply = f.type === "Response" && f.pair ? exchange.get(f.pair) : undefined;
		if (f.type === "Response" && reply) {
			reply.lines.push(record(f, source, f.originalMethod ? "应答 · 方向核对" : "应答"));
			const outcome = fields(f.data.outcome);
			reply.status = f.kind === "error" ? "请求失败" : text(f.data.stopReason) || text(outcome.optionId) || text(outcome.outcome) || "已响应";

			// 响应标签经过校正时说明配对依据，避免引用可能属于其他请求的耗时
			if (f.originalMethod) reply.note = "响应标签取自原日志，使用同连接、反向请求编号和结果结构复核配对。";
			else reply.duration = f.duration;
			continue;
		}

		// 在同一范围内按工具或消息 ID 查找已有条目，区间重叠时放弃合并
		const tool = event === "tool_call" || event === "tool_call_update";
		const msg = event === "agent_message_chunk" || event === "user_message_chunk";
		const objectId = tool ? message?.tool : msg ? text(update.messageId) : undefined;
		const key = stem + "/" + (tool ? "tool" : event) + "/" + objectId;
		const existing = objectId && phase !== "ambiguous" ? byCall.get(key) : undefined;

		// 工具更新可回填对应声明，消息分块只拼到最近的同一条消息
		if (existing && (event === "tool_call_update" || msg && existing === lastMessage)) {
			const item = existing.item;
			if (msg) item.text = (item.text + content(update.content)).slice(0, 64000);

			// 从工具响应中补充文件路径和补丁，保留每条增量的来源
			const response = fields(cc.toolResponse);
			if (Array.isArray(response.structuredPatch)) existing.patch = response.structuredPatch;
			existing.path = text(response.filePath) || existing.path;
			if (text(update.status)) item.status = text(update.status);
			item.lines.push(record(f, source, msg ? "分块" : existing.patch && response.structuredPatch ? "补丁" : update.status ? "状态" : "增量"));
			continue;
		}

		// 连接、会话或请求区间切换时另起一轮，区分历史加载和实时交互
		const kind = phase === "load" || phase === "prompt" || phase === "resume" ? phase : "session";
		if (!round || group !== lastGroup) {
			const name = { load: "历史加载", prompt: "交互", resume: "连接恢复", session: phase === "ambiguous" ? "请求区间重叠" : "会话观察" }[kind];
			round = { role: "host", id: source + "-" + f.line, source, kind, title: source + " · " + (f.backend === "claude" ? "Claude" : "Codex") + " · " + name, entries: [] };
			replay.rounds.push(round);
			lastGroup = group;
		}

		// 用来源简称和物理行号标识条目，日志时间只显示时分秒
		const item: TEntry = { origin: "window", key: source + "-" + f.line, ...describe(f, event, tool),
			clock: f.time === undefined ? undefined : new Date(f.time).toISOString().slice(11, 19),
			lines: [record(f, source, tool ? "工具" : msg ? "分块" : f.type === "Request" ? "请求" : "观察")] };

		// 先按请求行号登记条目，后续响应再更新状态
		if (f.type === "Request") {
			exchange.set(f.line, item);
			item.status = "未见响应";
		}
		if (tool) item.status = text(update.status) || undefined;

		// 标明历史展示、区间重叠和推断配对的情况，避免误判执行次数
		if (phase === "load") item.note = "历史加载区间内的展示，不能据此增加执行次数。";
		if (phase === "ambiguous") item.note = "同一会话的请求区间交叠，无法唯一分配。";
		if (message?.phaseCandidate) item.note = "按双向请求与结果结构补配的请求范围。";

		// 在会话与窗口之间建立可定位到同一行的跳转入口
		if (window && validId(message?.session)) jump(item, "查看宿主会话", host, source + ":" + f.line);
		else if (!window) jump(item, "查看所在窗口", log.id, source + ":" + f.line);
		round.entries.push(item);
		lastMessage = undefined;

		// 缺少有效会话 ID 或对象 ID 的事件只展示，不参与原生关联
		if (!message || !validId(message.session)) continue;
		const permission = item.kind === "ued_permission";
		const id = permission ? message.tool : objectId;
		if (!id) continue;

		// 内外层会话不同时，保留原始 SDK 初始化行作为映射依据
		const init = message.innerLine && message.inner !== message.session ? frames[message.innerLine - 1] : undefined;
		const observation: TWindowObservation = { outer: message.session, session: message.inner || message.session, host, source, scope: stem,
			id, item, kind: permission ? "permission" : msg ? "message" : "tool", history: phase === "load",
			name: text(cc.toolName) || undefined, init: init ? record(init, source, "SDK 映射") : undefined };
		observations.push(observation);

		// 工具和消息立即参与后续增量合并，权限记录留到窗口解析结束后关联
		if (observation.kind !== "permission") byCall.set(key, observation);
		else if (phase !== "ambiguous") permissions.push(observation);
		if (observation.kind === "message") lastMessage = observation;
	}

	// 权限回复可能晚于工具终态，等到整个窗口完成配对再挂接，始终保留独立权限观察
	for (const permission of permissions) {
		const call = byCall.get(permission.scope + "/tool/" + permission.id);
		if (!call) continue;
		for (const tab of permission.item.lines) {
			call.item.lines.push({ ...tab, label: tab.label === "请求" ? "权限请求" : "权限应答" });
		}
		call.item.note = (call.item.note ?? "") + "权限应答与工具执行结果分别记录。";
	}
}
