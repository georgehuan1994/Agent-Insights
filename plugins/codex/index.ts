import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import pluginPackage from "./package.json" with { type: "json" };
import { localized, messages, translations } from "./translations.js";
import { definePlugin, localizePreview, redactSecrets, redactValues, type IEntity, type IEntryPoint, type IEvidenceRef, type IPluginContext, type ITraceBatch } from "@agent-insights/sdk";
import { activeChild, catalog, history, HistoryError, string, type IHistoryLine, type ISegment } from "./catalog.js";
import { prepare } from "./semantics.js";
import { messageParts, settingsContext, toolContext, type IContext } from "./context.js";
import { imageBlock, registerImage, registerMessageImages, toolImages, toolImageSignature, visibleSource, type TMessageImages } from "./images.js";
import { WorldState } from "./world.js";
import { checkpoint, resolveCompactions, type IRetained } from "./compaction.js";

/** 单个线程已完成本地核验、尚未交付的追踪 */
type TTrace = Required<ITraceBatch>;

/**
 * 只记录本条原生事件已提供的显示属性，嵌套载荷原样交付
 * @param values 由解析器选取的字段
 */
function attributesOf(values: Record<string, unknown>) {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

/** 单线程关联索引，每个键保留所有候选 */
type TCandidates = Map<string, IEntity[]>;

/**
 * 将一个对象加入关联候选集合
 * @param index 当前线程的候选索引
 * @param key 原生关联键
 * @param entity 具有该键的活动
 */
function add(index: TCandidates, key: string, entity: IEntity) {
	const values = index.get(key) ?? [];
	values.push(entity);
	index.set(key, values);
}

/**
 * 为单条活动保存相应字段与来源，保持物理文件和行号不变
 * @param ref 原始行
 * @param projection 可公开的结构字段
 */
function project(ref: IEvidenceRef, projection: unknown): IEvidenceRef {
	return { ...ref, raw: JSON.stringify(projection), projected: true };
}

/**
 * 剥离与图片查看服务分开处理的二进制数据，保留指令、配置、环境和工具参数
 * @param value 当前证据或入参中待处理的字段
 */
function readable(value: any): any {
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(readable);
	if (imageBlock(value) || value.type === "base64" || value.type === "redacted_thinking") return { type: value.type };

	// 生成结果和推理签名只对声明该类型的记录省略，不能影响业务对象的 result 或 signature
	const generated = value.type === "image_generation_call" || value.type === "ImageGeneration";
	const reasoning = value.type === "thinking" || value.type === "reasoning";
	return Object.fromEntries(Object.entries(value).filter(([key]) =>
		!["encrypted_content", "image_url", "images", "local_images"].includes(key)
		&& !(generated && (key === "result" || key === "saved_path"))
		&& !(reasoning && key === "signature")
	).map(([key, field]) => [key, readable(field)]));
}

/**
 * 保留记录中未参与摘要的可读字段，避免把完整载荷再写入列表属性
 * @param ref 记录的物理位置
 * @param value 原始记录或对应的单个条目
 */
function sourceEvidence(ref: IEvidenceRef, value: unknown): IEvidenceRef {
	const evidence = project(ref, redactValues(readable(value)));
	if (evidence.raw?.includes("〔内容已遮盖〕")) evidence.masked = true;
	return evidence;
}

/**
 * 读取非负数值，缺失或无效时保留未知
 * @param value 时间、耗时或 Token 数
 */
function number(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 两类用户消息的相邻双写候选，遇到任意其他记录即失效 */
interface INearbyMessage {
	/** 已写入的用户消息 */
	entity: IEntity;

	/** 是否来自已完成的条目 */
	item: boolean;

	/** 仅暂留至下一行的图片块，配对时按各自的实际来源登记 */
	images?: TMessageImages;
}

/**
 * 从模型消息或已完成条目确定消息角色
 * @param value 原始日志行
 * @returns 消息角色，非消息记录返回空值
 */
function messageRole(value: any): string | undefined {
	const p = value?.payload;
	if (value?.type === "response_item" && p?.type === "message") return string(p.role) ?? "unknown";
	if (value?.type !== "event_msg" || p?.type !== "item_completed") return;
	if (p.item?.type === "UserMessage") return "user";
	if (p.item?.type === "AgentMessage") return "assistant";
}

/**
 * 核对相邻用户记录是否符合模型消息和客户端条目分别分配标识的双写格式
 * @param left 较早写入的日志行，首行之前为空
 * @param right 当前用户消息所在的日志行
 */
function pairedInput(left: any, right: any): boolean {
	if (messageRole(left) !== "user" || left.type === right.type) return false;
	const input = left.type === "response_item" ? left.payload : right.payload;
	const completed = left.type === "event_msg" ? left.payload : right.payload;
	const meta = input.internal_chat_message_metadata_passthrough;
	const item = completed.item;
	if (!visibleSource(input) || !visibleSource(item)) return false;

	// 仅接受已知的两种标识空间，两侧都需明确声明同一轮次
	if (!/^msg_[\w-]+$/.test(string(input.id) ?? "") || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(string(item.id) ?? "")) return false;
	if (!string(meta?.turn_id) || completed.turn_id !== meta.turn_id || (input.turn_id && input.turn_id !== meta.turn_id)) return false;

	// 写入动作可相差数毫秒，超过 50 毫秒或缺少有效时间时保留独立记录
	const a = number(Date.parse(string(left.timestamp) ?? ""));
	const b = number(Date.parse(string(right.timestamp) ?? ""));
	if (a === undefined || b === undefined || Math.abs(a - b) > 50) return false;

	// 对照每个文本块及来源，避免换行拼接后看起来相同的两次提交被合并
	const kinds = meta.content_item_kinds;
	const model = input.content, client = item.content;
	if (!Array.isArray(kinds) || !Array.isArray(model) || !Array.isArray(client) || !kinds.length || kinds.length !== model.length) return false;

	/**
	 * 逐字核对两侧同一位置的用户正文
	 * @param i 模型侧内容块下标，从 0 开始
	 * @param j 客户端内容块下标，从 0 开始
	 */
	const sameText = (i: number, j: number) => kinds[i] === "user.text" && model[i]?.type === "input_text" && client[j]?.type === "text"
		&& typeof model[i].text === "string" && model[i].text === client[j].text && !/^\s*<\/?image(?:\s|>|$)/i.test(model[i].text);

	// 每张本机图片对应模型侧的开标签、图片和闭标签，逐项核对顺序、编号与原始路径
	let i = 0, serial = 0;
	for (const [j, block] of client.entries()) {
		if (sameText(i, j)) {
			i++;
			continue;
		}
		serial++;
		const path = string(block?.path);

		// Codex Desktop 既有以用户文本标记的图片标签，也有专用包装标记，同一张图的开闭标签必须同源
		const wrapper = kinds[i];
		if ((wrapper !== "user.text" && wrapper !== "images.wrapper") || kinds[i + 2] !== wrapper) return false;
		if (block?.type !== "local_image" || !path || /["\r\n]/.test(path)
			|| !visibleSource(block) || !visibleSource(model[i + 1])
			|| model[i]?.type !== "input_text" || model[i].text !== '<image name=[Image #' + serial + '] path="' + path + '">'
			|| kinds[i + 1] !== "user.image" || model[i + 1]?.type !== "input_image"
			|| model[i + 2]?.type !== "input_text" || model[i + 2].text !== "</image>") return false;
		i += 3;
	}
	return i === model.length;
}

/**
 * 依据物理段和已核验的子代理复制边界确定原始线程
 * @param row 携带原物理片段的记录
 * @param thread 当前入口的逻辑线程
 * @param boundary 子代理在本段开始独立记录的序号
 * @param parent 复制前缀的父线程
 */
function streamOf(row: IHistoryLine, thread: string, boundary: number, parent?: string) {
	if (row.segment.thread !== thread || !(row.value?.ordinal < boundary)) return row.segment.thread;
	return parent ?? "unknown/" + row.segment.physical;
}

/**
 * 核对轮次边界与消息标识的唯一性，避免后出现的冲突记录被误配
 * @param rows 当前线程的可见历史流
 * @param thread 当前线程 ID
 * @param boundary 继承历史结束后的首个有效序号
 * @param parent 复制前缀的父线程
 */
async function boundaries(rows: AsyncIterable<IHistoryLine>, thread: string, boundary: number, parent?: string) {
	const starts = new Map<string, number>();
	const ends = new Map<string, number>();
	const open = new Map<string, Set<string>>();
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	const inputs = new Set<number>();
	const generations = new Map<string, [index: number, priority: number]>();
	const generated = new Set<number>();
	const outputs = new Set<string>();
	const executions = new Map<number, string>();
	let count = 0;
	let conflict = false;
	let prior;
	for await (const row of rows) {
		const { value } = row;
		const stream = streamOf(row, thread, boundary, parent);
		const active = open.get(stream) ?? new Set<string>();
		open.set(stream, active);
		const i = count++;
		const left = prior;
		prior = undefined;
		const p = value?.payload;
		if (value?.ordinal < boundary && p?.thread_id === thread) conflict = true;
		if (!p || p.thread_id && p.thread_id !== stream) continue;

		// 与正式解析使用同一轮次边界，分别检查模型消息和完成条目两侧
		if (value.type === "event_msg" && p.turn_id) {
			const table = ["task_started", "turn_started"].includes(p.type) ? starts :
				["task_complete", "turn_complete", "turn_aborted"].includes(p.type) ? ends : undefined;
			const key = JSON.stringify([stream, p.turn_id]);
			if (table) table.set(key, (table.get(key) ?? 0) + 1);
			if (table === starts) active.add(p.turn_id);
			if (table === ends) active.delete(p.turn_id);
		}
		const turn = string(p.turn_id) ?? string(p.internal_chat_message_metadata_passthrough?.turn_id)
			?? (active.size === 1 ? active.values().next().value : undefined);
		const id = string(value.type === "event_msg" ? p.item?.id : p.id);

		// 仅凭同轮明确调用键和整组图片一致确认 MCP 双写，不将执行项 ID 猜作调用 ID
		const result = value.type === "response_item" && (p.type === "function_call_output" || p.type === "custom_tool_call_output");
		const mcp = value.type === "event_msg" && p.type === "item_completed" && p.item?.type === "McpToolCall";
		if (turn && (result || mcp) && visibleSource(p)) {
			const call = (mcp ? string(p.item.call_id) : undefined) ?? string(p.call_id);
			const signature = call && toolImageSignature(mcp ? p.item.aggregated_output ?? p.item.result : p.output);
			if (signature) {
				const key = JSON.stringify([stream, turn, call, signature]);
				if (mcp) executions.set(i, key);
				else outputs.add(key);
			}
		}

		// 同一生图结果可能在两侧重复写入，只记录最完整一行的位置，不在两遍扫描之间留存图片
		const generation = value.type === "response_item" && p.type === "image_generation_call" ? p :
			value.type === "event_msg" && p.type === "item_completed" && p.item?.type === "ImageGeneration" ? p.item : undefined;
		if (generation && visibleSource(generation) && (!generation.status || generation.status === "completed")) {
			const key = JSON.stringify([stream, turn, id]);
			const priority = string(generation.result) ? 2 : string(generation.saved_path) ? 1 : 0;
			const existing = id && generations.get(key);
			if (existing && existing[1] >= priority) continue;
			if (existing) generated.delete(existing[0]);
			if (id) generations.set(key, [i, priority]);
			generated.add(i);
			continue;
		}
		const role = messageRole(value);
		if (!role || !id) continue;
		const key = JSON.stringify([stream, turn, role, id]);
		const side = value.type + key;
		if (seen.has(side)) duplicates.add(key);
		seen.add(side);

		// 记录候选对的第二行，解析时排除可以向前或向后同时配对的用户短句
		if (role === "user") {
			if (pairedInput(left, value)) inputs.add(i);
			prior = value;
		}
	}
	const repeated = new Set<number>();
	for (const [index, key] of executions) if (outputs.has(key)) repeated.add(index);
	return { starts, ends, duplicates, seen, inputs, generated, repeated, count, conflict: conflict || boundary > count };
}

/**
 * 保留工具参数的原始文本，能解析时提供结构化值
 * @param input 函数调用 arguments 或自定义工具 input
 */
function args(input: unknown) {
	if (typeof input !== "string") return input;
	try {
		return JSON.parse(input);
	} catch {
		return input;
	}
}

/**
 * 解析执行条目的结果及原生计时，起点未知时不以日志写入时间补齐
 * @param payload 条目完成通知
 */
function execution(payload: any): Partial<IEntity> {
	const item = payload.item;
	const start = number(payload.started_at_ms);
	const end = number(payload.completed_at_ms);
	const secs = number(item.duration?.secs);
	const duration = start !== undefined && end !== undefined && end >= start ? end - start
		: number(item.duration_ms) ?? (secs === undefined ? undefined : secs * 1000 + (number(item.duration.nanos) ?? 0) / 1e6);
	const status = string(item.status)?.toLowerCase();
	const outcome = status === "declined" || status === "denied" ? "denied" : status === "cancelled" ? "cancelled"
		: status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0) ? "failed"
		: status === "completed" || item.exit_code === 0 ? "success" : "unknown";
	return { type: "span", status: outcome, ...(start !== undefined && { start }),
		...(end !== undefined && { end }), ...(duration !== undefined && { duration }) };
}

/**
 * 为每个变更路径记录一份可回溯版本，缺失的基线与修改后内容保持未知
 * @param trace 当前追踪
 * @param entity 文件执行条目
 * @param changes 按路径组织的变更映射
 * @param artifacts 已登记文件路径
 */
function revisions(trace: TTrace, entity: IEntity, changes: any, artifacts: Set<string>) {
	if (!changes || typeof changes !== "object") return;
	for (const [path, change] of Object.entries<any>(changes)) {
		if (!path || !["add", "update", "delete"].includes(change?.type)) continue;
		const artifact = change.type === "update" ? string(change.move_path) ?? path : path;
		for (const name of [path, artifact]) if (!artifacts.has(name)) {
			artifacts.add(name);
			trace.artifacts.push({ id: name, path: name });
		}
		const pointer = "/payload/item/changes/" + path.replace(/~/g, "~0").replace(/\//g, "~1");
		const patch = string(change.unified_diff);
		trace.revisions.push({ kind: "change",
			id: entity.id + ":" + path, artifact, entity: entity.id, epoch: entity.sequence,
			...(change.type === "delete" && typeof change.content === "string" && { before: change.content }),
			...(change.type === "add" && typeof change.content === "string" && { after: change.content }),
			...(patch !== undefined && { patch }), ...(entity.status === "success" && { active: true }),
			evidence: [{ ...entity.evidence[0]!, pointer }]
		});
	}
}

/**
 * 独立解析一条有效历史或一段已被替换的旧尾
 * @param ctx 当前入口只读服务和取消信号
 * @param trace 当前线程的追踪
 * @param firstReading 先前线程已交付的读数总量
 * @param first 当前线程在入口内的首个序号，从 0 开始
 * @param segment 选定的物理日志
 * @param data 已核验的元数据和历史
 * @param artifacts 已登记文件路径
 * @param parent 已核实的直属父代理活动
 * @param superseded 是否为当前逻辑线程已回退的物理尾段
 */
async function parse(ctx: IPluginContext, trace: TTrace, firstReading: number, first: number, segment: ISegment,
	data: Pick<Awaited<ReturnType<typeof history>>, "rows" | "header">, artifacts: Set<string>, parent?: IEntity, superseded = false) {
	const { rows, header } = data;
	const thread = segment.thread;
	const branch = superseded ? "superseded/" + segment.physical : thread;
	const meta = header.payload;
	const actor = string(meta.agent_path) ?? (parent ? translations.subagent.zh : "Codex");
	if (!superseded) trace.actors.push({ id: thread, name: actor, ...(parent && !string(meta.agent_path) && { nameMessage: { key: "subagent" } }), role: meta.agent_role ?? "agent" });

	// 第一遍只收集轮次、消息标识和相邻候选，旧日志的继承边界与本地活动相斥时才重新核验
	const declared = superseded ? 0 : number(meta.subagent_history_start_ordinal) ?? 0;
	const scan = await boundaries(rows(), thread, declared, meta.parent_thread_id);
	const boundary = scan.conflict ? 0 : declared;
	const { starts, ends, duplicates, seen, inputs, generated, repeated, count } = scan.conflict ? await boundaries(rows(), thread, 0) : scan;

	// 入口摘要只保留历史范围与来源，元数据正文在回放首行时写入一次证据
	const attributes = attributesOf({
		thread, records: count, physical: segment.physical, parent: meta.parent_thread_id,
		fork: meta.forked_from_id, history: meta.history_base, inheritedUntil: meta.subagent_history_start_ordinal,
		workspace: meta.cwd, version: meta.cli_version, originator: meta.originator, agent: actor
	});
	const root: IEntity = { scope: { stream: thread, segment: segment.physical, history: "current" },
		id: thread, actor: thread, type: "event", kind: parent ? "agent" : "session",
		sequence: first,
		label: { message: { key: "recordSummary",
			args: { actor: parent && !string(meta.agent_path) ? { key: "subagent" } : { key: "verbatim", args: { text: actor } }, count } } },
		attributes, evidence: [project(header.ref, attributes)]
	};
	if (!superseded) {
		trace.entities.push(root);
	}
	if (parent) trace.relations.push({ from: { type: "entity", id: parent.id }, to: { type: "entity", id: root.id },
		kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });

	// 旧子代理可能把边界写到文件末尾之后，遇到明确的本线程活动时保留冲突提示
	if (scan.conflict) {
		trace.diagnostics.push({ ...localized("message", "inheritedBoundaryConflictsWithLocalExecution"), entity: root.id, evidence: root.evidence });
	}

	const calls: TCandidates = new Map();
	const results: TCandidates = new Map();
	const explicitOnly = new Set<IEntity>();
	const pending = new Map<IEntity, Set<string>>();
	const children: TCandidates = new Map();
	const turns: TCandidates = new Map();
	const open = new Map<string, Set<string>>();
	const actors = new Set([thread]);
	const roots = new Map<IEntity, Set<string>>();
	const models = new Map<string, IEntity>();
	const messages = new Map<string, IEntity>();
	const originals = new WeakMap<IEntity, string>();
	const pictured = new WeakSet<IEntity>();
	const owners = new Map<IEntity, IEntity>();
	const written = new Map<IEntity, number>();
	const usage = new Map<string, IEntity>();
	const lastModel = new Map<string, IEntity>();
	const unverified = new Map<string, number>();
	const retained = new Map<IEntity, IRetained[]>();
	const compactions: IEntity[] = [];
	const excludedEstimates = new Set<IEntity>();

	// 第二遍按原始位置还原实体，同一行被重新解码后不能再用对象引用判断是否为入口首行
	let previous: INearbyMessage | undefined;
	const worlds = new Map<string, WorldState>();
	let ordinal = 0;
	for await (const row of rows()) readRecord(row, ordinal++);
	linkRecords();
	finishUsage();
	if (superseded) {
		// 旧尾不产生当前修订，也不与新分支复用同一响应 ID 的计量去重
		for (const revision of trace.revisions) revision.active = false;
		for (const reading of trace.measurements) {
			reading.scope = branch;
			if (reading.deduplicationKey) reading.deduplicationKey = branch + "/" + reading.deduplicationKey;
		}
	}
	prepare(trace, owners, ctx.signal, written, !!parent);
	return { children, root, turns };

	/**
	 * 按原始顺序处理一行，发言与工具共享当前轮次和证据
	 * @param row 本次回放的历史记录
	 * @param i 历史中的零基位置，与首遍候选索引一致
	 */
	function readRecord(row: IHistoryLine, i: number) {
		const adjacent = previous;
		previous = undefined;
		if (row.ref.path === header.ref.path && row.ref.line === header.ref.line) {
			if (!superseded) {
				root.evidence = [sourceEvidence(row.ref, row.value)];
				ctx.stage?.(root);
			}
			return;
		}
		const { value, ref } = row;
		const p = value?.payload ?? {};
		const event = value?.type === "event_msg" ? p.type : undefined;
		const item = (event === "item_completed" || event === "item_started") && p.item;
		const response = value?.type === "response_item" ? p.type : undefined;
		// 子代理复制段的 timestamp 属于复制动作，不得覆盖父请求的原始时点
		const timestamp = string(value?.timestamp);
		const copied = row.segment.thread === thread && value?.ordinal < boundary;
		const time = !copied && timestamp && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? number(Date.parse(timestamp)) : undefined;
		const stream = streamOf(row, thread, boundary, meta.parent_thread_id);
		const active = open.get(stream) ?? new Set<string>();
		open.set(stream, active);
		const explicit = string(p.turn_id) ?? string(p.internal_chat_message_metadata_passthrough?.turn_id);
		const turnId = explicit ?? (active.size === 1 ? active.values().next().value : undefined);
		const turnKey = JSON.stringify([stream, turnId]);
		const turn = turnId && starts.get(turnKey) === 1 ? turns.get(turnKey)?.[0] : undefined;
		const id = branch + "/" + (value?.ordinal ?? ref.line ?? first + trace.entities.length);
		if (p.thread_id && p.thread_id !== stream) {
			trace.diagnostics.push({ entity: root.id, ...localized("message", "skippedARecordFromAnotherThread"), evidence: [project(ref, { thread: p.thread_id })] });
			return;
		}

		// 无显式线程字段的响应与同段执行共享原始参与者，派生线程仅持有容器关系
		if (!actors.has(stream)) {
			trace.actors.push({ id: stream, name: "Codex", role: "agent" });
			actors.add(stream);
		}

		/**
		 * 将本行的一项活动按写入顺序登记到所属轮次或线程
		 * @param kind 工作台活动类别
		 * @param title 活动名称
		 * @param extra 来源提供的可见内容、关联键与证据
		 * @param owner 已确认的上级，缺省使用当前轮次或线程
		 */
		function emit(kind: string, title: string | Pick<IEntity, "label">, extra: Partial<IEntity> = {}, owner = turn ?? root): IEntity {
			// 执行项只有协议起点才表示真实开始，写入时刻另存供事实定位
			const logged = kind !== "command" && kind !== "codex.execution" && kind !== "file";
			const entity: IEntity = {
				id, sequence: first + trace.entities.length, actor: stream, type: "event", kind,
				scope: { stream, segment: row.segment.physical, ...(turnId && { turn: turnId }),
					history: superseded ? "superseded" : stream === thread ? "current" : stream.startsWith("unknown/") ? "unknown" : "inherited" },
				...(typeof title === "string" ? { label: { raw: title } } : title), ...(logged && time !== undefined && { start: time }), evidence: [ref], ...extra,
			};
			if (entity.attributes) entity.attributes = attributesOf(entity.attributes);
			if (time !== undefined) written.set(entity, time);
			ctx.stage?.(entity);
			trace.entities.push(entity);
			owners.set(entity, owner);
			return entity;
		}

		/**
		 * 在当前线程范围内生成可供宿主核对的原生标识
		 * @param namespace 标识类别，如 `message`
		 * @param value 来源中的关联标识
		 */
		const keys = (namespace: string, value: unknown) => string(value) ? [{ namespace: "codex." + namespace, scope: stream, value: String(value) }] : [];

		/**
		 * 为上下文保留脱敏内容和原始位置，同一物理行内的独立上下文按块编号
		 * @param entry 可展示内容
		 * @param separate 是否为同一行的附属块
		 */
		function context(entry: IContext, separate = false) {
			const sourceType = item?.type ?? event ?? response ?? value.type;
			const message = messageRole(value);
			const nativeRole = message ?? p.role;
			const sourceRole = ["user", "assistant", "developer", "system"].includes(nativeRole) ? nativeRole : undefined;
			const fields = { sourceType, sourceRole, ...entry.fields };

			// 消息按块定位，独立配置、状态和工具声明则保留本行内容，避免重放前次状态
			const evidence = message ? project(ref, { ...fields, text: entry.text }) : sourceEvidence(ref, value);
			if (message && entry.masked) evidence.masked = true;
			const attributes = { ...fields, explanation: entry.explanation, explanationKey: entry.explanationKey, explanationArgs: entry.explanationArgs,
				preview: entry.preview, previewKey: entry.previewKey, masked: evidence.masked || undefined };
			if (entry.index !== undefined) evidence.pointer = (item ? "/payload/item/content/" : "/payload/content/") + entry.index;
			const entity = emit("context", { label: entry.label }, { id: separate ? id + "/context/" + (entry.index ?? 0) : id,
				...(typeof entry.fields?.toolCount === "number" && { annotations: [{ message: { key: "toolCount", args: { count: entry.fields.toolCount } } }] }),
				...(entry.text !== undefined && { text: entry.text }), attributes, evidence: [evidence] });
			if (entry.previewMessages) localizePreview(entity, undefined, ...entry.previewMessages);
		}

		if (event === "task_started" || event === "turn_started") {
			const seconds = number(p.started_at);
			const entity = emit("turn", { label: { message: { key: "numberedTurn", args: { index: turns.size + 1 } } } }, {
				type: "span", ...(seconds !== undefined && { start: seconds * 1000 }), status: "pending",
				attributes: { turn: explicit, rootTurn: p.root_turn_id, contextWindow: p.model_context_window }
			}, root);
			if (!explicit || starts.get(turnKey) !== 1) trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "missingOrDuplicateTurnStartId") });
			if (explicit) {
				add(turns, turnKey, entity);
				active.add(explicit);
			}
			if (p.root_turn_id) roots.set(entity, new Set([p.root_turn_id]));
			return;
		}
		if (turn && string(p.root_turn_id)) {
			const ids = roots.get(turn) ?? new Set<string>();
			ids.add(p.root_turn_id);
			roots.set(turn, ids);
		}
		if (["task_complete", "turn_complete", "turn_aborted"].includes(event)) {
			if (explicit) active.delete(explicit);
			if (!explicit || !turn || ends.get(turnKey) !== 1) {
				emit("codex.turnEnd", localized("label", "unmatchedTurnEnd"), { evidence: [project(ref, { event, turn: explicit })] });
				trace.diagnostics.push({ evidence: [], ...localized("message", "noUniqueMatchForTheTurn"), entity: id });
				return;
			}
			const seconds = number(p.completed_at);
			const end = seconds === undefined ? time : seconds * 1000;
			if (end !== undefined) turn.end = end;
			const duration = number(p.duration_ms) ?? (turn.start !== undefined && turn.end !== undefined ? number(turn.end - turn.start) : undefined);
			if (duration !== undefined) turn.duration = duration;
			turn.status = event === "turn_aborted" ? "cancelled" : p.error ? "failed" : "success";
			turn.evidence.push(ref);
			return;
		}

		// 只有完整快照能建立环境基线，局部更新不能凭当前文件系统反推先前的值
		if (value?.type === "world_state") {
			const world = worlds.get(stream) ?? new WorldState();
			worlds.set(stream, world);
			context(world.read(p));
			return;
		}
		if (response === "additional_tools" || value?.type === "dynamic_tools_updated") {
			context(toolContext(p.tools, value.type === "dynamic_tools_updated"));
			return;
		}
		if (value?.type === "turn_context" || event === "thread_settings_applied" || response === "configuration_update") {
			if (turn && value.type === "turn_context" && string(p.model)) turn.attributes!.model = p.model;
			context(settingsContext(p, event ?? response ?? value.type));
			return;
		}

		if (value?.type === "token_usage_record") return recordUsage();
		if (event === "token_count") return readContext();
		if (value?.type === "compacted" || item?.type === "ContextCompaction") return readCompaction();

		// 生图完成记录单独形成助手卡片，只向私有图片服务提供原始结果或本机保存位置
		if (generated.has(i)) {
			const source = item || p;
			const evidence = sourceEvidence(ref, source);
			evidence.masked = true;
			const entity = emit("message.assistant", localized("label", "assistant"), {
				evidence: [evidence], keys: keys("item", source.id), attributes: { sourceType: source.type, sourceRole: "assistant" }
			});
			registerImage(ctx, entity.id, ref, source);
			return;
		}

		// 上下文与真实发言可以同处一行，纯图片发言也保留原始 ID，附属内容另有稳定的块位置
		const role = messageRole(value);
		if (role) return readMessage(role);
		if (["function_call", "custom_tool_call", "function_call_output", "custom_tool_call_output"].includes(response)) return readTool();
		if (item) return readItem();
		const label = string(event) ?? string(response) ?? string(value?.type);
		emit(label && /approval|permission/i.test(label) ? "permission" : "codex.record", label ?? localized("label", "invalidRecord"), {
			attributes: { sourceType: label }, evidence: [sourceEvidence(ref, value)]
		});

		/** 按响应 ID 合并读数，冲突的响应不再参与统计 */
		function recordUsage() {
			const responseId = string(p.response_id);
			const attributes = { model: p.model ?? turn?.attributes?.model, responseId, usage: p.usage,
				contextLimit: number(p.model_context_window) || number(turn?.attributes?.contextWindow) || undefined,
				threadTotal: p.thread_token_usage?.total_tokens, turnTotal: p.turn_token_usage?.total_tokens };
			if (!responseId) {
				if (!unverified.has(stream)) unverified.set(stream, first + trace.entities.length);
				lastModel.delete(turnKey);
				emit("codex.usage", localized("label", "usageWithoutAResponseId"), { attributes: { ...attributes, tokenIncomplete: true } });
				trace.diagnostics.push({ evidence: [], ...localized("message", "missingResponseIdUsageExcludedFrom"), entity: id });
				return;
			}
			const responseKey = JSON.stringify([stream, responseId]);
			const model = models.get(responseKey);
			if (model) {
				model.evidence.push(ref);
				if (attributes.threadTotal !== model.attributes?.threadTotal) delete model.attributes!.threadTotal;
				if (!isDeepStrictEqual(model.attributes?.usage, p.usage)) {
					model.attributes!.tokenIncomplete = true;
					unverified.set(stream, Math.min(unverified.get(stream) ?? Infinity, model.sequence));
					lastModel.delete(turnKey);
					trace.diagnostics.push({ evidence: [], entity: model.id, ...localized("message", "conflictingUsageForOneResponseReadings") });
					usage.delete(responseKey);
				}
				return;
			}
			const entity = emit("model", attributes.model ?? localized("label", "modelResponse"), { attributes });
			models.set(responseKey, entity);
			lastModel.set(turnKey, entity);
			usage.set(responseKey, entity);
		}

		/** 区分上下文快照与实际响应，只用匹配读数补充窗口上限 */
		function readContext() {
			const last = p.info?.last_token_usage;

			// 重新估算窗口时仅更新总数，其余分项清零，普通最近响应的总量不能当作实测占用
			const total = number(last?.total_tokens);
			const estimate = total !== undefined && total > 0 && last.input_tokens === 0 && last.output_tokens === 0 &&
				[last.cached_input_tokens, last.cache_write_input_tokens, last.reasoning_output_tokens].every(value => value === 0 || value === undefined);
			const contextLimit = number(p.info?.model_context_window) || number(turn?.attributes?.contextWindow) || undefined;
			const recent = lastModel.get(turnKey)?.attributes;
			const responseUsage = recent?.usage as Record<string, unknown> | undefined;

			// 只有同轮且输入和总量都能核对的快照才补足响应自身没有记录的窗口容量
			if (contextLimit && recent && !estimate && total !== undefined && total === responseUsage?.total_tokens &&
				number(last.input_tokens) !== undefined && last.input_tokens === responseUsage.input_tokens) recent.contextLimit ??= contextLimit;
			const entity = emit("context", localized("label", "contextReading"), { attributes: { sourceType: event,
				last, total: p.info?.total_token_usage, window: p.info?.model_context_window, contextLimit, turnId,
				contextQuality: total === undefined ? undefined : estimate ? "estimated" : "response" } });
			if (total !== undefined) trace.measurements.push({ id: "reading:" + (firstReading + trace.measurements.length + 1), sourceOrder: firstReading + trace.measurements.length + 1,
				metric: "context.tokens", mode: "gauge", subject: entity.id, scope: stream, unit: "token", value: total,
				...(time !== undefined && { at: { clock: "unix", ms: time } }), evidence: [ref]
			});
		}

		/** 登记压缩阶段及检查点保留内容，等待片段末尾核对用量 */
		function readCompaction() {
			const stage = !item ? "checkpoint" : event === "item_started" ? "started" : "completed";
			const responseId = string(p.compaction_response_id) ?? string(item?.compaction_response_id);
			const itemId = string(item?.id) ?? string(p.compaction_item_id) ?? string(p.item_id);
			const started = copied ? undefined : number(p.started_at_ms);
			const completed = copied ? undefined : number(p.completed_at_ms);
			const duration = number(item?.duration_ms ?? p.duration_ms);
			const attributes = { window: string(p.window_id), previousWindow: string(p.previous_window_id), responseId, itemId,
				startedAt: started, contextLimit: number(turn?.attributes?.contextWindow) || undefined,
				compactionStage: stage, compactionTurn: turnId, summaryState: "missing", trigger: string(item?.trigger ?? p.trigger),
				replacementCount: Array.isArray(p.replacement_history) ? p.replacement_history.length : undefined };

			// 只投影本次压缩的元数据，替代历史及其平行元数据不可作为原始证据整包交付
			const status = string(item?.status ?? p.status);
			const outcome = status === "failed" || p.error || item?.error ? "failed"
				: status === "cancelled" || status === "canceled" ? "cancelled" : status === "completed" ? "success" : undefined;
			const title = stage === "checkpoint" ? "contextCompaction" : stage === "started" ? "compactionStarted" : "compactionCompleted";
			const stamp = stage === "started" ? started : stage === "completed" ? completed : undefined;
			const entity = emit("compaction", localized("label", title), { attributes, ...(outcome && { status: outcome }),
				...(duration !== undefined && { duration }), ...(stamp !== undefined && { start: stamp }),
				keys: keys("item", itemId), evidence: [sourceEvidence(ref, { type: event ?? value.type, item_id: itemId,
					compaction_response_id: responseId, window_id: attributes.window, previous_window_id: attributes.previousWindow,
					started_at_ms: started, completed_at_ms: completed, duration_ms: duration, status, trigger: attributes.trigger })] });
			compactions.push(entity);
			if (!item) {
				// 缺少压缩响应键时不把紧邻的用量认定为普通输入，也不依据行号建立压缩调用关系
				const recent = lastModel.get(turnKey);
				if (!responseId && recent && recent.sequence + 1 === entity.sequence) excludedEstimates.add(recent);
				lastModel.delete(turnKey);
				const messages = checkpoint(entity, p);
				if (messages) retained.set(entity, messages);
				ctx.stage?.(entity);
			}
		}

		/**
		 * 核对消息双写，按原始块位置登记文本和图片
		 * @param role 原生消息的发言角色
		 */
		function readMessage(role: string) {
			const source = item || p;
			const { body: original, contexts, human, images } = messageParts(source, role);
			const body = redactSecrets(original);

			// 不同凭据可能产生相同展示文本，配对仍核对原文，只为发生替换的消息暂留摘要
			const fingerprint = original === body ? undefined : createHash("sha256").update(original).digest("hex");
			const image = images.length > 0;
			const { raw: _raw, ...location } = ref;
			const current: TMessageImages | undefined = image && ctx.image ?
				[location, images.map(index => source.content?.[index])] : undefined;
			contexts.forEach((entry, index) => context(entry, !!body || image || index > 0));
			if (!body && !image) return;

			// 同轮唯一的相同 ID 优先，另一侧即便稍后才出现也要保留给它
			const messageId = string(source.id);
			const candidate = messageId && turn ? JSON.stringify([stream, turnId, role, messageId]) : undefined;
			const key = candidate && !duplicates.has(candidate) ? candidate : undefined;
			const pair = key && (!image || role === "assistant") ? messages.get((item ? "response/" : "item/") + key) : undefined;

			// 不同标识仅接受协议字段完整且唯一的相邻双写，单侧缺标识的同文保留两份证据
			const available = !messageId || key && !seen.has((item ? "response_item" : "event_msg") + key);
			const unambiguous = inputs.has(i) && !inputs.has(i - 1) && !inputs.has(i + 1);
			const nearby = role === "user" && available && adjacent && adjacent.item !== !!item && unambiguous
				&& (item ? adjacent.entity.attributes?.human : human) && turn && owners.get(adjacent.entity) === turn
				? adjacent.entity : undefined;
			const match = pair ?? nearby;
			const ids = [...keys("message", source.id), ...(item ? keys("item", item.id) : [])];
			const phase = role === "assistant" && ["commentary", "partial_answer", "final_answer"].includes(source.phase) ? source.phase : undefined;
			const sourceType = item ? item.type : response;
			const evidence = project(ref, { sourceType, sourceRole: role, id: messageId, phase, text: body });
			if (image || fingerprint) evidence.masked = true;

			// 只补齐缺失的回复阶段，冲突或未经核验的阶段不能覆盖原始发言
			if (match && match.text === body && originals.get(match) === fingerprint && match.evidence.length === 1
				&& (!phase || !match.attributes?.phase || match.attributes.phase === phase)) {
				// 已核对双写的用户图片逐张回退，助手回复只在首条未携带图片时补齐
				if (current && adjacent?.images) {
					registerMessageImages(ctx, match.id, item ? adjacent.images : current, item ? current : adjacent.images);
				} else if (current && !pictured.has(match)) registerMessageImages(ctx, match.id, current);
				match.evidence.push(evidence);
				const links = match.keys ??= [];
				for (const id of ids) {
					if (!links.some(k => k.namespace === id.namespace && k.value === id.value)) links.push(id);
				}
				if (human) match.attributes!.human = true;
				if (phase) match.attributes!.phase = phase;
			} else {
				// 下一行未满足轮次或标识约束时，上一行的附件仍归原消息
				if (adjacent?.images) registerMessageImages(ctx, adjacent.entity.id, adjacent.images);
				const entity = emit("message." + role, localized("label", role === "user" ? "user" : "assistant"), {
					text: body, keys: ids, attributes: { phase, human: human || undefined, sourceType, sourceRole: role }, evidence: [evidence]
				});
				if (fingerprint) originals.set(entity, fingerprint);
				if (image) pictured.add(entity);
				if (key && (!image || role === "assistant")) messages.set((item ? "item/" : "response/") + key, entity);
				if (role === "user" && available) previous = { entity, item: !!item };

				// 首轮已核实下一行是唯一候选，只保留相邻一行的图片块，不缓存原始日志
				if (current && previous && inputs.has(i + 1) && !inputs.has(i) && !inputs.has(i + 2)) previous.images = current;
				else if (current) registerMessageImages(ctx, id, current);
			}
		}

		/** 分别登记调用与回执，暂不推断一对一关系 */
		function readTool() {
			const result = response.endsWith("_output");

			// 回执图片只挂在返回活动，保留同一结果中的文字和调用标识
			const { output: content, images, masked } = toolImages(p.output);
			const output = redactValues(readable(content));
			const input = result ? undefined : redactValues(readable(response === "custom_tool_call" ? p.input : args(p.arguments ?? p.input)));

			// 外层 JSON 只能识别字符串字段，含二进制内容的序列化参数必须使用已经拆分的对象
			const encoded = typeof p.arguments === "string" && input && typeof input === "object"
				&& /image|base64|encrypted_content|signature/i.test(p.arguments);
			const evidence = [sourceEvidence(ref, { ...value, payload: { ...p, arguments: encoded ? JSON.stringify(input) : p.arguments, output } })];
			if (masked) evidence[0]!.masked = true;
			const entity = result ? emit("tool.result", localized("label", "toolResult"), { attributes: { output, callId: p.call_id, protocol: response }, evidence })
				: emit("tool", string(p.name) ?? localized("label", "toolCall"), { type: "span", status: "pending", keys: keys("tool", p.call_id), evidence,
					attributes: { input, callId: p.call_id, protocol: response,
						nativeName: string(p.name), retryOf: string(p.retry_of) } });
			if (result && visibleSource(p) && visibleSource(p.output)) {
				for (const block of images) registerImage(ctx, entity.id, ref, block);
			}
			if (string(p.call_id)) {
				const key = JSON.stringify([stream, turnId, response.replace(/_output$/, ""), p.call_id]);
				add(result ? results : calls, key, entity);

				// 旧尾或子代理复制的响应流可能没有轮次边界，只接受两端各自携带同一明确轮次的记录
				if ((superseded || stream === meta.parent_thread_id && value?.ordinal < boundary) && explicit && !starts.has(turnKey)) explicitOnly.add(entity);
				if (turn) {
					const active = pending.get(turn) ?? new Set<string>();
					if (result) for (const request of calls.get(key) ?? []) active.delete(request.id);
					else active.add(id);
					pending.set(turn, active);
				}
			} else trace.diagnostics.push({ evidence: [], ...localized("message", "toolRecordLacksACallId"), entity: id });
		}

		/** 还原原生执行、文件修改与子代理派发 */
		function readItem() {
			const ids = keys("item", item.id);
			if (item.type === "SubAgentActivity" && event === "item_completed") {
				// 保留协议中的路径和活动类型，只有缺失路径时才使用产品的默认角色名称
				const path = string(item.agent_path);
				const activity = string(item.kind);
				const title = [path ?? translations.subagent.zh, activity].filter(Boolean).join(" · ");
				const entity = emit("agent", path ? title : { label: { message: activity
					? { key: "subagentActivity", args: { kind: { key: "verbatim", args: { text: activity } } } } : { key: "subagent" } } }, {
					keys: ids, attributes: { thread: item.agent_thread_id, activity: item.kind }
				});
				if (stream === thread && string(item.agent_thread_id)) add(children, item.agent_thread_id, entity);
			} else if (item.type === "CommandExecution" || item.type === "FileChange" || item.type === "McpToolCall" || item.type === "CollabAgentToolCall") {
				const file = item.type === "FileChange";
				const command = item.type === "CommandExecution";
				const paths = Object.keys(item.changes ?? {});
				const { output: content, images, masked } = toolImages(item.aggregated_output ?? item.result);
				const output = redactValues(readable(content));
				const instruction = redactValues(item.command);

				// 文件名作为原文单独展示，数量交给语言包处理，避免把整条路径拼入动作名称
				const title = command ? (Array.isArray(instruction) ? instruction.join(" ") : string(instruction)) :
					file ? translations.fileChanges.zh : item.tool ?? item.type;
				const entity = emit(file ? "file" : command ? "command" : "codex.execution", file
					? { label: { message: paths.length > 1 ? { key: "filesChanged", args: { count: paths.length } } : { key: "fileChanges" } } }
					: String(title || item.type).slice(0, 180), {
					...execution(p), keys: ids,
					evidence: masked ? [{ ...project(ref, { type: item.type, id: item.id, status: item.status, output }), masked: true }] : [sourceEvidence(ref, value)],
					attributes: {
						command: command ? title : undefined, exitCode: item.exit_code, output,
						argv: command && Array.isArray(instruction) ? instruction : undefined, nativeName: item.type, lifecycle: event, status: item.status,
						callId: string(item.call_id) ?? string(p.call_id), handle: item.process_id ?? item.session_id, durationMs: item.duration_ms, duration: item.duration,
						cwd: item.cwd, path: paths[0], preview: file ? paths.join(", ") : undefined, changes: item.changes, input: redactValues(readable(item.arguments)), itemId: item.id
					}
				});
				if (event === "item_completed" && !repeated.has(i) && visibleSource(p) && visibleSource(item) && visibleSource(item.result)) {
					for (const block of images) registerImage(ctx, entity.id, ref, block);
				}
				if (file && event === "item_completed" && entity.status === "success") revisions(trace, entity, item.changes, artifacts);

				// 执行项 ID 与调用 ID 是不同标识，不能按时间重叠或命令文本配对
				const candidates = turn && pending.get(turn);
				if (candidates?.size && !entity.attributes?.callId) trace.diagnostics.push({ evidence: [], ...localized("message", "noDirectCallKeyConcurrentCandidates"), entity: id, candidates: [...candidates], severity: "info" });
			} else {
				emit(/approval|permission/i.test(item.type) ? "permission" : "codex.item", string(item.type) ?? localized("label", "executionEntry"), {
					evidence: [sourceEvidence(ref, item)], keys: ids
				});
			}
		}
	}

	/** 在完整片段中确认请求、回执与轮次的归属 */
	function linkRecords() {
		// 在完整片段内检查唯一性，晚到的重复声明同样会使配对失效
		for (const [key, outputs] of results) {
			ctx.signal.throwIfAborted();
			const candidates = calls.get(key) ?? [];
			const call = candidates[0];
			const owner = call && owners.get(call);
			if (!call || candidates.length !== 1 || owner === root && !explicitOnly.has(call)
				|| outputs.some(output => output.sequence <= call.sequence || owners.get(output) !== owner || owner === root && !explicitOnly.has(output))) {
				for (const output of outputs) trace.diagnostics.push({ evidence: [], entity: output.id, ...localized("message", "noUniqueCallInThisTurn"), candidates: candidates.map(e => e.id) });
				continue;
			}
			for (const output of outputs) owners.set(output, call);
				const end = outputs.at(-1)?.start;
				if (end !== undefined) call.end = end;
			call.status = "unknown";
		}
		for (const [entity, owner] of owners) {
			if (superseded && owner === root) continue;
			trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id: entity.id },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		for (const [turn, ids] of roots) {
			if (ids.size === 1) turn.attributes!.rootTurn = ids.values().next().value;
			else trace.diagnostics.push({ evidence: [], ...localized("message", "multipleRootTurnsInOneTurn"), entity: turn.id });
		}
	}

	/** 核对晚到的压缩响应并生成可计量的用量变化 */
	function finishUsage() {
		// 压缩请求的输入只计入消耗，不能作为压缩后的窗口估值，响应明细允许晚于检查点写入
		for (const entity of compactions) {
			const responseId = string(entity.attributes?.responseId);
			const model = responseId && models.get(JSON.stringify([entity.actor, responseId]));
			if (!model) continue;
			excludedEstimates.add(model);
			trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: model.id },
				kind: "plugin.codex.record.uses", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		if (compactions.length) resolveCompactions(trace, retained, originals, excludedEstimates);
		const priorTotals = new Map<string, number | undefined>();
		for (const model of usage.values()) {
			ctx.signal.throwIfAborted();
			const tokens = model.attributes?.usage as Record<string, number> | undefined;
			const total = number(tokens?.total_tokens);
			const input = number(tokens?.input_tokens);
			const output = number(tokens?.output_tokens);
			const delta = total ?? (input !== undefined && output !== undefined ? input + output : undefined);
			const cumulative = number(model.attributes?.threadTotal);
			const actor = model.actor!;
			const previous = priorTotals.get(actor);

			// 首个完整响应可证明恢复前带入的基数，重置后的累计不能沿用前段的基数
			if (total !== undefined) model.attributes!.tokenTotal = total;
			if (delta === undefined) model.attributes!.tokenIncomplete = true;
			if (!priorTotals.has(actor) && actor === thread && !superseded && model.sequence < (unverified.get(actor) ?? Infinity)
				&& cumulative !== undefined && delta !== undefined && cumulative >= delta) {
				model.attributes!.tokenBase = cumulative - delta;
			}
			if (previous !== undefined && cumulative !== undefined && cumulative < previous) model.attributes!.tokenReset = true;
			priorTotals.set(actor, cumulative);

			// 仅有可靠时刻且输入没有与缓存子项、总数矛盾的普通调用可提供上下文估值
			const cached = number(tokens?.cached_input_tokens);
			if (actor === thread && model.start !== undefined && input && !excludedEstimates.has(model)
				&& (cached === undefined || cached <= input) && (total === undefined || input <= total)) model.attributes!.contextInputEstimate = true;

			// 显式总量与完整分项二选一，缺少所有输入输出时保留独立的总数读数
			const metrics: [string, string][] = [["input_tokens", "tokens.input"], ["output_tokens", "tokens.output"], ["cached_input_tokens", "tokens.cached"]];
			if (total !== undefined && input === undefined && output === undefined) metrics.push(["total_tokens", "tokens.total"]);
			for (const [key, metric] of metrics) {
				const value = number(tokens?.[key]);
				if (value !== undefined) trace.measurements.push({ id: "reading:" + (firstReading + trace.measurements.length + 1), sourceOrder: firstReading + trace.measurements.length + 1, metric, subject: model.id, value, mode: "delta", unit: "token", scope: actor,
					...(model.start !== undefined && { at: { clock: "unix", ms: model.start } }),
					deduplicationKey: model.actor + "/" + model.attributes!.responseId + "/" + metric, evidence: model.evidence });
			}
		}
	}
}

