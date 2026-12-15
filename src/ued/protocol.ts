import { protectLine } from "../replay/privacy.js";

type TFields = Record<string, unknown>;

export interface IFrame {
	/** 从 1 开始的物理行号 */
	line: number;
	/** 原始 UTF-8 文件中的行首字节偏移 */
	offset: number;
	/** 日志本地时钟距零时的毫秒数，无日期时不拼装绝对时间 */
	time?: number;
	/** 协议端点，缺头坏行只用空 channel 标明无法归属 */
	backend: "codex" | "claude";
	/** 文件内的后端和连接组合，不能跨窗口使用 */
	channel: string;
	/** 以宿主为视角的收发方向 */
	direction: "send" | "receive";
	/** 原始帧分类，缺失或损坏的正文单独隔离 */
	type: "Request" | "Response" | "Notification" | "Gap";
	/** 完整 RPC 方法名，异名响应须通过方向和结构复核 */
	method: string;
	/** 仅在响应标签被修正时保留原始值 */
	originalMethod?: string;
	/** 发起方向内的请求号，按字符串保留精度 */
	id?: string;
	/** 外层完整会话 ID，不取日志头的缩写 */
	session?: string;
	/** 同一连接、同一外层会话最近一次 SDK 初始化声明的内部 ID */
	inner?: string;
	/** 所采用的 SDK 初始化物理行，保留映射依据 */
	innerLine?: number;
	/** 唯一闭合区间的请求行，多候选时不设置 */
	phaseStart?: number;
	/** 成功闭合的 RPC 区间，多候选不强行分配 */
	phase?: "load" | "resume" | "prompt" | "ambiguous";
	/** 区间至少有一个端点依赖异名响应的结构判断 */
	phaseCandidate?: boolean;
	/** 同文件的另一端物理行号 */
	pair?: number;
	/** 工具声明、更新或权限请求及其回复引用的工具 ID */
	tool?: string;
	/** 正文的协议字段名 */
	kind?: "params" | "result" | "error";
	/** 已遮盖的正文对象，不含日志文本和外层字段名 */
	data: TFields;
	/** 展示时不可当作未经处理的原件 */
	masked: boolean;
	/** 协议头报告的 RPC 耗时，单位为毫秒 */
	duration?: number;
	/** 日志主动省略的大帧和无法解析的记录分开保留 */
	gap?: "elided" | "invalid";
}

const header = /^\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\] \[[^\]]+\] \[[^\]]+\] \[(claude-code|codex)#([\w.:-]{1,128})\] (→|←) /u;
const message = /^(Request|Response|Notification) '([\w./?-]{1,160})'(?: \(([\w.-]{1,128})\))?(?: \[session=[^\]]+\])?(?: in (\d+|\?)ms)?(?: ERROR)? (params|result|error)=([^\r\n]*)$/u;
const secret = /^(?:env|headers|cookie|.*(?:token|password|secret|api[_-]?key)|auth(?:orization|Status)?|account|credentials|.*instructions?|(?:system|developer)[_-]?prompt|base64|blob|image[_-]?data|reasoning|thought|__proto__|constructor|prototype)$/i;
const privateValue = /data:[\w.+/-]+;base64,|[A-Za-z0-9+/]{256}|<(?:system(?:-reminder)?|developer|instructions?)\b|\bBearer\s+[\w.-]+|"(?:password|api[_-]?key|access[_-]?token)"\s*:\s*"/i;
const hidden = "〔内容已遮盖〕";

/**
 * 未知对象形态不参与字段提取
 * @param value 任意协议值
 */
function fields(value: unknown): TFields {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TFields : {};
}

/**
 * 不用截断标识、遮盖占位符或控制字符构造关联
 * @param value 原生标识
 */
function identifier(value: unknown): string | undefined {
	return typeof value === "string" && /^[\w.:~-]{1,256}$/.test(value) ? value : undefined;
}

/**
 * 先沿用原生遮盖边界，再屏蔽 ACP 专属的思考帧、附件和配置
 * @param frame 当前物理观察
 * @param raw 仅包含 params、result 或 error 的原始 JSON
 */
