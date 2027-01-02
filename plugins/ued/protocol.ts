import { fields, type TFields, identifier, protectLine } from "./payload.js";

/** UED 支持关联的原生后端 */
export type TBackend = "claude" | "codex";

/** 日志中所有物理行都保留的来源和收发信息 */
interface IFrameHeader {
	/** 日志中的物理行号，从 1 开始 */
	line: number;

	/** 原始 UTF-8 文件中的行首字节偏移 */
	offset: number;

	/** 日志本地时钟距当天零时的毫秒数，如 `03:04:05.2` 对应 `11045200` */
	time?: number;

	/** 发送或接收该帧的原生后端，缺失连接标识时无法判定归属 */
	backend: TBackend;

	/** 当前日志内由后端原名和连接编号组成的标识，如 `claude-code#demo` */
	channel: string;

	/** 以宿主为视角的收发方向 */
	direction: "send" | "receive";
}

/** 经过敏感值处理的 ACP 正文 */
interface IPayload {
	/** 过滤敏感内容后的协议正文对象 */
	data: TFields;

	/** 帧内容是否已遮盖或无法还原 */
	masked: boolean;
}

/** 有效协议帧共享的方法、会话映射和区间信息 */
interface IMessage extends IFrameHeader, IPayload {
	/** 配对后使用的 RPC 方法名，如 `session/prompt` */
	method: string;

	/** 从协议正文或配对帧取得的完整外层会话 ID，如 `demo01` */
	session?: string;

	/** 同一连接和外层会话中最近一次 SDK 初始化声明的内层会话 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	inner?: string;

	/** 内层会话映射所依据的 SDK 初始化行号 */
	innerLine?: number;

	/** 唯一匹配的请求区间起始行号 */
	phaseStart?: number;

	/** 所属请求阶段，ambiguous 表示存在多个重叠区间 */
	phase?: "load" | "resume" | "prompt" | "ambiguous";

	/** 多个重叠区间的起始行号，无法唯一确认归属时保留 */
	phaseCandidates?: number[];

	/** 请求区间是否依赖对异名响应的结构校验 */
	phaseCandidate?: boolean;

	/** 工具声明、更新或权限往返关联的工具调用 ID，如 `call_demo01` */
	tool?: string;

	/** 日志标注的 RPC 耗时，单位为毫秒 */
	duration?: number;
}

/** 可以在同一连接内双向配对的 RPC 端点 */
interface IEndpoint extends IMessage {
	/** 同一连接和发起方向内的请求编号，以字符串保留原值，如 `0012` */
	id: string;

	/** 与当前帧配对的请求或响应的物理行号 */
	pair?: number;
}

/** 宿主或后端发起的请求 */
interface IRequestFrame extends IEndpoint {
	/** 帧类别 */
	type: "Request";

	/** 请求参数在日志中的正文字段 */
	kind: "params";
}

/** 对同一连接中反向请求的成功或错误应答 */
interface IResponseFrame extends IEndpoint {
	/** 帧类别 */
	type: "Response";

	/** 正文为成功结果或错误信息 */
	kind: "result" | "error";

	/** 校正响应标签前的原始方法名，如 `?` */
	originalMethod?: string;
}

/** 不参与请求配对的单向通知 */
interface INotification extends IMessage {
	/** 帧类别 */
	type: "Notification";

	/** 通知内容在日志中的正文字段 */
	kind: "params";

	/** 日志附带的可选编号，保留原始字符串 */
	id?: string;
}

/** 缺少有效协议正文的物理行，展示时仅保留日志头和缺失原因 */
interface IGap extends IFrameHeader {
	/** 帧类别 */
	type: "Gap";

	/** 缺失原因，区分宿主主动省略的大帧和无法解析的记录 */
	gap: "elided" | "invalid";

	/** 缺失记录没有可核验的方法名 */
	method: "";

	/** 空正文，避免损坏的 JSON 片段进入回放 */
	data: Record<string, never>;

	/** 无法还原的正文一律视为已遮盖 */
	masked: true;
}

/** 一个 ACP 日志物理行解析出的协议帧或缺失记录 */
export type TFrame = IRequestFrame | IResponseFrame | INotification | IGap;

