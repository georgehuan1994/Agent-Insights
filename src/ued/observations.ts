import type { IEntry, IOrigin, IRecordLine, IReplay, IRound } from "../replay/model.js";
import { providers } from "../web/providers.js";
import type { IFrame } from "./protocol.js";
import { validId, type IWindowLog } from "./catalog.js";

export interface IObservation {
	/** 外层归属范围 */
	outer: string;
	/** 内层身份仅在初始化所属区间内成立 */
	session: string;
	/** 协议层对象标识，不等同于物理记录 */
	id: string;
	/** 声明、文本和文件分用不同的匹配规则 */
	kind: "tool" | "message" | "change" | "permission";
	/** 页面中的一次有范围观察 */
	item: IEntry;
	/** 所属位置或宿主分片 */
	source: string;
	/** 关联到完整会话的入口 */
	host: string;
	/** 历史更新不能覆盖执行状态 */
	history?: boolean;
	/** Claude Code 对工具名称的显式说明 */
	name?: string;
	/** 补丁中的路径，只参与比较 */
	path?: string;
	/** 明确提供的结构化补丁 */
	patch?: unknown[];
	/** 在原始日志中声明的内层映射 */
	init?: IRecordLine;
	/** 单条权限往返或变更分片关联到同一工具后仍各自可定位 */
	related?: IRecordLine[];
	/** 仅在同一连接与调用区间内挂接权限观察 */
	scope?: string;
	/** 文件列表项汇集同一文件各批次的原生证据 */
	fileEntry?: IEntry;
}

/**
 * 按需将来源挂入当前快照，保留已有的原生文件短名
 * @param replay 目标视图
 * @param origin 新增来源
 */
export function addSource(replay: IReplay, origin: IOrigin): string {
	const existing = replay.files.find((f) => f.path === origin.path);
	if (existing) {
		existing.last = Math.max(existing.last, origin.last);
		return existing.label;
	}
	replay.files.push(origin);
	return origin.label;
}

/**
 * 仅按已验证的会话和本机来源构造导航
 * @param item 需要展示入口的观察
 * @param label 文案
 * @param target 目录标识
 * @param at 可选物理行定位
 * @param provider 应用注册的来源
 */
export function jump(item: IEntry, label: string, target: string, at = "", provider: keyof typeof providers = "ued"): void {
	if (!/^[a-zA-Z0-9_~-]+$/.test(target)) return;
	const href = "#" + providers[provider].path + "/" + target + (at ? "?at=" + encodeURIComponent(at) : "");
	const links = item.links ??= [];
	if (!links.some((link) => link.href === href)) links.push({ label, href });
}

/**
 * 只有普通对象可提供协议字段
 * @param value 记录中的未知值
 */
function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * 只从已经遮盖的公开字段抽取短文本
 * @param value 任意协议字段
 */
function text(value: unknown): string {
	return typeof value === "string" ? value.slice(0, 8192) : "";
}

/**
 * 多个正文块保留顺序，媒体、思考和配置不进入摘要
 * @param value ACP 文本块或块数组
 */
function content(value: unknown): string {
	const blocks = Array.isArray(value) ? value : [value];
	return blocks.map((b) => fields(b).type === "text" ? text(fields(b).text) : "").join("").slice(0, 8192);
}

/**
 * 保存真实行和日志标注，推断结果与原始方法名并列
 * @param frame 解析后的只读记录
 * @param source 相应日志文件短名
 * @param label 证据页签
 */
function record(frame: IFrame, source: string, label: string): IRecordLine {
	const { data, kind, originalMethod, method, ...header } = frame;
	const raw = JSON.stringify({ ...header, method: originalMethod ?? method,
		matchedMethod: originalMethod ? method : undefined, [kind ?? "gapInfo"]: data });
	return { source, line: frame.line, offset: frame.offset, label, raw, masked: frame.masked, projected: true };
}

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
 * 生成一条有来源的标题和安全摘要，未识别的通知保留其原始名称
 * @param frame 帧头与已遮盖的正文
 * @param event 通知类型或方法
 * @param tool 工具声明或局部更新
 */
function describe(frame: IFrame, event: string, tool: boolean): Pick<IEntry, "title" | "text" | "kind"> {
	const data = frame.data;
	const u = fields(data.update);
	const inner = frame.inner && frame.inner !== frame.session;
	if (frame.type === "Gap") return { kind: "ued_gap", title: frame.gap === "elided" ? "宿主省略了大帧" : "记录无法解析", text: "缺少可复核的协议正文" };
	if (frame.method === "session/request_permission") {
		return { kind: "ued_permission", title: "权限请求", text: text(fields(data.toolCall).title) || frame.tool || "" };
	}
	if (tool) {
		const cc = fields(fields(u._meta).claudeCode);
		return { kind: "ued_tool", title: (event === "tool_call_update" ? "独立更新 · " : "") + (text(cc.toolName) || text(u.name) || text(u.kind) || "工具"),
			text: text(u.title) || frame.tool || "" };
	}
	const title = Object.hasOwn(events, event) ? events[event]! : event;
	if (event === "agent_message_chunk" || event === "user_message_chunk") {
		return { kind: "ued_message", title, text: content(u.content) || "非文本消息" };
	}
	const summary = event === "session/prompt" ? content(data.prompt) : event === "_claude/sdkMessage" && inner
		? "外层 " + frame.session + " → SDK " + frame.inner : frame.session || frame.channel;
	return { kind: frame.phase === "load" ? "ued_history" : "ued_session", title, text: summary };
}