function payload(frame: IFrame, raw: string): TFields {
	const safe = protectLine(raw);
	frame.masked = safe.masked;
	/**
	 * 保留公开协议类型，使隐藏块不会伪装成普通文本消息
	 * @param name 字段名
	 * @param value 当前字段值
	 */
	function scrub(name: string, value: unknown): unknown {
		if (value == null) return value;
		if (secret.test(name) || typeof value === "string" && privateValue.test(value)) {
			frame.masked = true;
			return hidden;
		}
		if (typeof value === "object") {
			const item = fields(value);
			if (item.sessionUpdate === "agent_thought_chunk") {
				frame.masked = true;
				return { sessionUpdate: item.sessionUpdate };
			}
			if (item.role === "system" || item.role === "developer" || item.type === "audio") {
				frame.masked = true;
				return hidden;
			}
		}
		return value;
	}
	const data = JSON.parse(safe.raw, scrub);
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid-frame");
	return data;
}

/**
 * 按完整头部切分一次，工具输出内再次出现的 params 或 result 都属于正文
 * @param raw 单行内容，不含换行
 * @param line 物理行号
 * @param offset 行首字节位置
 */
function decode(raw: string, line: number, offset: number): IFrame {
	const head = header.exec(raw);
	const frame: IFrame = { line, offset, channel: "", backend: head?.[5] === "claude-code" ? "claude" : "codex",
		direction: head?.[7] === "→" ? "send" : "receive", type: "Gap", method: "", data: {}, masked: true, gap: "invalid" };
	if (!head) return frame;
	frame.channel = head[5] + "#" + head[6];
	const hour = Number(head[1]), minute = Number(head[2]), second = Number(head[3]);
	if (hour < 24 && minute < 60 && second < 60) {
		frame.time = ((hour * 60 + minute) * 60 + second) * 1000 + Number((head[4] ?? "").padEnd(3, "0"));
	}
	const rest = raw.slice(head[0].length);
	if (/^<large frame \d+ bytes elided>$/.test(rest)) {
		frame.gap = "elided";
		return frame;
	}
	const match = message.exec(rest);
	if (!match) return frame;
	const [, type, method, id, duration, kind, data] = match;
	if ((type === "Response") === (kind === "params") || type !== "Notification" && !id) return frame;
	try {
		frame.data = payload(frame, data!);
	} catch {
		// 解码失败的行没有可用的正文，不能泄漏 JSON 错误片段或参与配对
		frame.masked = true;
		return frame;
	}
	delete frame.gap;
	frame.method = method!;
	frame.type = type as IFrame["type"];
	frame.kind = kind as IFrame["kind"];
	frame.id = id;
	if (duration && Number.isSafeInteger(Number(duration))) frame.duration = Number(duration);
	frame.session = identifier(frame.data.sessionId);
	frame.tool = identifier(fields(frame.data.update).toolCallId) ?? identifier(fields(frame.data.toolCall).toolCallId)
		?? identifier(frame.data.toolCallId);
	return frame;
}

/**
 * 响应标签和原始方法不一致时，必须核对响应结构与已发出的权限选项
 * @param request 已在同一连接内找到的反向请求
 * @param reply 当前响应
 */
function compatible(request: IFrame, reply: IFrame): boolean {
	if (reply.session && request.session && reply.session !== request.session) return false;
	const exact = request.method === reply.method;
	if (reply.kind !== "result") return exact;
	if (request.method === "session/prompt") return (exact || reply.method === "?") && !!identifier(reply.data.stopReason);
	if (request.method === "elicitation/create") {
		const action = reply.data.action;
		return (exact || reply.method === "?") && (action === "accept" || action === "decline" || action === "cancel");
	}
	if (request.method !== "session/request_permission") return exact;
	if (!exact && reply.method !== "?" && reply.method !== "session/prompt") return false;
	const answer = fields(reply.data.outcome);
	if (answer.outcome === "cancelled") return true;
	const options = request.data.options;
	if (answer.outcome !== "selected" || !identifier(answer.optionId) || !Array.isArray(options)) return false;
	let matches = 0;
	for (const item of options) if (fields(item).optionId === answer.optionId) matches++;
	return matches === 1;
}

/**
 * 独立维护每一发起方向的请求号空间，同号冲突不猜测归属
 * @param frames 当前文件按物理行排列的观察
 */