/** 提取本地时钟、后端、连接编号和方向的日志头模式 */
const header = /^\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\] \[[^\]]+\] \[[^\]]+\] \[(claude-code|codex)#([\w.:-]{1,128})\] (→|←) /u;

/** 提取帧类别、方法名、请求编号、耗时和正文的消息模式 */
const message = /^(Request|Response|Notification) '([\w./?-]{1,160})'(?: \(([\w.-]{1,128})\))?(?: \[session=[^\]]+\])?(?: in (\d+|\?)ms)?(?: ERROR)? (params|result|error)=([^\r\n]*)$/u;

/** 窗口日志中各物理行的图片字段，空值表示原始记录仅保留占位 */
export type TFrameImages = Map<number, (string | undefined)[]>;

/**
 * 排除不能作为图片来源的私有容器
 * @param value 原始协议参数、更新或内容块
 */
function privateBlock(value: TFields): boolean {
	return value.role === "system" || value.role === "developer" || value.type === "thinking" || value.type === "redacted_thinking"
		|| !!(value.hidden || value.isHidden || value.isPrivate || value.isThinking);
}

/**
 * 从 ACP 提问、消息分片和工具返回中提取有明确类型的图片，不改动已遮盖的帧投影
 * @param frame 已通过协议格式检查的帧
 * @param raw 保留原始图片字段的参数 JSON
 * @param images 按物理行保存的临时图片表
 */
function readImages(frame: TFrame, raw: string, images: TFrameImages): void {
	const prompt = frame.type === "Request" && frame.direction === "send" && frame.method === "session/prompt";
	const notification = frame.type === "Notification" && frame.direction === "receive" && frame.method === "session/update";
	if ((!prompt && !notification) || !frame.masked && !raw.includes('"image"')) return;

	// 宿主可能将多个会话写入同一窗口，按物理行收集，待观察活动核对归属后才提交
	const data = fields(JSON.parse(raw));
	const update = fields(data.update);
	const event = update.sessionUpdate;
	const tool = event === "tool_call" || event === "tool_call_update";
	if (privateBlock(data) || privateBlock(update) ||
		!prompt && !tool && event !== "agent_message_chunk" && event !== "user_message_chunk") return;
	const content = prompt ? data.prompt : update.content;
	const values: (string | undefined)[] = [];
	for (const child of Array.isArray(content) ? content : [content]) {
		// 工具回执常用 content 外壳，其他嵌套结构和工具参数不解释为发送的图片
		const item = fields(child);
		const part = tool && item.type === "content" ? fields(item.content) : item;
		if (privateBlock(item) || privateBlock(part) || part.type !== "image") continue;
		const value = part.data;
		values.push(typeof value === "string" && /^(?:data:image\/[\w.+-]+;base64,)?[A-Za-z0-9+/]+={0,2}$/i.test(value) ? value : undefined);
	}
	if (values.length) images.set(frame.line, values);
}

/**
 * 解析并过滤协议正文，返回可展示的字段表和遮盖状态
 * @param raw `params`、`result` 或 `error` 等号后的 JSON 正文，如 `{"sessionId":"demo01"}`
 */
function payload(raw: string): IPayload {
	// 消息角色和思考分片只描述原始来源，不据此截断正文
	const { raw: safe, masked } = protectLine(raw);
	const data = JSON.parse(safe);
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid-frame");
	return { data, masked };
}

/**
 * 将单个日志行解析为协议帧，无法解析时保留缺失记录
 * @param raw 单行内容，不含换行
 * @param line 物理行号
 * @param offset 行首字节位置
 * @param images 打开会话时收集的图片，目录发现和普通协议检查省略
 */