/**
 * 将各类记录按等量窗口交给宿主，交付完当前线程后释放批次索引
 * @param trace 已完成本线程消歧的追踪
 * @param signal 交付间隙可响应的取消信号
 */
async function* batches(trace: TTrace, signal: AbortSignal): AsyncGenerator<ITraceBatch> {
	const size = 512;
	const keys = Object.keys(trace) as (keyof TTrace)[];
	const count = Math.max(...keys.map(key => trace[key].length));
	for (let start = 0; start < count; start += size) {
		// 向父进程让出事件循环，避免只在异步生成器的微任务之间切换
		if (start && start % 8192 === 0) await new Promise<void>(resolve => setImmediate(resolve));
		signal.throwIfAborted();
		const batch: ITraceBatch = {};
		for (const key of keys) {
			const rows = trace[key];
			if (start < rows.length) Object.assign(batch, { [key]: rows.slice(start, start + size) });
			// 已交付的实体还持有语义和关联索引，逐批释放，避免与宿主的全量暂存重叠
			if (start + size >= rows.length) rows.length = 0;
			else for (let i = start; i < start + size; i++) delete rows[i];
		}
		yield batch;
	}
}

/**
 * 递归打开已核对父子身份的活跃分支，交互通知本身不代表派生
 * @param ctx 插件资源服务
 * @param entry 用户选择的物理日志
 */
