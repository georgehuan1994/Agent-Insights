import { definePlugin, type Entity, type EntryPoint, type EvidenceRef, type PluginContext, type TraceBatch } from "@agent-insights/sdk";

/** 一个主会话和其已核验子代理共同构成的追踪 */
type Trace = Required<TraceBatch>;

/** 原生标识对应的所有候选对象 */
type Candidates = Map<string, Entity[]>;

/** 一条执行流中的工具调用、结果和文件证据 */
interface Stream {
	/** 按原生调用标识保留的全部候选 */
	calls: Candidates;

	/** 当前执行流对应的代理 */
	agent: Entity;

	/** 子代理元数据中的派发键 */
	tool?: string;

	/** 发起派发的上级代理标识 */
	parent?: string;
}

const sessionFile = /^projects\/[^/]+\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const clients = new Map([
	["universe-editor", "UED"], ["cli", "Claude CLI"], ["sdk-cli", "Claude CLI"], ["sdk-ts", "Claude SDK"],
	["sdk-py", "Claude SDK"], ["claude-desktop", "Claude Desktop"], ["claude-desktop-3p", "Claude Desktop"], ["claude-vscode", "VS Code"]
]);

/**
 * 保留非空字符串
 * @param value 记录字段
 */
function string(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/**
 * 提取纯文本，跳过图片和思考块
 * @param content 消息正文或工具返回
 */
function text(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter(block => block?.type === "text").map(block => string(block.text)).filter(Boolean).join("\n") : "";
}

/**
 * 清理目录标题并过滤疑似凭据
 * @param value 自定义标题、自动标题或第一条用户提问
 */
function caption(value: unknown) {
	const title = string(value)?.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title || /(?:api[_-]?key|password|access_token|authorization|cookie)["']?\s*[:=]|(?:sk|ghp|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}|PRIVATE KEY/i.test(title)) return;
	return title.length > 100 ? title.slice(0, 99) + "…" : title;
}

/**
 * 排除压缩摘要、内部注入和非人类发起的控制消息
 * @param row 原始消息记录
 */
function human(row: any) {
	const origin = row.origin?.kind ?? row.turnOrigin?.kind ?? row.turnOrigin;
	return !row.isMeta && !row.isCompactSummary && !row.turnCompanion && (!origin || origin === "human")
		&& !/^\[Request interrupted by user(?: for tool use)?\]$/.test(text(row.message?.content).trim());
}

/**
 * 从各个项目下的主文件构造目录，子代理在打开主会话时展开
 * @param ctx 插件资源服务
 */
async function* discover(ctx: PluginContext) {
	for await (const file of ctx.files.glob("projects/*/*.jsonl")) {
		const id = sessionFile.exec(file.key)?.[1];
		if (!id) continue;
		let custom, auto, prompt, client, workspace;
		try {
			const head = await ctx.files.text(file.key, 128 * 1024);
			for (const raw of head.split("\n")) {
				if (!raw.trim()) continue;
				const row = JSON.parse(raw);
				if (!row || (row.sessionId && row.sessionId !== id) || row.isSidechain) continue;
				client ??= clients.get(row.entrypoint);
				workspace ??= string(row.cwd)?.replace(/^\\\\\?\\/, "");
				if (row.type === "custom-title") custom = caption(row.customTitle) ?? custom;
				if (row.type === "ai-title") auto = caption(row.aiTitle) ?? auto;
				if (row.type === "user" && human(row)) prompt ??= caption(text(row.message?.content));
			}
		} catch {
			// 采样可能截断正在写入的行，不影响目录中已确认的字段
			ctx.signal.throwIfAborted();
		}
		yield {
			id: file.key.slice(9, -6), title: custom ?? auto ?? prompt ?? "Claude Code · " + id.slice(-8),
			client, workspace, updatedAt: file.mtime, preferred: id, entries: [{ id, resource: file.key }],
			keys: [{ namespace: "claude.session", scope: "", value: id }]
		};
	}
}

/**
 * 记录有相同标识的对象，冲突由使用处显式处理
 * @param index 当前执行流索引
 * @param key 原生标识
 * @param entity 对应实体
 */
function add(index: Candidates, key: unknown, entity: Entity) {
	if (!string(key)) return;
	const values = index.get(String(key)) ?? [];
	values.push(entity);
	index.set(String(key), values);
}

/**
 * 将证据聚焦到当前消息或块，避免连带展示同一行中的其他内容
 * @param ref 原行位置
 * @param value 当前块的公开字段
 * @param block 原数组内从零开始的下标
 */
function project(ref: EvidenceRef, value: unknown, block?: number): EvidenceRef {
	return { ...ref, projected: true, block, raw: JSON.stringify(value), pointer: block === undefined ? undefined : "/message/content/" + block };
}

/**
 * 按消息聚合本地报告的用量，保留每次采样，变化时优先采用带停止原因的末次读数
 * @param trace 本次追踪
 * @param model 同一 message.id 的模型活动
 */
function measure(trace: Trace, model: Entity) {
	const samples = model.attributes!.samples as any[];
	if (!samples.length) return;
	const value = samples.findLast(sample => sample.stop) ?? samples.at(-1);
	const usage = value.usage;
	const changed = samples.some(sample => JSON.stringify(sample.usage) !== JSON.stringify(usage));
	model.attributes!.usage = usage;
	model.attributes!.usageStatus = value.stop ? "停止时读数" : changed ? "变化中的末次读数" : "本地读数";
	if (changed) trace.diagnostics.push({ entity: model.id, severity: "info", message: "同一响应的用量发生更新，保留所有采样并只计一次" });

	// Claude 的普通输入、缓存读取和缓存写入互不重叠
	const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	const input = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].filter(valid);
	const values = new Map([
		["tokens.input", input.length ? input.reduce((a, b) => a + b, 0) : undefined], ["tokens.output", usage.output_tokens],
		["tokens.cached", usage.cache_read_input_tokens], ["tokens.created", usage.cache_creation_input_tokens]
	]);
	for (const [metric, count] of values) if (valid(count)) {
		trace.measurements.push({ metric, mode: "delta", unit: "token", scope: model.actor!, subject: model.id, value: count,
			deduplicationKey: model.id + "/" + metric, evidence: [model.evidence[value.evidence]!] });
	}
}

/**
 * 读取同一会话的备份，未能核对文件名时只保存历史定位
 * @param ctx 插件资源服务
 * @param trace 本次追踪
 * @param session 主会话 ID
 * @param entity 增量或快照
 * @param path 被跟踪的文件路径
 * @param backup 备份名称和版本
 * @param checkpoint 检查点 ID
 */
async function backupRevision(ctx: PluginContext, trace: Trace, session: string, entity: Entity, path: string, backup: any, checkpoint: string) {
	const name = string(backup?.backupFileName);
	const evidence = [...entity.evidence];
	let before: string | undefined;
	if (name && /^[a-z0-9_-]+@v\d+$/i.test(name)) {
		const key = "file-history/" + session + "/" + name;
		try {
			before = await ctx.files.text(key);
			evidence.push({ path: key, label: "历史备份" });
		} catch {
			ctx.signal.throwIfAborted();
			trace.diagnostics.push({ message: "文件历史缺少对应备份", entity: entity.id });
		}
	}
	if (!trace.artifacts.some(file => file.path === path)) trace.artifacts.push({ id: path, path });
	trace.revisions.push({ id: entity.id + "/" + path, artifact: path, entity: entity.id, before, checkpoint, epoch: entity.sequence, evidence });
}

/**
 * 校验工具声明和返回的唯一性，结合结构化回执还原工具及文件操作
 * @param trace 本次追踪
 * @param calls 声明索引
 * @param results 返回索引
 * @param owners 内容块所属对象
 */
function pair(trace: Trace, calls: Candidates, results: Candidates, owners: Map<Entity, Entity>) {
	for (const [key, outputs] of results) {
		const candidates = calls.get(key) ?? [];
		const call = candidates[0];
		const result = outputs[0]!;
		const source = result.attributes?.assistant;
		if (!call || candidates.length !== 1 || outputs.length !== 1 || call.sequence >= result.sequence || (source && source !== call.attributes?.uuid)) {
			for (const output of outputs) trace.diagnostics.push({ message: "工具返回与声明不唯一或来源不符", entity: output.id, candidates: candidates.map(item => item.id) });
			continue;
		}

		// 仅在返回行只有一个结果块时采用行级回执
		owners.set(result, call);
		call.evidence.push(...result.evidence);
		const attr = call.attributes!;
		const receipt = result.attributes?.receipt as any;
		const input = attr.input as any;
		attr.output = result.attributes?.output;
		attr.agentId = string(receipt?.agentId);
		attr.exitCode = receipt?.exitCode;
		attr.status = receipt?.status;
		call.end = result.start;
		const duration = receipt?.durationMs ?? receipt?.totalDurationMs;
		if (Number.isFinite(duration) && duration >= 0) call.duration = duration;
		call.outcome = result.attributes?.denied ? "denied" : receipt?.interrupted ? "cancelled"
			: result.attributes?.error || receipt?.status === "failed" || (typeof attr.exitCode === "number" && attr.exitCode !== 0) ? "failed"
			: receipt?.status === "async_launched" ? "pending" : "success";
		result.outcome = call.outcome;

		// 只记录有结果的实际文件操作，不把提议中的修改或当前工作树当作历史
		const path = string(input?.file_path);
		if (call.outcome !== "success" || !path || !["Read", "Edit", "Write", "MultiEdit"].includes(call.title)) continue;
		if (!trace.artifacts.some(artifact => artifact.path === path)) trace.artifacts.push({ id: path, path });
		const patch = Array.isArray(receipt?.structuredPatch) ? receipt.structuredPatch.map((hunk: any) =>
			"@@ -" + hunk.oldStart + "," + hunk.oldLines + " +" + hunk.newStart + "," + hunk.newLines + " @@\n" + (hunk.lines ?? []).join("\n")).join("\n") : undefined;
		trace.revisions.push({ id: call.id, entity: call.id, artifact: path, epoch: result.sequence, evidence: call.evidence, patch,
			before: typeof receipt?.originalFile === "string" ? receipt.originalFile : undefined,
			after: call.title === "Write" && typeof input.content === "string" ? input.content : undefined });
	}
}

/**
 * 解析一条独立的主流或子代理执行流
 * @param ctx 插件资源服务
 * @param trace 本次追踪
 * @param session 主会话 ID
 * @param path JSONL 文件
 * @param agentId 子代理 ID，主流省略
 */
async function stream(ctx: PluginContext, trace: Trace, session: string, path: string, agentId?: string): Promise<Stream> {
	const scope = agentId ?? session;
	const evidence: EvidenceRef[] = [{ path }];
	let meta;
	if (agentId) {
		const key = path.replace(/\.jsonl$/, ".meta.json");
		try {
			meta = await ctx.json(key);
			const { toolUseId, agentType, parentAgentId, stoppedByUser } = meta;
			evidence.push(project({ path: key }, { toolUseId, agentType, parentAgentId, stoppedByUser }));
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
	const title = agentId ? (string(meta?.agentType) ?? "Agent") + " · " + agentId : "Claude Code";
	const agent: Entity = { id: scope, actor: scope, kind: agentId ? "agent" : "session", title, type: "event",
		sequence: trace.entities.length, outcome: meta?.stoppedByUser ? "cancelled" : undefined, evidence };
	trace.actors.push({ id: scope, name: title, role: "agent" });
	trace.entities.push(agent);

	// 工具和消息标识仅在一条执行流内配对
	const calls: Candidates = new Map();
	const results: Candidates = new Map();
	const uuids: Candidates = new Map();
	const snapshots: Candidates = new Map();
	const summaries: Candidates = new Map();
	const models = new Map<string, Entity>();
	const owners = new Map<Entity, Entity>();
	const links: Array<[Entity, Candidates, string, string]> = [];
	const deliveries: Candidates = new Map();
	let turn: Entity | undefined;

	for await (const { value: row, ref } of ctx.jsonl(path)) {
		if (!row || (row.sessionId && row.sessionId !== session) || (row.agentId && row.agentId !== agentId) || (!agentId && row.isSidechain)) {
			trace.diagnostics.push({ message: "跳过归属其他执行流的记录", entity: scope, evidence: [project(ref, { type: row?.type })] });
			continue;
		}
		const at = Date.parse(row.timestamp ?? row.snapshot?.timestamp);
		const start = Number.isFinite(at) ? at : undefined;
		const base = scope + "/" + ref.line;
		const emit = (kind: string, title: string, ev: EvidenceRef, extra: Partial<Entity> = {}, owner = turn ?? agent): Entity => {
			const entity: Entity = { id: base + "/" + kind + "/" + (ev.block ?? ""), actor: scope, kind, type: "event", title,
				start, sequence: trace.entities.length, evidence: [ev], ...extra };
			trace.entities.push(entity);
			owners.set(entity, owner);
			return entity;
		};
		const msg = row.message;
		const content = msg?.content;
		const blocks = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
		const count = blocks.filter((block: any) => block?.type === "tool_result").length;

		// 快照指向用户输入，增量的 messageId 则指向工具声明所在的助手行
		if (row.type === "file-history-snapshot" || row.type === "file-history-delta") {
			const snapshot = row.type === "file-history-snapshot";
			const checkpoint = snapshot ? row.messageId : row.snapshotMessageId;
			const entity = emit("file", snapshot ? "文件历史快照" : "文件历史增量", ref, { attributes: { checkpoint, path: row.trackingPath } });
			if (snapshot) add(snapshots, checkpoint, entity);
			else links.push([entity, snapshots, checkpoint, "checkpoint"]);
			links.push([entity, uuids, row.messageId, "references"]);
			const files = snapshot ? row.snapshot?.trackedFileBackups : string(row.trackingPath) && { [row.trackingPath]: row.backup };
			for (const [path, backup] of Object.entries(files ?? {})) await backupRevision(ctx, trace, session, entity, path, backup, checkpoint);
			continue;
		}
		if (row.subtype === "compact_boundary" || row.isCompactSummary) {
			const m = row.compactMetadata;
			const attributes = { before: m?.preTokens, after: m?.postTokens, trigger: m?.trigger, anchor: m?.preservedSegment?.anchorUuid };
			const entity = emit(row.isCompactSummary ? "context" : "compaction", row.isCompactSummary ? "压缩摘要" : "上下文压缩",
				project(ref, attributes), { attributes, duration: m?.durationMs });
			add(uuids, row.uuid, entity);
			if (row.type === "user" && row.isCompactSummary) add(summaries, row.uuid, entity);
			if (attributes.anchor) links.push([entity, summaries, attributes.anchor, "references"]);
			if (Number.isSafeInteger(attributes.after) && attributes.after >= 0) trace.measurements.push({ subject: entity.id,
				metric: "context.tokens", mode: "gauge", unit: "token", value: attributes.after, scope, evidence: entity.evidence });
			continue;
		}
		if (row.type === "cost-state") {
			const attributes = { cost: row.totalCostUSD, pricingIncomplete: row.hasUnknownModelCost, modelUsage: row.modelUsage };
			const entity = emit("claude.cost", "客户端累计费用估算", project(ref, attributes), { attributes });
			if (Number.isFinite(attributes.cost) && attributes.cost >= 0) trace.measurements.push({
				subject: entity.id, metric: "cost.usd", unit: "USD", value: attributes.cost, mode: "estimate",
				scope, deduplicationKey: scope, evidence: entity.evidence
			});
			continue;
		}
		if (row.type === "system" && row.subtype === "api_error") {
			const attributes = { status: row.error?.status, retry: row.retryAttempt, retries: row.maxRetries, retryAfter: row.retryInMs };
			emit("claude.apiError", "模型请求异常", project(ref, attributes), { outcome: "failed", attributes });
			continue;
		}
		if (row.type === "queue-operation" && row.operation === "remove") {
			const queue = emit("claude.queue", "队列交付", project(ref, { command: row.commandUuid, delivery: row.deliveryId, reason: row.reason }));
			if (row.commandUuid && row.deliveryId) add(deliveries, JSON.stringify([row.commandUuid, row.deliveryId]), queue);
			continue;
		}
		const attachment = row.attachment;
		if (attachment?.type === "queued_command" && !attachment.isMeta && attachment.humanTurn && attachment.origin?.kind === "human") {
			const prompt = text(attachment.prompt);
			const entity = emit("message.user", "用户补充", project(ref, { prompt }), { text: prompt });
			links.push([entity, deliveries, JSON.stringify([attachment.source_uuid, attachment.delivery_id]), "references"]);
			add(uuids, row.uuid, entity);
			continue;
		}

		// 工具结果虽然由 user 行承载，不能据此开启下一轮
		const assistant = row.type === "assistant";
		if (!assistant && row.type !== "user") {
			const kind = string(row.subtype) ?? string(row.type) ?? "其他记录";
			emit(/permission/i.test(kind) ? "permission" : "claude.record", kind, project(ref, { type: kind, uuid: row.uuid }));
			continue;
		}
		const visible = assistant || human(row);
		if (!visible && !count) {
			const cancelled = /^\[Request interrupted by user(?: for tool use)?\]$/.test(text(content).trim());
			const notice = row.origin?.kind === "task-notification";
			emit(cancelled ? "claude.interrupt" : "context", cancelled ? "用户中断" : notice ? "任务通知" : "内部消息",
				project(ref, { uuid: row.uuid, origin: row.origin?.kind }), { outcome: cancelled ? "cancelled" : undefined });
			if (cancelled && turn) {
				turn.end = start;
				turn.outcome = "cancelled";
			}
			continue;
		}
		if (!assistant && visible && !count && blocks.length) {
			const prompt = text(content);
			turn = emit("turn", prompt.slice(0, 80) || "用户输入", project(ref, { uuid: row.uuid }), { attributes: { cwd: row.cwd } }, agent);
		}
		let model: Entity | undefined;
		if (assistant) {
			const messageId = string(msg?.id);
			const reference = project(ref, { id: messageId, model: msg?.model, usage: msg?.usage, stop: msg?.stop_reason, uuid: row.uuid });
			model = messageId ? models.get(messageId) : undefined;
			if (model) model.evidence.push(reference);
			else {
				model = emit("model", string(msg?.model) ?? "模型响应", reference, {
					keys: messageId ? [{ namespace: "claude.message", scope: session, value: messageId }] : [],
					attributes: { model: msg?.model, messageId, samples: [] }
				});
				if (messageId) models.set(messageId, model);
				else if (msg?.usage) trace.diagnostics.push({ message: "缺少消息 ID，用量未参与汇总", entity: model.id });
			}
			if (msg?.usage) (model.attributes!.samples as any[]).push({
				usage: msg.usage, line: ref.line, stop: msg.stop_reason, evidence: model.evidence.length - 1
			});
			add(uuids, row.uuid, model);
		}

		// 原始下标包括未展示的思考和图片块，不能依据过滤后的数组重新编号
		for (const [i, block] of blocks.entries()) {
			if (!block) continue;
			const index = Array.isArray(content) ? i : undefined;
			if (assistant && block.type === "tool_use") {
				const attributes = { input: block.input, uuid: row.uuid, callId: block.id, path: block.input?.file_path, command: block.input?.command };
				const entity = emit("tool", string(block.name) ?? "工具调用", project(ref, block, index), {
					type: "span", outcome: "pending", attributes, keys: string(block.id) ? [{ namespace: "claude.tool", scope: session, value: block.id }] : []
				}, model);
				add(calls, block.id, entity);
				if (!string(block.id)) trace.diagnostics.push({ message: "工具声明缺少调用标识", entity: entity.id });
			} else if (!assistant && block.type === "tool_result") {
				const receipt = count === 1 && typeof row.toolUseResult === "object" ? row.toolUseResult : undefined;
				const attributes = { output: text(block.content), assistant: row.sourceToolAssistantUUID, error: block.is_error,
					denied: count === 1 && row.toolDenialKind === "user-rejected", receipt };
				const entity = emit("tool.result", "工具返回", project(ref, { id: block.tool_use_id, ...attributes }, index), { attributes });
				if (attributes.denied) emit("permission", "用户拒绝授权", project(ref, { toolDenialKind: row.toolDenialKind }), { outcome: "denied" }, entity);
				add(results, block.tool_use_id, entity);
				add(uuids, row.uuid, entity);
				if (!string(block.tool_use_id)) trace.diagnostics.push({ message: "工具返回缺少调用标识", entity: entity.id });
			} else if (visible && block.type === "text" && string(block.text)) {
				const entity = emit(assistant ? "message.assistant" : "message.user", assistant ? "助手" : agentId ? "派发输入" : "用户",
					project(ref, block, index), { text: block.text }, model ?? turn);
				if (!assistant) add(uuids, row.uuid, entity);
			} else if (!assistant && visible && block.type === "image") {
				emit("message.user", "图片输入", project(ref, { type: "image" }, index));
			}
		}
	}
	pair(trace, calls, results, owners);
	for (const entity of models.values()) measure(trace, entity);
	for (const [entity, owner] of owners) trace.relations.push({ from: owner.id, to: entity.id, kind: "contains", confidence: "confirmed" });
	for (const [entity, index, key, kind] of links) {
		const candidates = index.get(key);
		if (candidates?.length === 1) trace.relations.push({ from: entity.id, to: candidates[0]!.id, kind, confidence: "confirmed" });
		else if (candidates) trace.diagnostics.push({ entity: entity.id, message: "关联标识有多个候选", candidates: candidates.map(e => e.id) });
	}
	return { calls, agent, tool: string(meta?.toolUseId), parent: string(meta?.parentAgentId) };
}

/**
 * 使用派发元数据及主流回执交叉核对代理归属
 * @param ctx 插件资源服务
 * @param entry 选定的主会话
 */
async function* open(ctx: PluginContext, entry: EntryPoint) {
	const path = await ctx.files.resolve(entry);
	const session = sessionFile.exec(path)?.[1];
	if (!session || entry.id !== session) throw new Error("Claude Code 主会话路径或身份无效");
	const trace: Trace = { actors: [], entities: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const main = await stream(ctx, trace, session, path);
	const streams = new Map<string, Stream>([[session, main]]);
	const prefix = path.slice(0, -6) + "/subagents/";
	for await (const file of ctx.files.glob(prefix + "agent-*.jsonl")) {
		const agent = /^agent-([\w-]+)\.jsonl$/.exec(file.name)?.[1];
		if (!agent || streams.has(agent) || !file.key.startsWith(prefix)) continue;
		streams.set(agent, await stream(ctx, trace, session, file.key, agent));
	}

	// 先登记全部候选，再将一对一且无循环的执行流挂到派发工具下
	const targets = new Map<Entity, Entity[]>();
	for (const [id, child] of streams) {
		if (child === main) continue;
		const parent = streams.get(child.parent ?? session);
		const declarations = parent ? [...parent.calls.values()].flat().filter(e => ["Task", "Agent"].includes(e.title)) : [];
		const candidates = declarations.filter(e => (child.tool || e.attributes?.agentId)
			&& (!child.tool || e.attributes?.callId === child.tool) && (!e.attributes?.agentId || e.attributes.agentId === id));
		const call = candidates[0];
		if (!call || candidates.length !== 1 || parent === child) {
			trace.diagnostics.push({ entity: id, message: "子代理缺少唯一派发依据", candidates: candidates.map(e => e.id) });
			continue;
		}
		const agents = targets.get(call) ?? [];
		agents.push(child.agent);
		targets.set(call, agents);
	}
	const parents = new Map<string, string>();
	for (const [call, agents] of targets) {
		const child = agents[0]!;
		let ancestor = call.actor;
		while (ancestor && ancestor !== child.id) ancestor = parents.get(ancestor);
		if (agents.length !== 1 || ancestor === child.id) {
			trace.diagnostics.push({ entity: call.id, message: "派发关系冲突", candidates: agents.map(e => e.id) });
			continue;
		}
		parents.set(child.id, call.actor!);
		trace.relations.push({ from: call.id, to: child.id, kind: "contains", confidence: "confirmed" });
	}
	yield trace;
}

export default definePlugin({
	id: "claude", name: "Claude Code", apiVersion: 1, version: "1.0.0",
	provides: ["claude.session", "claude.message", "claude.tool"],
	source: { discover, open },
	contributes: {
		fields: [
			{ id: "model", type: "string", title: "模型", searchable: true },
			{ id: "path", type: "string", title: "文件路径", searchable: true },
			{ id: "usageStatus", type: "string", title: "计量依据" },
			{ id: "samples", type: "string", title: "用量采样" }
		],
		tracks: [{ id: "agents", type: "event", kind: "agent", title: "代理派发" }],
		columns: [{ id: "model", title: "模型", field: "model" }],
		inspectors: [{ id: "usage", title: "响应读数", type: "json", fields: ["usageStatus", "samples"] }],
		metrics: [
			{ id: "tokens.input", title: "输入", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.output", title: "输出", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.cached", title: "缓存命中", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.created", title: "缓存创建", unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "context.tokens", title: "压缩后读数", unit: "token", aggregation: "last", mode: "gauge" },
			{ id: "cost.usd", title: "客户端费用估算", unit: "USD", aggregation: "last", mode: "estimate" }
		]
	}
});