function pairFrames(frames: IFrame[]): void {
	const connections = new Map<string, Map<string, IFrame | null>>();
	for (const frame of frames) {
		if (!frame.id || (frame.type !== "Request" && frame.type !== "Response")) continue;
		const request = frame.type === "Request";
		let entries = connections.get(frame.channel);
		if (!entries || (request && frame.method === "initialize")) {
			entries = new Map();
			connections.set(frame.channel, entries);
		}
		const fromHost = request === (frame.direction === "send");
		const key = (fromHost ? ">" : "<") + frame.id;
		if (request) {
			entries.set(key, entries.has(key) ? null : frame);
			continue;
		}
		const start = entries.get(key);
		if (!start || !compatible(start, frame)) continue;
		entries.delete(key);
		if (start.method !== frame.method) {
			frame.originalMethod = frame.method;
			frame.method = start.method;
		}
		start.pair = frame.line;
		frame.pair = start.line;
		if (start.method === "session/new" && frame.kind === "result") start.session ??= frame.session;
		frame.session ??= start.session;
		frame.tool ??= start.tool;
	}
}

interface ISegment {
	/** 同一外层会话当前覆盖的闭合请求 */
	active: Set<IFrame>;
	/** 该外层会话最近一次 SDK 初始化证据 */
	init?: IFrame;
}

/**
 * 只有方向正确、成功闭合的三类请求提供回放或交互范围
 * @param start 请求端点
 * @param end 响应端点
 */
function interval(start: IFrame, end: IFrame): IFrame["phase"] {
	if (start.direction !== "send" || end.kind !== "result") return;
	switch (start.method) {
		case "session/load": return "load";
		case "session/resume": return "resume";
		case "session/prompt": return "prompt";
	}
}

/**
 * 扫描第二遍，将晚到的 RPC 端点回填至原来的行，并保留初始化分段
 * @param frames 已完成双向配对的观察
 */
function segments(frames: IFrame[]): void {
	const channels = new Map<string, Map<string, ISegment>>();
	for (const frame of frames) {
		if (frame.type === "Request" && frame.method === "initialize") channels.delete(frame.channel);
		if (!frame.session) continue;
		let sessions = channels.get(frame.channel);
		if (!sessions) {
			sessions = new Map();
			channels.set(frame.channel, sessions);
		}
		let scope = sessions.get(frame.session);
		if (!scope) {
			scope = { active: new Set() };
			sessions.set(frame.session, scope);
		}
		if (frame.type === "Request" && ["session/new", "session/load", "session/resume", "session/close"].includes(frame.method)) {
			scope.init = undefined;
		}
		if (frame.backend === "claude" && frame.type === "Notification" && frame.direction === "receive"
			&& frame.method === "_claude/sdkMessage") {
			const info = fields(frame.data.message);
			if (info.type === "system" && info.subtype === "init") {
				frame.inner = identifier(info.session_id);
				scope.init = frame.inner ? frame : undefined;
			}
		}
		frame.inner = scope.init?.inner;
		frame.innerLine = scope.init?.line;
		const peer = frame.pair ? frames[frame.pair - 1] : undefined;
		const start = frame.type === "Request" ? frame : peer;
		const end = frame.type === "Response" ? frame : peer;
		const phase = start && end && interval(start, end);
		if (start && end && phase) {
			frame.phase = phase;
			frame.phaseStart = start.line;
			frame.phaseCandidate = end.originalMethod ? true : undefined;
			if (start === frame) scope.active.add(start);
			else scope.active.delete(start);
		} else if (scope.active.size > 1) {
			frame.phase = "ambiguous";
		} else {
			const only = scope.active.values().next().value;
			if (!only) continue;
			frame.phase = only.phase;
			frame.phaseStart = only.line;
			frame.phaseCandidate = only.phaseCandidate;
		}
	}
}

/**
 * 在单个 ACP 日志内重建证据，末尾换行不创建额外记录
 * @param text 固定快照的 UTF-8 全文，保留原始换行
 */
export function parseProtocol(text: string): IFrame[] {
	const frames: IFrame[] = [];
	let offset = 0;
	for (let begin = 0; begin < text.length;) {
		const lf = text.indexOf("\n", begin);
		const end = lf < 0 ? text.length : lf;
		const row = text.slice(begin, end);
		const clean = row.endsWith("\r") ? row.slice(0, -1) : row;
		frames.push(decode(begin ? clean : clean.replace(/^\uFEFF/, ""), frames.length + 1, offset));
		offset += Buffer.byteLength(row) + 1;
		begin = end + 1;
	}
	pairFrames(frames);
	segments(frames);
	return frames;
}