function decode(raw: string, line: number, offset: number, images?: TFrameImages): TFrame {
	// 仅保留能从日志头核实的信息，损坏记录不带协议正文
	const head = header.exec(raw);
	const meta: IFrameHeader = { line, offset, channel: head ? head[5] + "#" + head[6] : "",
		backend: head?.[5] === "claude-code" ? "claude" : "codex", direction: head?.[7] === "→" ? "send" : "receive" };

	// 按后端和连接编号区分同一日志中的请求，时间只换算到当日毫秒数
	const hour = Number(head?.[1]), minute = Number(head?.[2]), second = Number(head?.[3]);
	const time = hour < 24 && minute < 60 && second < 60
		? ((hour * 60 + minute) * 60 + second) * 1000 + Number((head?.[4] ?? "").padEnd(3, "0")) : undefined;
	const timing = time === undefined ? {} : { time };
	const gap: IGap = { ...meta, type: "Gap", method: "", data: {}, masked: true, gap: "invalid", ...timing };
	if (!head) return gap;

	// 单独标记宿主主动省略的大帧，避免与损坏记录混淆
	const rest = raw.slice(head[0].length);
	if (/^<large frame \d+ bytes elided>$/.test(rest)) return { ...gap, gap: "elided" };

	// 只按帧头切分一次，工具输出中的 params 和 result 仍属于正文
	const match = message.exec(rest);
	if (!match) return gap;
	const [, type, method, id, duration, kind, rawData] = match;

	// 校验帧类别与正文字段，缺少编号的通知仍可独立展示
	if (!method || !rawData) return gap;
	let frame: TFrame;
	try {
		if (type === "Response" && id && (kind === "result" || kind === "error")) {
			frame = { ...meta, type, method, ...payload(rawData), ...timing, kind, id };
		} else if (type === "Request" && id && kind === "params") {
			frame = { ...meta, type, method, ...payload(rawData), ...timing, kind, id };
		} else if (type === "Notification" && kind === "params") {
			frame = { ...meta, type, method, ...payload(rawData), ...timing, kind, ...(id && { id }) };
		} else return gap;
	} catch {
		// 解码失败的行不泄漏 JSON 错误片段，也不参与配对
		return gap;
	}
	if (duration && Number.isSafeInteger(Number(duration))) frame.duration = Number(duration);

	// 从正文提取完整会话 ID 和工具调用 ID，忽略日志头的会话缩写
	const session = identifier(frame.data.sessionId);
	const tool = identifier(fields(frame.data.update).toolCallId) ?? identifier(fields(frame.data.toolCall).toolCallId)
		?? identifier(frame.data.toolCallId);
	if (session) frame.session = session;
	if (tool) frame.tool = tool;
	if (images) readImages(frame, rawData, images);
	return frame;
}

/**
 * 判断响应是否符合对应请求的方法和结果格式
 * @param request 已在同一连接内找到的反向请求
 * @param reply 当前响应
 */
function compatible(request: IRequestFrame, reply: IResponseFrame): boolean {
	// 双方都声明会话时，先排除跨会话响应
	if (reply.session && request.session && reply.session !== request.session) return false;
	const exact = request.method === reply.method;

	// 错误响应只按原方法配对，正常结果还需检查特定方法的返回结构
	if (reply.kind !== "result") return exact;

	// 标签未知的交互和询问响应分别以停止原因和用户操作核验
	if (request.method === "session/prompt") return (exact || reply.method === "?") && !!identifier(reply.data.stopReason);
	if (request.method === "elicitation/create") {
		const action = reply.data.action;
		return (exact || reply.method === "?") && (action === "accept" || action === "decline" || action === "cancel");
	}

	// 权限响应允许未知标签或误标为提示请求，其他方法要求同名
	if (request.method !== "session/request_permission") return exact;
	if (!exact && reply.method !== "?" && reply.method !== "session/prompt") return false;

	// 取消操作无需选项，选择操作必须唯一命中原请求中的选项 ID
	const answer = fields(reply.data.outcome);
	if (answer.outcome === "cancelled") return true;
	const options = request.data.options;
	if (answer.outcome !== "selected" || !identifier(answer.optionId) || !Array.isArray(options)) return false;
	let matches = 0;
	for (const item of options) if (fields(item).optionId === answer.optionId) matches++;
	return matches === 1;
}

/**
 * 在同一连接内配对双向 RPC 请求和响应
 * @param frames 按物理行顺序排列的当前日志帧
 */