/**
 * 根据完整会话、连接和请求范围聚合一份窗口中的增量，保留每次历史展示
 * @param replay 宿主时间线
 * @param log 本次枚举的窗口
 * @param frames 仅属于该日志的帧
 * @param target 目标会话键或窗口键
 * @param observations 用于原生关联的有限观察集合
 */
export function appendWindow(replay: IReplay, log: IWindowLog, frames: IFrame[], target: string, observations: IObservation[]): void {
	const window = log.id === target;
	const relevant = new Set<string>();
	for (const f of frames) {
		if (f.backend + "~" + f.session === target || f.backend + "~" + f.inner === target) relevant.add(f.channel);
	}
	const source = addSource(replay, { label: log.label, path: log.path, thread: log.id, first: 1, last: frames.length });
	const byCall = new Map<string, IObservation>();
	const exchange = new Map<number, IEntry>();
	const permissions: IObservation[] = [];
	let lastMessage: IObservation | undefined;
	let round: IRound | undefined;
	let lastGroup = "";
	for (const f of frames) {
		const host = f.backend + "~" + f.session;
		const scope = window || target === host || f.inner && f.backend + "~" + f.inner === target;
		if (!scope && !(relevant.has(f.channel) && f.method === "initialize")) continue;
		const update = fields(f.data.update);
		const event = text(update.sessionUpdate) || f.method;
		const stem = [f.channel, f.session, f.phaseStart ?? f.phase, f.innerLine].join("/");
		const group = [f.channel, f.session, f.phaseStart ?? f.phase].join("/");
		const cc = fields(fields(update._meta).claudeCode);
		const reply = f.type === "Response" && f.pair ? exchange.get(f.pair) : undefined;
		if (reply) {
			reply.lines.push(record(f, source, f.originalMethod ? "应答 · 方向核对" : "应答"));
			const outcome = fields(f.data.outcome);
			reply.status = f.kind === "error" ? "请求失败" : text(f.data.stopReason) || text(outcome.optionId) || text(outcome.outcome) || "已响应";
			if (f.originalMethod) reply.note = "响应标签取自原日志，使用同连接、反向请求编号和结果结构复核配对。";
			else reply.duration = f.duration;
			continue;
		}
		const tool = event === "tool_call" || event === "tool_call_update";
		const msg = event === "agent_message_chunk" || event === "user_message_chunk";
		const objectId = tool ? f.tool : msg ? text(update.messageId) : undefined;
		const key = stem + "/" + (tool ? "tool" : event) + "/" + objectId;
		const existing = objectId && f.phase !== "ambiguous" ? byCall.get(key) : undefined;
		if (existing && (event === "tool_call_update" || msg && existing === lastMessage)) {
			const item = existing.item;
			if (msg) item.text = (item.text + content(update.content)).slice(0, 64000);
			const response = fields(cc.toolResponse);
			if (Array.isArray(response.structuredPatch)) existing.patch = response.structuredPatch;
			existing.path = text(response.filePath) || existing.path;
			if (text(update.status)) item.status = text(update.status);
			item.lines.push(record(f, source, msg ? "分块" : existing.patch && response.structuredPatch ? "补丁" : update.status ? "状态" : "增量"));
			continue;
		}
		const kind = f.phase === "load" || f.phase === "prompt" || f.phase === "resume" ? f.phase : "session";
		if (!round || group !== lastGroup) {
			const name = { load: "历史加载", prompt: "交互", resume: "连接恢复", session: f.phase === "ambiguous" ? "请求区间重叠" : "会话观察" }[kind];
			round = { id: source + "-" + f.line, source, kind, title: source + " · " + (f.backend === "claude" ? "Claude" : "Codex") + " · " + name, entries: [] };
			replay.rounds.push(round);
			lastGroup = group;
		}
		const item: IEntry = { key: source + "-" + f.line, ...describe(f, event, tool),
			clock: f.time === undefined ? undefined : new Date(f.time).toISOString().slice(11, 19),
			lines: [record(f, source, tool ? "工具" : msg ? "分块" : f.type === "Request" ? "请求" : "观察")] };
		if (f.type === "Request") {
			exchange.set(f.line, item);
			item.status = "未见响应";
		}
		if (tool) item.status = text(update.status) || undefined;
		if (f.phase === "load") item.note = "历史加载区间内的展示，不能据此增加执行次数。";
		if (f.phase === "ambiguous") item.note = "同一会话的请求区间交叠，无法唯一分配。";
		if (f.phaseCandidate) item.note = "按双向请求与结果结构补配的请求范围。";
		if (window && validId(f.session)) jump(item, "查看宿主会话", host, source + ":" + f.line);
		else if (!window) jump(item, "查看所在窗口", log.id, source + ":" + f.line);
		round.entries.push(item);
		lastMessage = undefined;
		if (!validId(f.session)) continue;
		const permission = item.kind === "ued_permission";
		const id = permission ? f.tool : objectId;
		if (!id) continue;
		const init = f.innerLine && f.inner !== f.session ? frames[f.innerLine - 1] : undefined;
		const observation: IObservation = { outer: f.session, session: f.inner || f.session, host, source, scope: stem,
			id, item, kind: permission ? "permission" : msg ? "message" : "tool", history: f.phase === "load",
			name: text(cc.toolName) || undefined, init: init ? record(init, source, "SDK 映射") : undefined };
		observations.push(observation);
		if (!permission) byCall.set(key, observation);
		else if (f.phase !== "ambiguous") permissions.push(observation);
		if (msg) lastMessage = observation;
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