async function* open(ctx: IPluginContext, entry: IEntryPoint): AsyncGenerator<ITraceBatch> {
	const index = await catalog(ctx, false);
	const segment = index.files.get(entry.id);
	if (!segment || segment.key !== entry.resource) throw new Error("入口已失效或存在多个物理候选");
	const artifacts = new Set<string>();
	const actors = new Set<string>();
	const visited = new Map<string, IEntity>();
	const top: TCandidates = new Map();
	const tails: Awaited<ReturnType<typeof history>>["tails"] = [];
	let sequence = 0;
	let readings = 0;

	/**
	 * 将一个线程及可验证的子线程附加到追踪
	 * @param file 物理文件
	 * @param parent 上级线程的执行主体
	 * @param activity 上级线程中的派发活动
	 */
	async function* visit(file: ISegment, parent?: IEntity, activity?: IEntity): AsyncGenerator<ITraceBatch> {
		ctx.signal.throwIfAborted();

		// 一个子线程的无效历史不得在入口中留下半份活动或占用文件身份
		const trace: TTrace = { actors: [], entities: [], references: [], relations: [], diagnostics: [], measurements: [], artifacts: [], revisions: [] };
		let parsed;
		try {
			const data = await history(ctx, index.files, file);
			if (parent && data.header.payload.parent_thread_id !== parent.id) return;
			parsed = await parse(ctx, trace, readings, sequence, file, data, new Set<string>(), activity);
			tails.push(...data.tails);
		} catch (error) {
			// 仅可选子线程的历史缺口与声明冲突降级为派发诊断，实际读取、解码或暂存故障终止构建
			ctx.signal.throwIfAborted();
			if (parent && error instanceof HistoryError) return;
			throw error;
		}
		const { children, root, turns } = parsed;
		sequence += trace.entities.length;
		readings += trace.measurements.length;
		trace.artifacts = trace.artifacts.filter(row => !artifacts.has(row.id));
		for (const row of trace.artifacts) artifacts.add(row.id);
		trace.actors = trace.actors.filter(row => !actors.has(row.id));
		for (const row of trace.actors) actors.add(row.id);
		if (!parent) {
			for (const group of turns.values()) {
				const first = group[0]!;
				if (first.actor === file.thread) top.set(String(first.attributes!.turn), group);
			}
		} else {
			// 恢复同一个代理时根轮次可能改变，关系只作用于有明确归属的本轮
			for (const group of turns.values()) for (const turn of group) {
				if (turn.actor !== file.thread) continue;
				const key = string(turn.attributes?.rootTurn);
				const sources = key ? top.get(key) : undefined;
				if (sources?.length === 1) trace.relations.push({ from: { type: "entity", id: sources[0]!.id }, to: { type: "entity", id: turn.id },
					kind: "delegates", confidence: "confirmed", basis: "source.record", evidence: [] });
			}
		}
		visited.set(file.thread, root);
		turns.clear();
		yield* batches(trace, ctx.signal);

		// 上游消费完父级批次后才打开子线程，跨线程引用可以晚于活动提交
		for (const [peer, events] of children) {
			ctx.signal.throwIfAborted();
			const start = events.find(event => event.attributes?.activity === "started");
			if (start && !visited.has(peer)) {
				let child;
				try {
					child = await activeChild(ctx, index, peer);
				} catch {
					// 可选状态库不可用时保留父级派发，已选日志的解析和暂存故障仍须向上传递
					ctx.signal.throwIfAborted();
				}
				if (child) yield* visit(child, root, start);
				if (!visited.has(peer)) yield { diagnostics: [{ evidence: [], ...localized("message", "subagentLogMissingConflictingOrLinked"), entity: start.id }] };
			}
			const target = visited.get(peer);
			if (target) {
				for (const event of events) trace.relations.push({ from: { type: "entity", id: event.id }, to: { type: "entity", id: target.id },
					kind: "plugin.codex.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
				yield* batches(trace, ctx.signal);
			}
		}
	}
	yield* visit(segment);

	// 所有当前分支交付后才逐段还原失效历史，既不改变活动序号也不再打开旧派发的子线程
	for (const tail of tails) {
		ctx.signal.throwIfAborted();
		const trace: TTrace = { actors: [], entities: [], references: [], relations: [], diagnostics: [], measurements: [], artifacts: [], revisions: [] };
		try {
			await parse(ctx, trace, readings, sequence, tail.file, tail, new Set<string>(), undefined, true);
		} catch (error) {
			ctx.signal.throwIfAborted();
			if (!(error instanceof HistoryError)) throw error;
			yield { diagnostics: [{ evidence: [], ...localized("message", "invalidHistoryBoundary"), entity: tail.file.thread, severity: "info" }] };
			continue;
		}
		sequence += trace.entities.length;
		readings += trace.measurements.length;
		trace.artifacts = trace.artifacts.filter(row => !artifacts.has(row.id));
		for (const row of trace.artifacts) artifacts.add(row.id);
		yield* batches(trace, ctx.signal);
	}
}

export default definePlugin({
	apiVersion: 2, roots: [],
	id: "codex", name: "Codex", version: pluginPackage.version,
	provides: ["codex.session", "codex.tool", "codex.item", "codex.message", "codex.record", "codex.receipt"],
	source: {
		/**
		 * 按线程展示全部物理入口
		 * @param ctx 插件资源服务
		 */
		async *discover(ctx) {
			for (const session of (await catalog(ctx, true)).sessions.values()) yield session;
		},
		open
	},
	messages,
	contributes: {
		fields: [
			{ id: "model", type: "string", label: { key: "model" }, searchable: true },
			{ id: "exitCode", type: "integer", label: { key: "exitCode" }, sortable: true },
			{ id: "command", type: "string", label: { key: "command" }, searchable: true },
			{ id: "rootTurn", type: "string", label: { key: "rootTurn" } },
			{ id: "approval", type: "string", label: { key: "approvalPolicy" } },
			{ id: "sandbox", type: "string", label: { key: "sandbox" } }
		],
		tracks: [{ id: "commands", label: { key: "runCommand" }, type: "span", kind: "command" }],
		columns: [{ id: "exit", field: "exitCode", label: { key: "exitCode" } }],
		inspectors: [{ id: "policy", type: "properties", label: { key: "executionEnvironment" }, fields: ["rootTurn", "approval", "sandbox"] }],
		metrics: [
			{ id: "tokens.input", label: { key: "input" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.output", label: { key: "output" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.total", label: { key: "totalTokens" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.cached", label: { key: "cacheHits" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "context.tokens", label: { key: "contextReading" }, unit: "token", aggregation: "last", mode: "gauge" }
		]
	}
});