function pairFrames(frames: TFrame[]): void {
	const connections = new Map<string, Map<string, IRequestFrame | null>>();
	for (const frame of frames) {
		if (frame.type !== "Request" && frame.type !== "Response") continue;
		const request = frame.type === "Request";
		let entries = connections.get(frame.channel);

		// 连接重新初始化后清除旧请求，避免新旧请求号相互干扰
		if (!entries || (request && frame.method === "initialize")) {
			entries = new Map();
			connections.set(frame.channel, entries);
		}

		// 按发起方向区分同号请求，响应使用反向规则还原发起方
		const fromHost = request === (frame.direction === "send");
		const key = (fromHost ? ">" : "<") + frame.id;
		if (request) {
			// 未结束的请求号再次出现时标记为冲突，不再猜测响应归属
			entries.set(key, entries.has(key) ? null : frame);
			continue;
		}

		// 只有唯一且结构兼容的请求才能消费当前响应
		const start = entries.get(key);
		if (!start || !compatible(start, frame)) continue;
		entries.delete(key);

		// 只在唯一配对后补全会话和工具标识
		if (start.method === "session/new" && frame.kind === "result" && frame.session) start.session ??= frame.session;
		if (start.session) frame.session ??= start.session;
		if (start.tool) frame.tool ??= start.tool;

		// 保留原始响应标签，并用已核验的请求方法标注配对结果
		if (start.method !== frame.method) {
			frame.originalMethod = frame.method;
			frame.method = start.method;
		}

		// 双向保存物理行号，新建会话还需将响应分配的会话 ID 补回请求
		start.pair = frame.line;
		frame.pair = start.line;
	}
}

/** 同一连接和外层会话在扫描到当前行时的请求区间与 SDK 映射 */
interface ISegment {
	/** 覆盖当前行且已找到成功响应的请求集合 */
	active: Set<IRequestFrame>;

	/** 当前仍然有效的 SDK 初始化帧 */
	init?: INotification;
}

/**
 * 判断一次请求和响应所界定的会话阶段
 * @param start 请求端点
 * @param end 响应端点
 */
function interval(start: IRequestFrame, end: IResponseFrame): IMessage["phase"] {
	// 只使用宿主发起且成功结束的加载、恢复和提问请求
	if (start.direction !== "send" || end.kind !== "result") return;
	switch (start.method) {
		case "session/load": return "load";
		case "session/resume": return "resume";
		case "session/prompt": return "prompt";
	}
}

/**
 * 为每帧标注所属的请求区间和内层 SDK 会话
 * @param frames 已完成双向配对的协议帧
 */
function segments(frames: TFrame[]): void {
	const channels = new Map<string, Map<string, ISegment>>();
	for (const frame of frames) {
		// 连接重新初始化时清空该连接上的所有会话范围
		if (frame.type === "Request" && frame.method === "initialize") channels.delete(frame.channel);
		if (frame.type === "Gap" || !frame.session) continue;

		// 分别为每条连接和每个外层会话维护请求区间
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

		// 会话新建、加载、恢复或关闭时，先清除旧的 SDK 映射
		if (frame.type === "Request" && ["session/new", "session/load", "session/resume", "session/close"].includes(frame.method)) {
			delete scope.init;
		}

		// 只接受 Claude Code 返回的 SDK 系统初始化通知作为内层会话依据
		if (frame.backend === "claude" && frame.type === "Notification" && frame.direction === "receive"
			&& frame.method === "_claude/sdkMessage") {
			const info = fields(frame.data.message);
			if (info.type === "system" && info.subtype === "init") {
				const inner = identifier(info.session_id);
				if (inner) {
					frame.inner = inner;
					scope.init = frame;
				} else delete scope.init;
			}
		}

		// 沿用最近一次有效初始化，并保留用于复核的物理行号
		if (scope.init?.inner) {
			frame.inner = scope.init.inner;
			frame.innerLine = scope.init.line;
		}

		// 通过预先配对的行号找到完整区间，使晚到的响应也能界定此前的事件
		const peer = frame.type !== "Notification" && frame.pair ? frames[frame.pair - 1] : undefined;
		const start = frame.type === "Request" ? frame : peer;
		const end = frame.type === "Response" ? frame : peer;
		const phase = start?.type === "Request" && end?.type === "Response" && interval(start, end);

		// 请求端点开启区间，响应端点结束区间，两端都记录配对依据
		if (phase) {
			frame.phase = phase;
			frame.phaseStart = start.line;
			if (end.originalMethod) frame.phaseCandidate = true;
			if (start === frame) scope.active.add(start);
			else scope.active.delete(start);
		} else if (scope.active.size > 1) {
			// 多个请求同时覆盖这一帧时保留歧义
			frame.phase = "ambiguous";
			frame.phaseCandidates = Array.from(scope.active, request => request.line);
		} else {
			// 区间内的普通帧继承唯一活动请求的阶段和起始位置
			const only = scope.active.values().next().value;
			if (!only) continue;
			if (only.phase) frame.phase = only.phase;
			frame.phaseStart = only.line;
			if (only.phaseCandidate) frame.phaseCandidate = true;
		}
	}
}

/**
 * 按物理行解析一份 ACP 日志，返回带配对和会话信息的协议帧
 * @param text 窗口日志的 UTF-8 全文，保留原始换行
 * 单行如 `[03:04:05] [info] [renderer:3] [claude-code#demo] ← Response 'session/load' (1) result={}`
 * @param images 仅打开时提供的临时图片表，避免将图片内容写入协议帧证据
 */
export function parseProtocol(text: string, images?: TFrameImages): TFrame[] {
	const frames: TFrame[] = [];
	let offset = 0;

	// 逐行推进游标，末尾换行不产生额外记录
	for (let begin = 0; begin < text.length;) {
		const lf = text.indexOf("\n", begin);
		const end = lf < 0 ? text.length : lf;
		const row = text.slice(begin, end);

		// 解析时去掉行末回车和文件开头的字节顺序标记
		const clean = row.endsWith("\r") ? row.slice(0, -1) : row;
		frames.push(decode(begin ? clean : clean.replace(/^\uFEFF/, ""), frames.length + 1, offset, images));

		// 按原始 UTF-8 字节数累计偏移，计入换行分隔符
		offset += Buffer.byteLength(row) + 1;
		begin = end + 1;
	}

	// 先配对双向请求，再用完整区间标注会话阶段
	pairFrames(frames);
	segments(frames);
	return frames;
}

/**
 * 快速扫描目录所需的唯一会话、SDK 初始化与创建响应，不缓存提示或工具全文
 * @param text 完整窗口日志
 */
export function catalogFrames(text: string): TFrame[] {
	const frames: TFrame[] = [];
	const seen = new Set<string>();
	for (let begin = 0; begin < text.length;) {
		const lf = text.indexOf("\n", begin);
		const row = text.slice(begin, lf < 0 ? text.length : lf).replace(/\r$/, "").replace(/^\uFEFF/, "");
		begin = lf < 0 ? text.length : lf + 1;
		const prefix = header.exec(row);
		if (!prefix) continue;
		const match = message.exec(row.slice(prefix[0].length));
		if (!match?.[6]) continue;
		const [, type, method] = match;

		// 新建请求与其响应需要核对完整配对，保留其他请求的编号以检测冲突
		if (type !== "Notification" || method === "_claude/sdkMessage") {
			const frame = decode(row, frames.length + 1, 0);
			if (frame.type === "Gap") continue;
			const info = fields(frame.data.message);
			if (frame.type === "Notification" && frame.direction === "receive" && frame.backend === "claude"
				&& method === "_claude/sdkMessage" && info.type === "system" && info.subtype === "init") {
				const inner = identifier(info.session_id);
				if (inner) frame.inner = inner;
			}
			const { sessionId, stopReason, action, outcome, options } = frame.data;
			frame.data = { sessionId, stopReason, action, outcome, options };
			frames.push(frame);
			continue;
		}

		// 普通更新只需要顶层完整会话 ID，不能依据文本内部的同名字段或窗口缩写归属
		if (!match[6].includes('"sessionId"')) continue;
		try {
			const session = identifier(JSON.parse(match[6])?.sessionId);
			const key = prefix[5] + "~" + session;
			if (!session || seen.has(key)) continue;
			seen.add(key);
			const frame = decode(row, frames.length + 1, 0);
			if (frame.type !== "Gap") {
				frame.data = {};
				frames.push(frame);
			}
		} catch {
			// 损坏的帧留待窗口诊断展示
		}
	}
	pairFrames(frames);
	return frames;
}
