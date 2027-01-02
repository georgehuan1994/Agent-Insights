import pluginPackage from "./package.json" with { type: "json" };
import { localized, phrase, phrases, tally, dictionary, translations } from "./translations.js";
import { complete } from "./semantics.js";
import { definePlugin, redactSecrets, localizePreview, type IEntity, type IEntryPoint, type IEvidenceRef, type IPluginContext, type IPreviewMessage, type ITraceBatch, type IPlugin } from "@agent-insights/sdk";
import { linkNotifications, rememberNotification } from "./notifications.js";
import { linkPeers, rememberPeer } from "./peers.js";
import { toolName, attachmentActivity, count, fields, flag, hidden, inspectors, preview, queueActivity, recordActivity, string, taskKey, taskStates, toolActivity, toolInput } from "./activity.js";

/** 一个主会话和其已核验子代理共同构成的追踪 */
type TTrace = Required<ITraceBatch>;

/** 原生标识对应的所有候选对象 */
type TCandidates = Map<string, IEntity[]>;

/** 同一主会话下各执行流共享的排队交付索引 */
interface IQueueIndex {
	/** 已确认来源的人工补充、任务通知或同伴消息，按命令和交付批次组合索引 */
	deliveries: TCandidates;

	/** 具有完整组合键的移除操作 */
	removals: TCandidates;
}

/** 一条执行流中的工具调用、结果和文件证据 */
interface IStream {
	/** 按原生调用标识保留的全部候选 */
	calls: TCandidates;

	/** 明确指向本地代理的任务状态快照及其目标标识 */
	tasks: Map<IEntity, string>;

	/** 当前执行流对应的代理 */
	agent: IEntity;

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
 * 提取纯文本，跳过图片和思考块
 * @param content 消息正文或工具返回
 */
function text(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.filter(block => block?.type === "text").map(block => string(block.text)).filter(Boolean).join("\n") : "";
}

/**
 * 排除附有私有标记或属于内部角色的消息及附件来源
 * @param value 原始消息、附件、回执或内容块
 */
function visibleSource(value: any): boolean {
	return !value?.isMeta && !value?.hidden && !value?.isHidden && !value?.isPrivate && !value?.isThinking
		&& value?.role !== "system" && value?.role !== "developer";
}

/**
 * 仅登记消息和工具回执直接包含的图片，跳过内部块和非图片附件
 * @param ctx 本次打开的只读服务
 * @param entity 图片所属发言或工具回执
 * @param ref 保存图片的原始行
 * @param content 可见记录中的原始内容块数组
 * @param receipt 仅在本行有唯一结果块时使用的补充回执
 */
function registerImages(ctx: IPluginContext, entity: IEntity, ref: IEvidenceRef, content: unknown, receipt?: any) {
	if (!ctx.image) return;
	const images = Array.isArray(content) ? content.filter(block => block?.type === "image") : [];
	const fallback = visibleSource(receipt) && visibleSource(receipt?.file) && (receipt?.type === "image" || receipt?.isImage === true);
	let needsReceipt = images.length === 0;
	for (const block of images) {
		if (!visibleSource(block) || !visibleSource(block.source)) continue;

		// 按内容块顺序保留多图，即使两张图内容相同也分别占位，远程 URL 不参与加载
		const source = block.source;
		const value = source?.type === "base64" ? string(source.data) : !source ? string(block.data) : undefined;
		if (!value && images.length === 1 && fallback) needsReceipt = true;
		else ctx.image(entity.id, ref, value);
	}

	// 仅当唯一图片缺少载荷，或模型侧未保留图片时，才核对 Read 副本及图像标准输出
	if (!fallback || !needsReceipt) return;
	if (receipt.type === "image") {
		const value = string(receipt.file?.base64);
		const path = string(receipt.file?.filePath);
		if (!value && path && /^(?:[A-Za-z]:[\\/]|\/)/.test(path)) ctx.image(entity.id, ref, path, "file");
		else ctx.image(entity.id, ref, value);
	} else if (receipt.isImage === true) ctx.image(entity.id, ref, string(receipt.stdout));
}

/**
 * 先遮盖标题中实际的凭据值，再整理空白并截取目录预览
 * @param value 自定义标题、自动标题或第一条用户提问
 */
function caption(value: unknown): string | undefined {
	const raw = string(value);
	if (!raw) return;
	const title = redactSecrets(raw).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title) return;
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
 * 按目录预览与完整回放共用的规则核验记录归属，主流排除子代理和旁支
 * @param row 原始记录
 * @param session 主会话文件名中的会话标识
 * @param agentId 子代理文件名中的代理标识，主流省略
 */
function belongs(row: any, session: string, agentId?: string): boolean {
	return !!row && (!row.sessionId || row.sessionId === session) && (!row.agentId || row.agentId === agentId)
		&& (!!agentId || !row.isSidechain);
}

/**
 * 从各个项目下的主文件构造目录，子代理在打开主会话时展开
 * @param ctx 插件资源服务
 */
async function* discover(ctx: IPluginContext) {
	for await (const file of ctx.files.glob("projects/*/*.jsonl")) {
		const id = sessionFile.exec(file.key)?.[1];
		if (!id) continue;
		let custom, auto, prompt, client, workspace;
		try {
			// 首条提问前可能含大图，仅在短预览没有人工标题时扩大采样，仍限制目录读取量
			let offset = 0;
			for (const limit of [128 * 1024, 1024 * 1024]) {
				const head = await ctx.files.text(file.key, limit);
				const end = file.size <= limit ? head.length : head.lastIndexOf("\n") + 1;

				// 第二次从上次截断行的起点重新读取，损坏行不能遮住后续有效标题
				for (const raw of head.slice(offset, end).split("\n")) {
					if (!raw.trim()) continue;
					let row;
					try { row = JSON.parse(raw); } catch { continue; }
					if (!belongs(row, id)) continue;
					client ??= clients.get(row.entrypoint);
					workspace ??= string(row.cwd)?.replace(/^\\\\\?\\/, "");
					if (row.type === "custom-title") custom = caption(row.customTitle) ?? custom;
					if (row.type === "ai-title") auto = caption(row.aiTitle) ?? auto;
					if (row.type === "user" && human(row)) prompt ??= caption(text(row.message?.content));
				}
				if (file.size <= limit || custom && client && workspace) break;
				offset = end;
			}
		} catch {
			// 读取失败不影响目录中已确认的字段
			ctx.signal.throwIfAborted();
		}
		yield JSON.parse(JSON.stringify({
			id: file.key.slice(9, -6), label: { raw: custom ?? auto ?? prompt ?? "Claude Code · " + id.slice(-8) },
			client, workspace, updatedAt: file.mtime, preferred: id, entries: [{ id, root: "default", resource: file.key }],
			keys: [{ namespace: "claude.session", scope: "", value: id }]
		}));
	}
}

/**
 * 记录有相同标识的对象，冲突由使用处显式处理
 * @param index 当前执行流索引
 * @param key 原生标识
 * @param entity 对应实体
 */
function add(index: TCandidates, key: unknown, entity: IEntity) {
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
function project(ref: IEvidenceRef, value: unknown, block?: number): IEvidenceRef {
	const raw = JSON.stringify(toolInput(value));
	return { ...ref, projected: true, block, raw, masked: raw?.includes(hidden) || undefined,
		pointer: block === undefined ? undefined : "/message/content/" + block };
}

/**
 * 保留非负的耗时或费用估算，包括小数和明确记录的零值
 * @param value 原始数值
 */
function reading(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 保留本轮结束的直接依据，不用记录之间的间隔推断执行耗时
 * @param turn 同一执行流中归属已核对的轮次
 * @param reason 助手结束标记或用户中断
 * @param evidence 只投影结束标记和来源的证据
 * @param at 结束记录的时间戳，单位为毫秒
 */
function observeEnd(turn: IEntity, reason: "end_turn" | "stop_sequence" | "user_interrupt", evidence: IEvidenceRef, at?: number) {
	// 后续通知或重复标记不能开启新的结束记录
	const attributes = turn.attributes!;
	if (attributes.turnEndReason) return;
	attributes.turnEndReason = reason;
	if (at !== undefined && (turn.start === undefined || at >= turn.start)) attributes.observedEnd = at;
	turn.evidence.push({ ...evidence, ...localized("label", "turnEndReason") });

	// 正常结束只表明助手停止本轮响应，不能据此判断用户任务是否完成
	if (reason === "user_interrupt") turn.status = "cancelled";
	attributes.explanation += reason === "user_interrupt" ? "，收到用户中断标记" : "，助手以 " + reason + " 标记停止响应";
	attributes.explanationArgs = { reason: { key: attributes.explanationKey }, ...(reason !== "user_interrupt" && { status: reason }) };
	attributes.explanationKey = reason === "user_interrupt" ? "turnInterrupted" : "turnStopped";
}

/**
 * 在主会话范围核对唯一的排队交付和移除记录，两者可以按任意顺序写入
 * @param trace 本次追踪
 * @param queues 具有完整组合键的交付和移除记录
 * @param parents 由唯一派发关系确认的子代理和上级执行者
 */
function linkQueue(trace: TTrace, queues: IQueueIndex, parents: Map<string, string>) {
	for (const [key, inputs] of queues.deliveries) {
		const candidates = queues.removals.get(key);
		if (!candidates) continue;
		const input = inputs[0]!;
		const removal = candidates[0]!;
		if (inputs.length !== 1 || candidates.length !== 1) {
			trace.diagnostics.push({ evidence: [], ...localized("message", "queueDeliveryAndRemovalCouldNot"), entity: input.id,
				candidates: [...inputs, ...candidates].map(item => item.id) });
			continue;
		}

		// 部分子代理的任务通知由上级队列移除，人工补充和同伴消息始终要求同流
		const task = input.attributes?.origin === "task-notification";
		if (input.actor !== removal.actor && (!task || parents.get(input.actor!) !== removal.actor)) continue;
		const kindKey = task ? "taskNotification" : input.kind === "message.user" ? "userFollowUp" : "peerMessage";
		const kind = translations[kindKey].zh;
		removal.attributes!.explanation = "通过命令标识和交付批次确认此操作对应一条" + kind;
		removal.attributes!.explanationKey = "queueMatched";
		removal.attributes!.explanationArgs = { kind: { key: kindKey } };
		removal.annotations = [{ message: phrase(kindKey) }];
		input.evidence.push({ ...removal.evidence[0]!, ...localized("label", "queueRemoval") });
		trace.relations.push({ from: { type: "entity", id: input.id }, to: { type: "entity", id: removal.id },
			kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
}

/**
 * 提取编辑工具和终端文件差异共用的行范围及补丁正文
 * @param hunks 客户端记录的结构化补丁
 */
function patchHunks(hunks: unknown) {
	return Array.isArray(hunks) ? hunks.flatMap((hunk: any) => {
		if (![hunk?.oldStart, hunk?.oldLines, hunk?.newStart, hunk?.newLines].every(n => count(n) !== undefined)
			|| !Array.isArray(hunk.lines) || !hunk.lines.every((line: unknown) => typeof line === "string")) return [];
		const { oldStart, oldLines, newStart, newLines, lines } = hunk;

		// 范围必须与上下文、增删行相符，保留首行从零开始的创建或删除补丁
		let removed = 0, added = 0;
		for (const line of lines) {
			if (line.startsWith(" ")) { removed++; added++; }
			else if (line.startsWith("-")) removed++;
			else if (line.startsWith("+")) added++;
			else if (!line.startsWith("\\ ")) return [];
		}
		if (!lines.length || removed !== oldLines || added !== newLines) return [];
		return [{ oldStart, oldLines, newStart, newLines, lines }];
	}) : undefined;
}

/**
 * 提取已通过工具参数保护的文件路径，遮盖占位符不能充当文件标识
 * @param value 原始文件路径
 */
function receiptKey(value: unknown) {
	const key = string(toolInput(string(value)));
	return key?.includes(hidden) ? undefined : key;
}

/**
 * 仅采纳任务清单的已知状态，避免将任务说明拼接进结果预览
 * @param value 任务当前状态或更新前后的状态
 */
function itemStatus(value: unknown) {
	return typeof value === "string" && taskStates.has(value) ? value : undefined;
}

/**
 * 核对命令回执中明确报告的变更文件，未返回差异的路径仅保留定位
 * @param diff 终端工具的 `bashEditDiff`
 */
function bashChanges(diff: any) {
	if (!diff || typeof diff !== "object") return;
	const unavailable = flag(diff.unavailable);
	const paths = new Set<string>();
	const patches = new Map<string, ReturnType<typeof patchHunks>>();
	if (!unavailable) {
		for (const value of Array.isArray(diff.changedFiles) ? diff.changedFiles : []) {
			const path = receiptKey(value);
			if (path) paths.add(path);
		}

		// 同一路径出现多份候选补丁时不拼接，避免重复或冲突的内容冒充单份变更
		for (const file of Array.isArray(diff.files) ? diff.files : []) {
			const path = receiptKey(file?.filePath);
			if (!path) continue;
			paths.add(path);
			patches.set(path, patches.has(path) ? undefined : patchHunks(file.hunks));
		}
	}
	return { unavailable, files: [...paths].map(path => ({ path, hunks: patches.get(path) })) };
}

/**
 * 只保留可归到单次调用的状态、终端输出、派发和文件回执，避免带入附件或内部草稿
 * @param value 唯一结果块所在行的 `toolUseResult`
 * @returns 缺少结构化回执时返回空值，输出仍可来自结果块本身
 */
function toolReceipt(value: any) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;

	// 只有带文件操作和路径的写入回执才能提供实际落盘文本，避免误用搜索结果或网页正文
	const fileOperation = value.type === "create" || value.type === "update" ? string(value.type) : undefined;
	const changedPath = fileOperation || Array.isArray(value.structuredPatch) ? receiptKey(value.filePath) : undefined;
	const written = fileOperation && changedPath && typeof value.content === "string" ? toolInput(value.content) : undefined;

	// 读取和检索范围用于计算摘要，额外的可读结果只在所属回执的证据中保留
	const file = value.type === "image" ? undefined : value.file;
	const filePath = receiptKey(file?.filePath);
	const stdout = value.isImage ? undefined : string(value.stdout);
	const stderr = string(value.stderr);
	return {
		status: string(value.status), interrupted: flag(value.interrupted),
		success: flag(value.success), backgroundTaskId: taskKey(value.backgroundTaskId),
		persistedOutputSize: count(value.persistedOutputSize), timedOutAfterMs: count(value.timedOutAfterMs),
		bashEditDiff: bashChanges(value.bashEditDiff), stoppedTaskId: taskKey(value.task_id),
		exitCode: Number.isSafeInteger(value.exitCode) ? value.exitCode : undefined,
		durationMs: reading(value.durationMs), totalDurationMs: reading(value.totalDurationMs), durationSeconds: reading(value.durationSeconds),
		stdout: stdout && redactSecrets(stdout), stderr: stderr && redactSecrets(stderr),
		agentId: string(value.agentId), agentType: string(value.agentType), totalToolUseCount: count(value.totalToolUseCount),
		file: file && typeof file === "object" ? { filePath, startLine: count(file.startLine), numLines: count(file.numLines),
			totalLines: count(file.totalLines) } : undefined,
		numFiles: count(value.numFiles), numLines: count(value.numLines), totalLines: count(value.totalLines),
		truncated: flag(value.truncated), totalMatches: count(value.totalMatches), countIsComplete: flag(value.countIsComplete),
		code: count(value.code), bytes: count(value.bytes), searchCount: count(value.searchCount),
		questionCount: Array.isArray(value.questions) ? value.questions.length : undefined,
		answerCount: value.answers && typeof value.answers === "object" && !Array.isArray(value.answers) ? Object.keys(value.answers).length : undefined,
		storedTaskCount: Array.isArray(value.tasks) ? value.tasks.length : undefined,
		taskItemId: taskKey(value.task?.id ?? value.taskId), taskStatus: itemStatus(value.statusChange?.to ?? value.task?.status),
		previousTaskStatus: itemStatus(value.statusChange?.from), updatedFieldCount: Array.isArray(value.updatedFields) ? value.updatedFields.length : undefined,
		unchanged: value.type === "file_unchanged" ? true : undefined, fileOperation, changedPath,
		written: typeof written === "string" ? written : undefined,
		structuredPatch: patchHunks(value.structuredPatch), originalFile: typeof value.originalFile === "string" ? value.originalFile : undefined
	};
}

/**
 * 补充未进入统计字段的回执内容，不重复保留相同的文本输出或结构化补丁
 * @param value 本行唯一工具结果对应的原始回执
 * @param receipt 已用于状态、计量和文件版本的字段
 * @param output 工具结果块中的文字
 */
function receiptDetails(value: any, receipt: ReturnType<typeof toolReceipt>, output: string) {
	if (!receipt || value.type === "image") return;
	const fields = Object.fromEntries(Object.entries(value).filter(([key, field]) =>
		!(key in receipt) && field !== output && !(key === "content" && receipt.written !== undefined)));
	if (typeof value.file?.content === "string" && value.file.content !== output) fields.fileContent = value.file.content;
	return Object.keys(fields).length ? fields : undefined;
}

/**
 * 将已配对的回执细节同时显示在调用和返回上，仅在返回活动概括实际结果
 * @param call 工具请求，保留原始参数和请求的范围
 * @param result 唯一匹配的返回活动
 * @param receipt 提取自返回行的可公开字段
 */
function describeReceipt(call: IEntity, result: IEntity, receipt: NonNullable<ReturnType<typeof toolReceipt>>) {
	let fields: Record<string, unknown>;
	let summary: IPreviewMessage[] | undefined;
	let highlight: IPreviewMessage | undefined;
	switch (toolName(call)) {
		case "Bash": {
			const { persistedOutputSize, timedOutAfterMs, bashEditDiff } = receipt;
			const changedFileCount = bashEditDiff?.unavailable ? undefined : bashEditDiff?.files.length;
			const patchFileCount = bashEditDiff?.unavailable ? undefined : bashEditDiff?.files.filter(file => file.hunks?.length).length;
			fields = { persistedOutputSize, timedOutAfterMs, changedFileCount, patchFileCount, diffUnavailable: bashEditDiff?.unavailable };
			highlight = bashEditDiff?.unavailable ? phrase("fileDiffUnavailable") : tally("filesChanged", changedFileCount);
			summary = phrases(tally("savedOutputSize", persistedOutputSize), highlight);
			break;
		}
		case "TaskCreate":
		case "TaskUpdate":
		case "TaskGet":
		case "TaskList": {
			const { taskItemId, taskStatus, previousTaskStatus, updatedFieldCount, storedTaskCount } = receipt;
			fields = { taskStatus, previousTaskStatus, updatedFieldCount, storedTaskCount };
			if (taskItemId) fields.taskItemId = taskItemId;
			const previous = previousTaskStatus && taskStates.get(previousTaskStatus);
			const current = taskStatus && taskStates.get(taskStatus);

			// 清单优先报告实际状态，只有创建任务时才需要在结果里补充新编号
			const item = taskItemId ? phrase("taskItem", { id: taskItemId }) : undefined;
			const tasks = tally("taskCount", storedTaskCount);
			const state = current ? phrase(current.current) : undefined;
			highlight = state ?? tasks ?? (toolName(call) === "TaskCreate" ? item : undefined);
			summary = phrases(item, tasks, previous && current ? phrase(previous.previous) : undefined,
				state, tally("updatedFields", updatedFieldCount));
			break;
		}
		case "Edit":
		case "MultiEdit":
		case "Write":
			fields = { fileOperation: receipt.fileOperation };
			if (receipt.fileOperation) summary = [phrase(receipt.fileOperation === "create" ? "createFile" : "updateFile")];
			break;
		case "Read": {
			if (receipt.unchanged) {
				fields = { fileOperation: "file_unchanged", readPath: receipt.file?.filePath };
				summary = [phrase("fileUnchangedContentsOmittedFromThe")];
				break;
			}

			// 行号从 1 开始，读到 0 行时保留读数，不构造倒置的起止范围
			if (!receipt.file) return;
			const { filePath, startLine, numLines, totalLines } = receipt.file;
			const last = startLine && numLines ? count(startLine + numLines - 1) : undefined;
			highlight = startLine && last !== undefined && (totalLines === undefined || last <= totalLines)
				? last === startLine ? phrase("readLine", { line: last }) : phrase("readRange", { start: startLine, end: last })
				: tally("readCount", numLines);
			fields = { readPath: filePath, readStartLine: startLine, readLineCount: numLines, totalLines };
			summary = phrases(highlight, tally("fileTotalLines", totalLines));
			break;
		}
		case "Glob":
		case "Grep": {
			const { numFiles, numLines, totalLines, truncated, totalMatches, countIsComplete } = receipt;
			fields = { numFiles, matchLines: numLines, totalMatchLines: totalLines, truncated, totalMatches, countIsComplete };

			// 内容搜索可返回多行但文件数为零，不能据此判断无匹配，计数不完整时优先提示限制
			const files = tally("matchedFiles", numFiles);
			const items = tally("matchedItems", totalMatches);
			const lines = tally("returnedLineCount", numLines);
			const cut = truncated ? phrase("truncated") : undefined;
			const partial = countIsComplete === false ? phrase("incompleteCount") : undefined;
			highlight = cut ?? partial ?? items ?? (numLines ? lines : undefined) ?? files ?? lines;
			summary = phrases(files, items, lines, cut, partial);
			break;
		}
		case "WebFetch": {
			const { code, bytes } = receipt;
			const httpStatus = code !== undefined && code >= 100 && code <= 599 ? code : undefined;
			fields = { httpStatus, bytes };
			highlight = httpStatus === undefined ? undefined : phrase("httpCode", { code: String(httpStatus) });
			summary = phrases(highlight, tally("bytesReceived", bytes));
			break;
		}
		case "WebSearch":
			fields = { searchCount: receipt.searchCount };
			highlight = tally("searchCount", receipt.searchCount);
			summary = phrases(highlight);
			break;
		case "AskUserQuestion":
			fields = { questionCount: receipt.questionCount, answerCount: receipt.answerCount };
			highlight = tally("answerCount", receipt.answerCount);
			summary = phrases(highlight);
			break;
		default:
			return;
	}

	// 主结果与完整预览共享同一条翻译引用，不将展示顺序或语言写入协议字段
	if (highlight) highlight.primary = true;
	Object.assign(call.attributes!, fields);
	Object.assign(result.attributes!, fields);
	if (summary) result.annotations = summary.map(({ primary, ...message }) => ({ message, primary }));
}

/**
 * 按消息聚合本地报告的用量，保留每次采样，变化时优先采用带停止原因的末次读数
 * @param trace 本次追踪
 * @param model 同一 message.id 的模型活动
 */
function measure(trace: TTrace, model: IEntity) {
	const samples = model.attributes!.samples as any[];
	if (!samples.length) return;
	const value = samples.findLast(sample => sample.stop) ?? samples.at(-1);
	const usage = value.usage;
	const at = value.time === undefined ? undefined : { clock: "unix", ms: value.time };
	const changed = samples.some(sample => JSON.stringify(sample.usage) !== JSON.stringify(usage));
	model.attributes!.usage = usage;
	Object.assign(model.attributes!, localized("usageStatus", value.stop ? "readingAtStop" : changed ? "latestChangingReading" : "localReading"));
	if (changed) trace.diagnostics.push({ evidence: [], entity: model.id, severity: "info", ...localized("message", "usageChangedForThisResponseAll") });

	// Claude 的普通输入、缓存读取和缓存写入互不重叠
	const input = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(count).filter(n => n !== undefined);
	const values = new Map([
		["tokens.input", input.length ? input.reduce((a, b) => a + b, 0) : undefined], ["tokens.output", usage.output_tokens],
		["tokens.cached", usage.cache_read_input_tokens], ["tokens.created", usage.cache_creation_input_tokens]
	]);

	// 仅使用有采样时间和完整输入分项的普通调用估算占用，摘要及其他内部行不提供估值
	if (at && value.ordinary && input.length === 3 && values.get("tokens.input") > 0) {
		model.attributes!.contextInputEstimate = true;
		model.attributes!.contextLimit = count(usage.context_window) || undefined;
	}

	// 显式总量独立于分项，缺少全部输入输出时仍可计入累计总消耗
	const total = count(usage.total_tokens);
	if (total !== undefined) {
		model.attributes!.tokenTotal = total;
		if (!input.length && count(usage.output_tokens) === undefined) values.set("tokens.total", total);
	}
	for (const [metric, amount] of values) if (count(amount) !== undefined) {
		trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric, mode: "delta", unit: "token", scope: model.actor!, subject: model.id, value: amount, at,
			deduplicationKey: model.id + "/" + metric, evidence: [model.evidence[value.evidence]!] });
	}
}

/**
 * 在当前执行流读完后核实压缩摘要和显式保留的消息，避免附件、时间倒序和同名标识干扰归属
 * @param trace 活动与已确认的关系
 * @param boundaries 压缩边界及原文件按序列出的保留消息标识，未提供清单时为空值
 * @param summaries 仅含压缩摘要的候选索引
 * @param messages 可回放的用户和助手正文，按原始 UUID 索引
 */
function resolveCompactions(trace: TTrace, boundaries: Map<IEntity, unknown[] | undefined>, summaries: TCandidates, messages: TCandidates) {
	for (const [entity, ids] of boundaries) {
		// 摘要可能写在数条附件之后，只有锚点唯一命中时才将其内容交给压缩活动
		const fields = entity.attributes!;
		const candidates = summaries.get(string(fields.anchor) ?? "");
		const summary = candidates?.length === 1 ? candidates[0] : undefined;
		entity.text = summary?.text;
		fields.summaryState = summary?.attributes?.summaryState ?? (candidates?.length ? "ambiguous" : "missing");
		if (summary) entity.evidence.push(...summary.evidence);
		if (!ids) continue;

		// 只引用明确列出的消息，缺失、重复和多候选不借相邻行补齐，也不重复发布原文或用量
		const retained = [];
		const unique = new Set(ids);
		for (const key of unique) {
			if (typeof key !== "string" || !key) continue;
			const matches = messages.get(key);
			const target = matches?.[0];
			if (!matches || !target?.message || target.sequence >= entity.sequence) continue;

			// 同一原始行的助手正文可以分成多块，跨行重用的 UUID 则没有唯一归属
			if (matches.some(row => row.evidence[0]?.line !== target.evidence[0]?.line || row.message?.speaker !== target.message?.speaker)) continue;
			const body = matches.length === 1 ? target.text : redactSecrets(matches.map(row => row.text).join("\n"));
			const masked = body?.includes(hidden) || undefined;
			retained.push({ role: target.message.speaker, entity: target.id, masked, text: masked || matches.length > 1 ? body : undefined });
			for (const row of matches) trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: row.id },
				kind: "plugin.claude.record.retains", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		fields.retainedMessages = retained;
		fields.retainedCount = retained.length;
		fields.retainedUnresolved = unique.size - retained.length;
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
async function backupRevision(ctx: IPluginContext, trace: TTrace, session: string, entity: IEntity, path: string, backup: any, checkpoint: string) {
	const name = string(backup?.backupFileName);
	const evidence = [...entity.evidence];
	let before: string | undefined;
	if (name && /^[a-z0-9_-]+@v\d+$/i.test(name)) {
		const key = "file-history/" + session + "/" + name;
		try {
			before = await ctx.files.text(key);
			evidence.push({ ...ctx.evidence(key), ...localized("label", "historyBackup") });
		} catch {
			ctx.signal.throwIfAborted();
			trace.diagnostics.push({ evidence: [], ...localized("message", "missingFileHistoryBackup"), entity: entity.id });
		}
	}
	if (!trace.artifacts.some(file => file.path === path)) trace.artifacts.push({ id: path, path });
	trace.revisions.push({ kind: "change", id: entity.id + "/" + path, artifact: path, entity: entity.id, before, checkpoint, epoch: entity.sequence, evidence });
}

/**
 * 按轮次目录核对目标文件，将同一 Windows 盘符绝对路径统一为反斜杠表示
 * @param path 文件历史中的相对路径或工具回执中的路径
 * @param cwd 已核实检查点对应的工作目录，省略时只接受绝对路径
 */
function historyPath(path: string, cwd?: string) {
	// 仅对 Windows 盘符路径转换分隔符，不解析驱动器相对路径、共享目录或上级目录
	const prefix = /^\\\\\?\\/;
	const windows = /^[a-z]:[\\/]/i;
	const base = cwd?.replace(prefix, "");
	const name = path.replace(prefix, "");
	const absolute = windows.test(name) || name.startsWith("/");
	if (!absolute && (!base || !windows.test(base) && !base.startsWith("/") || /^[a-z]:|^\\/i.test(name))) return;
	const full = absolute ? name : base!.replace(/[\\/]$/, "") + "/" + name;
	const normalized = windows.test(full) ? full.replaceAll("\\", "/") : full;
	if (normalized.includes("//") || normalized.split("/").some(segment => segment === "." || segment === "..")) return;
	return windows.test(normalized) ? normalized.replaceAll("/", "\\") : normalized;
}

/**
 * 按检查点、声明和路径核实同一执行流的文件历史，保留原始记录和版本键
 * @param trace 本次追踪，工具配对及变更版本已经建立
 * @param owners 本执行流中的活动及其直接归属
 */
function linkFileHistory(trace: TTrace, owners: Map<IEntity, IEntity>) {
	const history = new Map<string, IEntity>();
	const edits: TCandidates = new Map();
	const paths = new Set<string>();
	const turns: TCandidates = new Map();
	const written = new Map(trace.revisions.map(revision => [revision.entity, revision.artifact]));
	for (const [entity] of owners) {
		if (entity.kind === "file") history.set(entity.id, entity);
		if (entity.kind === "turn") add(turns, entity.attributes?.uuid, entity);
		if (entity.kind !== "tool" || entity.status !== "success" || !["Edit", "Write", "MultiEdit", "Read"].includes(toolName(entity))) continue;
		const read = string(entity.attributes?.readPath ?? entity.attributes?.path);
		const path = toolName(entity) === "Read" ? read : written.get(entity.id);
		const absolute = path && historyPath(path);
		if (absolute) paths.add(absolute);
		if (toolName(entity) !== "Read") add(edits, entity.attributes?.uuid, entity);
	}
	if (!history.size) return;

	// 增量可以先于声明写入，必须在整条流读取后按声明标识和目标文件双重核实
	const replaced = new Set<string>();
	for (const revision of trace.revisions) {
		const file = history.get(revision.entity);
		const turn = file && owners.get(file);
		if (!file || !turn || !revision.checkpoint || turns.get(revision.checkpoint)?.length !== 1
			|| turn.attributes?.uuid !== revision.checkpoint) continue;
		const target = historyPath(revision.artifact, string(turn.attributes?.cwd));
		if (!target || !paths.has(target)) continue;
		if (file.attributes?.sourceType === "file-history-delta") {
			const key = string(file.attributes.fileMessageId);
			const matches = key && edits.get(key)?.filter(call => written.get(call.id) === target && owners.get(owners.get(call)!) === turn);
			if (!matches || matches.length !== 1) continue;
			trace.relations.push({ from: { type: "entity", id: file.id }, to: { type: "entity", id: matches[0]!.id },
				kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		if (revision.artifact === target) continue;
		replaced.add(revision.artifact);
		revision.artifact = target;
	}

	// 旧路径仍可能承载其他未确认的版本或读取，不可直接删除
	if (!replaced.size) return;
	for (const revision of trace.revisions) replaced.delete(revision.artifact);
	for (const relation of trace.relations) replaced.delete(relation.to.id);
	trace.artifacts = trace.artifacts.filter(item => !replaced.has(item.id));
}

/**
 * 将原生差异块转为统一补丁，未提供差异时保留空值
 * @param hunks 已核对字段的文件差异块
 */
function patchText(hunks: ReturnType<typeof patchHunks>) {
	if (!hunks?.length) return;
	const headers = hunks.map(hunk => "@@ -" + hunk.oldStart + "," + hunk.oldLines + " +" + hunk.newStart + "," + hunk.newLines + " @@");
	return { range: headers.join("、"), text: hunks.map((hunk, i) => headers[i] + "\n" + hunk.lines.join("\n")).join("\n") };
}

/**
 * 关联已收到停止回执的唯一同流后台任务，不根据请求本身改写后台任务终态
 * @param trace 本次追踪
 * @param launched 已收到后台启动回执的工具
 * @param stops 停止调用、回执和双方一致的任务标识
 */
function linkStops(trace: TTrace, launched: TCandidates, stops: [IEntity, IEntity, string][]) {
	for (const [call, result, key] of stops) {
		const targets = launched.get(key);
		const target = targets?.[0];
		if (!target || targets?.length !== 1 || target.sequence >= call.sequence) continue;
		const started = target.evidence[1]?.line;
		const requested = call.evidence[0]?.line;
		if (!started || !requested || started >= requested) continue;
		for (const entity of [call, result]) Object.assign(entity.attributes!, { taskId: key, status: "stopped" });
		trace.relations.push({ from: { type: "entity", id: call.id }, to: { type: "entity", id: target.id },
			kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
}

/**
 * 核验缺少行级回执时的原生 Read 输出，保留实际连续行数
 * @param call 同流唯一配对的文件读取请求
 * @param result 已确认成功的原始字符串结果，如 `12\tleft\n13\tright`
 * @param path 工具参数给出的唯一目标
 */
function numberedRead(call: IEntity, result: IEntity, path: string) {
	const attrs = result.attributes!;
	const output = string(attrs.output);
	if (!attrs.assistant || attrs.contentString !== true || !output) return;
	const input = call.attributes!.input as Record<string, unknown>;
	const start = input.offset === undefined ? 1 : count(input.offset);
	const limit = input.limit === undefined ? Infinity : count(input.limit);
	if (!start || !limit) return;

	// 子流常仅保留制表符分隔的原生行号，逐行验证起点、连续性与上限，不接受任意文本或拼接片段
	const prefix = / *([1-9]\d*)\t/y;
	let lines = 0;
	for (let offset = 0; offset < output.length;) {
		prefix.lastIndex = offset;
		const match = prefix.exec(output);
		if (!match || Number(match[1]) !== start + lines || lines >= limit) return;
		lines++;
		const next = output.indexOf("\n", prefix.lastIndex);
		if (next < 0) break;
		offset = next + 1;
	}
	const end = count(start + lines - 1);
	if (!end) return;
	const fields = { readPath: path, readStartLine: start, readLineCount: lines, readSource: "numberedOutput" };
	Object.assign(call.attributes!, fields);
	Object.assign(attrs, fields);
	const summary = lines === 1 ? phrase("readLine", { line: start }) : phrase("readRange", { start, end });
	result.annotations = [{ message: summary, primary: true }];
}

/**
 * 校验工具声明和返回的唯一性，结合结构化回执还原工具及文件操作
 * @param trace 本次追踪
 * @param calls 声明索引
 * @param results 返回索引
 * @param owners 内容块所属对象
 */
function pair(trace: TTrace, calls: TCandidates, results: TCandidates, owners: Map<IEntity, IEntity>) {
	const launched: TCandidates = new Map();
	const stops: [IEntity, IEntity, string][] = [];
	for (const [key, outputs] of results) {
		const candidates = calls.get(key) ?? [];
		const call = candidates[0];
		const result = outputs[0]!;
		const source = result.attributes?.assistant;
		if (!call || candidates.length !== 1 || outputs.length !== 1 || call.sequence >= result.sequence || (source && source !== call.attributes?.uuid)) {
			for (const output of outputs) trace.diagnostics.push({ evidence: [], ...localized("message", "theToolReceiptHasMultipleDeclarations"),
				code: "source.ambiguousRequest", entity: output.id, candidates: candidates.map(item => item.id) });
			continue;
		}

		// 仅在返回行只有一个结果块时采用行级回执
		owners.set(result, call);
		call.evidence.push(...result.evidence);
		const attr = call.attributes!;
		const receipt = result.attributes?.receipt as ReturnType<typeof toolReceipt>;
		const input = attr.input as any;
		attr.output = result.attributes?.output;
		attr.agentId = receipt?.agentId;
		attr.agentType ??= receipt?.agentType;
		attr.totalToolUseCount = receipt?.totalToolUseCount;
		attr.exitCode = receipt?.exitCode;
		attr.status = receipt?.status;
		attr.interrupted = result.attributes?.interrupted;
		attr.denialKind = result.attributes?.denialKind;
		if (receipt?.stdout && receipt.stdout !== attr.output) attr.stdout = receipt.stdout;
		if (receipt?.stderr && receipt.stderr !== attr.output) attr.stderr = receipt.stderr;
		if (receipt) describeReceipt(call, result, receipt);

		// 采用包含执行流、物理行号和块下标的活动标识，避免同名工具或复用的原生标识合并异常
		result.attributes!.callEntity = call.id;
		result.attributes!.displayName = attr.displayName ?? toolName(call);
		result.attributes!.displayNameKey = attr.displayNameKey ?? (call.label && "message" in call.label ? call.label.message.key : undefined);
		if (attr.track) result.attributes!.track = attr.track;

		// 工具回执优先采用明确的毫秒字段，WebSearch 的秒数换算后再次排除溢出
		const seconds = receipt?.durationSeconds;
		call.duration = receipt?.durationMs ?? receipt?.totalDurationMs ?? (seconds === undefined ? undefined : reading(seconds * 1000));
		attr.reportedDuration = call.duration;

		// 消息时间戳只说明从调用到收到结果的跨度，倒序时间不能用于构造执行区间
		if (result.start !== undefined && call.start !== undefined && result.start >= call.start) {
			call.end = result.start;
			attr.wallDuration = result.start - call.start;
		}
		// 终端可在运行一段时间后才切到后台，以真实启动回执为准，不能凭请求参数判断
		const backgroundTaskId = toolName(call) === "Bash" ? receipt?.backgroundTaskId : undefined;
		const background = receipt?.status === "async_launched" || backgroundTaskId && !receipt?.status;
		call.status = result.attributes?.denied ? "denied" : attr.interrupted ? "cancelled"
			: result.attributes?.error || receipt?.success === false || receipt?.status === "failed"
				|| (typeof attr.exitCode === "number" && attr.exitCode !== 0) ? "failed"
			: background ? "pending" : "success";
		result.status = call.status;
		if (call.status === "pending") {
			for (const entity of [call, result]) Object.assign(entity.attributes!, {
				backgroundTask: true, backgroundTaskId, status: "async_launched", agentId: receipt?.agentId
			});
			Object.assign(result.attributes!, localized("displayName", toolName(call) === "Bash" ? "backgroundCommandLaunchReceipt"
				: toolName(call) === "Agent" || toolName(call) === "Task" ? "subagentLaunchReceipt" : "backgroundTaskLaunchReceipt"));
			result.annotations = [{ message: phrase("startedInBackground") }, ...result.annotations ?? []];
			add(launched, backgroundTaskId ?? receipt?.agentId, call);
		}
		if (call.status !== "success") continue;

		// 停止请求需要独立回执中的任务标识，禁止用命令行或相邻事件反推关联
		if (toolName(call) === "TaskStop" && receipt?.stoppedTaskId && receipt.stoppedTaskId === input?.task_id) {
			stops.push([call, result, receipt.stoppedTaskId]);
		}

		// 终端仅采纳明确列出的变更路径，缺少补丁时不从工作区读取或推断新旧内容
		if (toolName(call) === "Bash" && receipt?.bashEditDiff) {
			for (const [i, change] of receipt.bashEditDiff.files.entries()) {
				const path = historyPath(change.path) ?? change.path;
				if (!trace.artifacts.some(artifact => artifact.path === path)) trace.artifacts.push({ id: path, path });
				trace.revisions.push({ kind: "change", id: call.id + "/file/" + i, entity: call.id, artifact: path, epoch: result.sequence,
					evidence: call.evidence, patch: patchText(change.hunks)?.text });
			}
			continue;
		}

		// 只记录有结果的实际文件操作，遮盖占位符不能充当文件路径或修改后的内容
		const rawPath = toolName(call) === "Read" ? receipt?.file?.filePath ?? string(input?.file_path) : receipt?.changedPath ?? string(input?.file_path);
		if (!rawPath || rawPath.includes(hidden) || !["Read", "Edit", "Write", "MultiEdit"].includes(toolName(call))) continue;
		const path = historyPath(rawPath) ?? rawPath;
		if (!trace.artifacts.some(artifact => artifact.path === path)) trace.artifacts.push({ id: path, path });

		// 读取保留到文件的关联和证据，只有实际编辑才生成修改版本
		if (toolName(call) === "Read") {
			if (!receipt) numberedRead(call, result, rawPath);
			if (result.attributes?.readPath) trace.relations.push({ from: { type: "entity", id: call.id }, to: { type: "artifact", id: path },
				kind: "plugin.claude.record.reads", confidence: "confirmed", basis: "source.record", evidence: [] });
			continue;
		}

		// 写入回执可能带有客户端补充的内容，优先采用实际回执，同路径缺少回执正文时才保留请求文本
		const patch = patchText(receipt?.structuredPatch);
		if (patch) attr.patchRange = patch.range;
		const written = receipt?.written ?? (rawPath === input?.file_path ? input?.content : undefined);
		trace.revisions.push({ kind: "change", id: call.id, entity: call.id, artifact: path, epoch: result.sequence, evidence: call.evidence, patch: patch?.text,
			before: typeof receipt?.originalFile === "string" ? receipt.originalFile : undefined,
			after: toolName(call) === "Write" && typeof written === "string" && written !== hidden ? written : undefined });
	}
	linkStops(trace, launched, stops);
	linkFileHistory(trace, owners);
}

/**
 * 解析一条独立的主流或子代理执行流
 * @param ctx 插件资源服务
 * @param trace 本次追踪
 * @param session 主会话 ID
 * @param path JSONL 文件
 * @param queues 本次主会话共享的排队交付索引
 * @param agentId 子代理 ID，主流省略
 */
async function stream(ctx: IPluginContext, trace: TTrace, session: string, path: string, queues: IQueueIndex, agentId?: string): Promise<IStream> {
	const scope = agentId ?? session;
	// 宿主以会话 ID 引用主流，子流必须同时限定主会话与执行者，避免复用的工具 ID 跨流合并
	const nativeScope = agentId ? JSON.stringify([session, agentId]) : session;
	const evidence: IEvidenceRef[] = [];
	let meta;
	if (agentId) {
		const key = path.replace(/\.jsonl$/, ".meta.json");
		try {
			const data = await ctx.json(key);
			meta = { toolUseId: string(data?.toolUseId), agentType: string(data?.agentType), parentAgentId: string(data?.parentAgentId),
				stoppedByUser: flag(data?.stoppedByUser), description: string(data?.description), spawnDepth: count(data?.spawnDepth) };
			evidence.push(project(ctx.evidence(key), meta));
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
	const title = agentId ? (string(meta?.agentType) ?? "Agent") + " · " + agentId : "Claude Code";
	const agent: IEntity = { scope: { stream: scope, segment: session, history: "current" }, id: scope, actor: scope, kind: agentId ? "agent" : "session", label: { raw: title }, type: "event",
		attributes: agentId ? { sessionId: session, agentId, ...localized("displayName", "subagent"), callId: meta?.toolUseId, agentType: meta?.agentType,
			parentAgentId: meta?.parentAgentId, stoppedByUser: meta?.stoppedByUser, spawnDepth: meta?.spawnDepth,
			description: meta?.description, preview: preview(meta?.agentType, meta?.description ?? agentId),
			...localized("explanation", "theSubagentRunsSeparatelyAUnique") }
			: { sessionId: session, ...localized("displayName", "mainClaudeCodeSession"), ...localized("explanation", "questionsModelResponsesAndToolCalls") },
		sequence: trace.entities.length, status: meta?.stoppedByUser ? "cancelled" : undefined, evidence };
	trace.actors.push({ id: scope, name: title, role: "agent" });
	trace.entities.push(agent);

	// 工具和消息标识仅在一条执行流内配对
	const calls: TCandidates = new Map();
	const results: TCandidates = new Map();
	const uuids: TCandidates = new Map();
	const snapshots: TCandidates = new Map();
	const summaries: TCandidates = new Map();
	const messages: TCandidates = new Map();
	const boundaries = new Map<IEntity, unknown[] | undefined>();
	const models = new Map<string, IEntity>();
	const replies: IEntity[] = [];
	const owners = new Map<IEntity, IEntity>();
	const links: Array<[IEntity, TCandidates, string, string]> = [];
	const decisions: IEntity[] = [];
	const tasks = new Map<IEntity, string>();
	let turn: IEntity | undefined;
	let closingModel: IEntity | undefined;

	for await (const { value: row, ref: location } of ctx.jsonl(path)) {
		// 保留物理位置和资源版本，各内容块按自身用途标记证据
		const { label: _label, ...ref } = location;
		if (!belongs(row, session, agentId)) {
			trace.diagnostics.push({ ...localized("message", "skippedARecordFromAnotherExecution"), entity: scope, evidence: [project(ref, { type: row?.type })] });
			continue;
		}

		// 只接受带明确时区的时间文本，禁止用查看者的本机时区补齐记录
		const timestamp = string(row.timestamp) ?? string(row.snapshot?.timestamp);
		const at = timestamp && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? Date.parse(timestamp) : NaN;
		const start = Number.isFinite(at) ? at : undefined;
		const base = scope + "/" + ref.line;

		// 子代理的时间坐标只表示首条有时间的记录，不能据此推定实际启动和结束时刻
		if (agentId && start !== undefined && agent.start === undefined) {
			agent.start = start;
			agent.attributes!.firstRecordTime = start;
			agent.attributes!.explanation += "，时间定位到子代理日志首条有时间的记录";
			agent.attributes!.explanationArgs = { reason: { key: agent.attributes!.explanationKey } };
			agent.attributes!.explanationKey = "subagentStartTime";
			agent.evidence.push({ ...project(ref, { timestamp }), ...localized("label", "firstTimestampedRecord") });
		}

		/**
		 * 建立带当前行位置和执行归属的活动，内容块沿用原始下标
		 * @param kind 活动类别
		 * @param title 保留配对与角色识别所需的原始名称
		 * @param ev 当前活动允许展示的证据
		 * @param extra 状态、结构化属性和关联标识
		 * @param owner 已确认的上级活动，缺省归入当前轮次或执行流
		 */
		const emit = (kind: string, title: string | Pick<IEntity, "label">, ev: IEvidenceRef, extra: Partial<IEntity> = {}, owner = turn ?? agent): IEntity => {
			const entity: IEntity = { scope: { stream: scope, segment: session, history: "current" }, id: base + "/" + kind + "/" + (ev.block ?? ""), actor: scope, kind, type: "event", ...(typeof title === "string" ? { label: { raw: title } } : title),
				start, sequence: trace.entities.length, evidence: [ev], ...extra };
			trace.entities.push(entity);
			owners.set(entity, owner);
			return entity;
		};
		const msg = row.message;
		const content = msg?.content;
		const blocks = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
		const resultCount = blocks.filter((block: any) => block?.type === "tool_result").length;

		// 快照指向用户输入，增量的 messageId 则指向工具声明所在的助手行
		if (row.type === "file-history-snapshot" || row.type === "file-history-delta") {
			const snapshot = row.type === "file-history-snapshot";
			const checkpoint = snapshot ? row.messageId : row.snapshotMessageId;
			const files = snapshot ? row.snapshot?.trackedFileBackups : string(row.trackingPath) && { [row.trackingPath]: row.backup };
			const entries = files && typeof files === "object" && !Array.isArray(files) ? Object.entries(files) : undefined;
			const trackedCount = snapshot ? entries?.length : undefined;
			const backupVersion = count(row.backup?.version);
			const facts = { checkpoint, fileMessageId: string(row.messageId), path: string(row.trackingPath),
				trackedCount, backupVersion, isSnapshotUpdate: flag(row.isSnapshotUpdate) };
			const attributes = { ...facts, sourceType: row.type, preview: snapshot
				? trackedCount === undefined ? undefined : "跟踪 " + trackedCount + " 个文件"
				: preview(facts.path, backupVersion === undefined ? undefined : "备份 v" + backupVersion),
				...localized("explanation", snapshot ? "fileCheckpointAndTrackedBackupsRecorded" : "filesAtThisCheckpointBackupsReflect") };
			const entity = emit("file", localized("title", snapshot ? "fileHistorySnapshot" : "fileHistoryDelta"), ref, { attributes });
			localizePreview(entity, facts.path, snapshot ? tally("trackedFileCount", trackedCount) :
				backupVersion === undefined ? undefined : phrase("backupNumber", { version: String(backupVersion) }));
			if (snapshot) add(snapshots, checkpoint, entity);
			else links.push([entity, snapshots, checkpoint, "checkpoint"]);
			links.push([entity, uuids, row.messageId, "references"]);
			for (const [path, backup] of entries ?? []) await backupRevision(ctx, trace, session, entity, path, backup, checkpoint);
			continue;
		}

		// 压缩摘要按上下文展示，允许边界引用文件后方的摘要，不作为新的用户提问
		if (row.subtype === "compact_boundary" || row.isCompactSummary) {
			const m = row.compactMetadata;
			const duration = reading(m?.durationMs);

			// 保留段内可能夹有独立队列记录，仅统计显式列出的标识，不根据行号差值估算
			const preserved = m?.preservedMessages;
			const facts = { before: count(m?.preTokens), after: count(m?.postTokens), trigger: string(m?.trigger),
				preservedCount: Array.isArray(preserved?.uuids) ? preserved.uuids.length : undefined,
				referenceCount: Array.isArray(preserved?.allUuids) ? preserved.allUuids.length : undefined,
				headUuid: string(m?.preservedSegment?.headUuid), tailUuid: string(m?.preservedSegment?.tailUuid),
				anchor: string(m?.preservedSegment?.anchorUuid), uuid: string(row.uuid) };
			// 摘要本身属于上下文，正文只保留明确可见的文本块，避免把私有块通过证据再次暴露
			const readable = row.isCompactSummary && visibleSource(row) && visibleSource(msg);
			const body = readable ? string(redactSecrets(text(blocks.filter(visibleSource)))) : undefined;
			const summaryState = !readable ? "masked" : !body?.trim() ? "missing" : body.includes(hidden) ? "masked"
				: row.truncated || blocks.some((block: any) => !visibleSource(block) || block?.truncated) ? "partial" : "available";
			const attributes = { ...facts, sourceType: row.isCompactSummary ? "isCompactSummary" : "compact_boundary",
				...(row.isCompactSummary ? { summaryState } : {
					compactionStage: start === undefined && duration !== undefined ? "duration" : "checkpoint",
					contextBefore: facts.before, contextBeforeQuality: facts.before === undefined ? undefined : "measured",
					contextAfter: facts.after, contextAfterQuality: facts.after === undefined ? undefined : "measured",
					contextQuality: facts.after === undefined ? undefined : "measured",
					contextLimit: count(m?.contextWindow) || undefined,
				}),
				...localized("explanation", row.isCompactSummary ? "internalCompactionSummaryOnlyVerifiableMetadata" : "contextSizesBeforeAndAfterCompaction"),
				masked: body?.includes(hidden) || undefined, preview: preview(facts.trigger,
					facts.before === undefined ? undefined : "压缩前 " + facts.before + " Token",
					facts.after === undefined ? undefined : "压缩后 " + facts.after + " Token") };
			const entity = emit(row.isCompactSummary ? "context" : "compaction", localized("title", row.isCompactSummary ? "compactionSummary" : "contextCompaction"),
				project(ref, { ...facts, durationMs: duration, isCompactSummary: flag(row.isCompactSummary), text: body }), { text: body, attributes, duration });
			localizePreview(entity, facts.trigger, tally("beforeTokens", facts.before), tally("afterTokens", facts.after));
			add(uuids, row.uuid, entity);
			if (row.type === "user" && row.isCompactSummary) add(summaries, row.uuid, entity);
			if (row.isCompactSummary) continue;
			boundaries.set(entity, Array.isArray(preserved?.uuids) ? preserved.uuids : undefined);
			if (attributes.anchor) links.push([entity, summaries, attributes.anchor, "references"]);
			if (attributes.after !== undefined) trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, subject: entity.id,
				at: start === undefined ? undefined : { clock: "unix", ms: start },
				metric: "context.tokens", mode: "gauge", unit: "token", value: attributes.after, scope, evidence: entity.evidence });
			continue;
		}

		// 同一执行流反复保存的费用是累计估算，保留定价不完整的标记
		if (row.type === "cost-state") {
			const cost = reading(row.totalCostUSD);
			const facts = { cost, pricingIncomplete: flag(row.hasUnknownModelCost), modelUsage: row.modelUsage,
				costStartTime: reading(row.startTime), totalDuration: reading(row.totalDuration), totalToolDuration: reading(row.totalToolDuration),
				totalAPIDuration: reading(row.totalAPIDuration), totalAPIDurationWithoutRetries: reading(row.totalAPIDurationWithoutRetries),
				totalLinesAdded: count(row.totalLinesAdded), totalLinesRemoved: count(row.totalLinesRemoved) };
			const attributes = { ...facts, sourceType: row.type, ...localized("explanation", "cumulativeClientEstimateBasedOnKnown"),
				preview: preview(cost === undefined ? undefined : cost + " USD", facts.pricingIncomplete ? "定价不完整" : undefined) };
			const entity = emit("claude.cost", localized("title", "estimatedClientCostToDate"), project(ref, facts), { attributes });
			localizePreview(entity, undefined, cost === undefined ? undefined : phrase("estimatedCost", { amount: String(cost) }),
				facts.pricingIncomplete ? phrase("incompletePricing") : undefined);
			if (cost !== undefined) trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1,
				subject: entity.id, metric: "cost.usd", unit: "USD", value: cost, mode: "estimate",
				scope, deduplicationKey: scope, evidence: entity.evidence
			});
			continue;
		}
		if (row.type === "system" && row.subtype === "api_error") {
			const facts = { httpStatus: count(row.error?.status), retry: count(row.retryAttempt), retries: count(row.maxRetries), retryAfter: count(row.retryInMs) };
			const attributes = { ...facts, sourceType: row.subtype, recordType: row.type,
				...localized("explanation", "theModelRequestFailedRetryDelay"),
				preview: preview(facts.httpStatus === undefined ? undefined : "HTTP " + facts.httpStatus,
					facts.retryAfter === undefined ? undefined : facts.retryAfter + " ms 后重试") };
			const error = emit("claude.apiError", localized("title", "modelRequestFailed"), project(ref, { ...facts, error: row.error }), { status: "failed", attributes });
			if (facts.retryAfter !== undefined) localizePreview(error, facts.httpStatus === undefined ? undefined : "HTTP " + facts.httpStatus,
				phrase("retryDelay", { ms: facts.retryAfter }));
			continue;
		}

		// 只有移除记录可与补充输入核对，缺少任意关联键都不能按时间或位置补配
		if (row.type === "queue-operation") {
			const operation = string(row.operation);
			const reason = string(row.reason);
			const commandUuid = string(row.commandUuid);
			const deliveryId = string(row.deliveryId);
			const facts = { operation, reason, commandUuid, deliveryId, uuid: string(row.uuid) };
			const attributes = { ...facts, sourceType: row.type, ...queueActivity(operation, reason) };
			const queue = emit("claude.queue", attributes.displayName, project(ref, row), { attributes });
			if (operation === "remove" && commandUuid && deliveryId) add(queues.removals, JSON.stringify([commandUuid, deliveryId]), queue);
			continue;
		}

		// 仅已确认的人工补充进入发言列表，其他附件保留来源、摘要与原有的可读内容
		if (row.type === "attachment") {
			const attachment = row.attachment;
			const attachmentType = string(attachment?.type);
			const commandUuid = string(attachment?.source_uuid);
			const deliveryId = string(attachment?.delivery_id);
			const facts = { attachmentType, commandUuid, deliveryId, uuid: string(row.uuid),
				origin: string(attachment?.origin?.kind), humanTurn: flag(attachment?.humanTurn), isMeta: flag(attachment?.isMeta) };
			const sourceType = attachmentType ?? row.type;
			if (attachmentType === "queued_command" && !row.isMeta && !attachment.isMeta && facts.humanTurn && facts.origin === "human") {
				const prompt = redactSecrets(text(attachment.prompt));
				const entity = emit("message.user", localized("title", "followUp"), project(ref, { ...facts, prompt }), { text: prompt,
					message: { speaker: "user", stage: "followUp" },
					attributes: { ...facts, sourceType, ...localized("explanation", "aUserFollowUpWasDelivered") } });
				if (commandUuid && deliveryId) add(queues.deliveries, JSON.stringify([commandUuid, deliveryId]), entity);
				add(uuids, row.uuid, entity);
				if (visibleSource(row) && visibleSource(attachment) && (!Array.isArray(attachment.prompt) || attachment.prompt.every(visibleSource))) {
					add(messages, row.uuid, entity);
				}
			} else {
				const { facts: metadata, previewMessages, ...description } = attachmentActivity(attachment);
				const visible = { ...facts, ...metadata };
				const evidence = project(ref, { ...visible, attachment });
				const attributes = { ...visible, ...description, sourceType, recordType: row.type, masked: evidence.masked };
				const decision = attachmentType === "hook_permission_decision";
				const entity = emit(decision || attachmentType === "command_permissions" ? "permission" : "claude.attachment",
					description.displayName, evidence, { attributes, annotations: previewMessages?.map(({ primary, ...message }) => ({ message, primary })), status: decision && attachment.decision === "deny" ? "denied" : undefined });
				if (attachmentType === "queued_command" && facts.origin === "task-notification") rememberNotification(entity, row);
				if (attachmentType === "queued_command" && (facts.origin === "peer" || facts.origin === "coordinator")) rememberPeer(entity, attachment);
				if (decision) decisions.push(entity);
				if (!decision && string(entity.attributes?.callId)) links.push([entity, calls, attachment.toolUseID, "references"]);
				if (attachmentType === "task_status" && attachment.taskType === "local_agent" && string(attachment.taskId)) {
					tasks.set(entity, attachment.taskId);
				}
				if (attachmentType === "queued_command" && commandUuid && deliveryId && (facts.origin === "task-notification" || facts.origin === "peer")) {
					add(queues.deliveries, JSON.stringify([commandUuid, deliveryId]), entity);
				}
			}
			continue;
		}

		// 工具结果虽然由 user 行承载，不能据此开启下一轮
		const assistant = row.type === "assistant";
		if (!assistant && row.type !== "user") {
			const { attributes } = recordActivity(row);
			const kind = /permission/i.test(attributes.sourceType) ? "permission" : "claude.record";
			emit(kind, attributes.sourceType, project(ref, row), { attributes });
			continue;
		}
		const visible = assistant || human(row);
		const allowImages = ctx.image && visible && visibleSource(row) && visibleSource(msg);
		const position = { promptIndex: count(row.turnPosition?.promptIndex), turnIndex: count(row.turnPosition?.turnIndex) };
		if (!visible && !resultCount) {
			const cancelled = /^\[Request interrupted by user(?: for tool use)?\]$/.test(text(content).trim());
			const notice = row.origin?.kind === "task-notification";
			const facts = { uuid: string(row.uuid), origin: string(row.origin?.kind), isMeta: flag(row.isMeta),
				senderTaskId: row.origin?.kind === "peer" ? taskKey(row.origin.senderTaskId) : undefined,
				turnCompanion: flag(row.turnCompanion), callId: row.turnCompanion ? string(row.sourceToolUseID) : undefined, ...position };
			const sender = facts.origin === "coordinator" ? "coordinatorMessage" : facts.origin === "peer" ? "peerMessage" : undefined;
			const body = redactSecrets(text(content));
			const attributes = { ...facts, sourceType: row.type, masked: body.includes(hidden) || undefined,
				...localized("displayName", cancelled ? "userInterruption" : notice ? "taskNotification" : facts.turnCompanion ? "additionalTurnContext" : sender ?? "internalMessage"),
				track: sender ? "agent" : undefined,
				...localized("explanation", cancelled ? "theUserRequestedInterruptionOfThis" : notice ? "backgroundTaskNotificationWithinThisTurn"
					: facts.turnCompanion ? "additionalContextForTheTurnA"
					: sender ? "internalAgentMessageOnlyTheSource" : "internalClientDataOnlyTheSource") };

			// 内部正文合并后处理，块级证据保留原始下标，不把通知或代理转发归为人工提问
			const evidence = project(ref, cancelled ? { ...facts, interrupted: true, timestamp } : { ...facts, text: body }, Array.isArray(content) && blocks.length ? 0 : undefined);
			const entity = emit(cancelled ? "claude.interrupt" : "context", attributes.displayName,
				evidence, { text: body || undefined, attributes, status: cancelled ? "cancelled" : undefined });
			for (let i = 1; i < blocks.length; i++) entity.evidence.push(project(ref, facts, i));
			if (facts.callId) links.push([entity, calls, facts.callId, "references"]);
			if (notice && !cancelled) rememberNotification(entity, row);
			if (sender && !cancelled) rememberPeer(entity, row);
			if (cancelled && turn) observeEnd(turn, "user_interrupt", evidence, start);
			continue;
		}
		if (!assistant && visible && !resultCount && blocks.length) {
			// 标题只说明轮次来源，提问交给宿主整体遮盖后生成短预览
			const facts = { uuid: string(row.uuid), cwd: string(row.cwd), origin: string(row.origin?.kind),
				permissionMode: string(row.permissionMode), ...position };
			const attributes = { ...facts, sourceType: row.type, preview: string(redactSecrets(text(content))),
				...localized("explanation", agentId ? "aParentAgentInputStartedThis" : "thisInputStartsAConversationTurn") };
			turn = emit("turn", localized("title", agentId ? "subagentTurn" : "userInput"), project(ref, facts), { attributes }, agent);
			closingModel = undefined;
		}

		// 停止原因可能单独写在没有用量的末行，不应丢失之前的有效采样
		let model: IEntity | undefined;
		if (assistant) {
			const messageId = string(msg?.id);
			const reference = project(ref, { id: messageId, model: msg?.model, usage: msg?.usage, stop: msg?.stop_reason, stop_sequence: msg?.stop_sequence, uuid: row.uuid });
			model = messageId ? models.get(messageId) : undefined;
			if (model) model.evidence.push(reference);
			else {
				model = emit("model", string(msg?.model) ?? localized("title", "modelResponse"), reference, {
					keys: messageId ? [{ namespace: "claude.message", scope: nativeScope, value: messageId }] : [],
					attributes: { sourceType: row.type, ...localized("displayName", "modelResponse"), model: string(msg?.model), messageId, samples: [],
						...localized("explanation", "usageSamplesAreMergedByResponse") }
				});
				if (messageId) models.set(messageId, model);
				else if (msg?.usage) {
					model.attributes!.tokenIncomplete = true;
					trace.diagnostics.push({ evidence: [], ...localized("message", "missingMessageIdUsageExcludedFrom"), entity: model.id });
				}
			}
			const attributes = model.attributes!;
			attributes.model ??= string(msg?.model);
			if (string(msg?.stop_reason)) attributes.stopReason = msg.stop_reason;
			attributes.preview = preview(string(attributes.model), string(attributes.stopReason));

			// 迟到的其他轮次标记不能结束当前轮次，工具派发同样不算本轮结束
			if (turn && owners.get(model) === turn && (msg?.stop_reason === "end_turn" || msg?.stop_reason === "stop_sequence")) {
				const end = project(ref, { id: messageId, uuid: string(row.uuid), stop_reason: msg.stop_reason, timestamp });
				const state = turn.attributes!;
				if (!state.turnEndReason) {
					closingModel = model;
					observeEnd(turn, msg.stop_reason, end, start);
				} else if (closingModel === model && state.turnEndReason === msg.stop_reason && start !== undefined
					&& (turn.start === undefined || start >= turn.start) && (typeof state.observedEnd !== "number" || start > state.observedEnd)) {
					// 同一响应的多个分块可能各带停止标记，保留最后一个有效时刻及其原始证据
					state.observedEnd = start;
					turn.evidence[turn.evidence.length - 1] = { ...end, ...localized("label", "turnEndReason") };
				}
			}
			if (msg?.usage) (model.attributes!.samples as any[]).push({
				usage: msg.usage, line: ref.line, time: start, stop: msg.stop_reason, evidence: model.evidence.length - 1,
				ordinary: visibleSource(row) && visibleSource(msg) && !row.isApiErrorMessage && !row.isCompactSummary && msg.model !== "<synthetic>"
			});
			add(uuids, row.uuid, model);
		}

		// 同一行只产生一条人工发言，快照按整条消息的 UUID 引用，附件也可以单独定位
		let imageOwner: IEntity | undefined;
		if (!assistant && visible && !resultCount) {
			const parts = blocks.flatMap((block: any, i: number) => block?.type === "text" && string(block.text) ? [i] : []);
			const imageCount = blocks.filter((block: any) => block?.type === "image").length;
			const documentCount = blocks.filter((block: any) => block?.type === "document").length;
			const first = parts[0] ?? blocks.findIndex((block: any) => block?.type === "image" || block?.type === "document");
			if (first >= 0) {
				const body = redactSecrets(text(content));
				const title = localized("title", agentId ? "dispatchedInput" : body ? "user" : imageCount ? "imageInput" : "documentInput");
				const attributes = { sourceType: row.type, uuid: string(row.uuid), imageCount: imageCount || undefined,
					inputKind: !body && imageCount ? "image" : undefined,
					documentCount: documentCount || undefined, textBlockCount: parts.length > 1 ? parts.length : undefined,
					masked: body.includes(hidden) || undefined, ...localized("explanation", agentId ? "taskInputSentFromTheParent"
						: imageCount || documentCount ? "inputTextIsCombinedOnlyAttachment" : "visibleTextInThisInput") };

				// 多段正文交由宿主整体遮盖，块级证据不再单独复制可能被截开的敏感文本
				const evidence = blocks.flatMap((block: any, i: number) => {
					if (block?.type !== "text" && block?.type !== "image" && block?.type !== "document") return [];
					const facts = block.type === "text" && parts.length === 1 ? { type: block.type, text: block.text } : { type: block.type };
					return [project(ref, facts, Array.isArray(content) ? i : undefined)];
				});
				const ev = evidence.find((item: IEvidenceRef) => item.block === first) ?? evidence[0]!;
				const entity = emit("message.user", title, ev, { attributes, text: body || undefined, evidence,
					message: { speaker: "user", stage: agentId ? "delegatedInput" : "input" } });
				imageOwner = entity;
				add(uuids, row.uuid, entity);
				if (visibleSource(row) && visibleSource(msg) && blocks.every(visibleSource)) add(messages, row.uuid, entity);
			}
		}

		// 原始下标包括遮盖的思考和图片块，不能依据过滤后的数组重新编号
		for (const [i, block] of blocks.entries()) {
			if (!block) continue;
			const index = Array.isArray(content) ? i : undefined;
			if (assistant && (block.type === "thinking" || block.type === "redacted_thinking")) {
				// 只有实际记录的明文可作为模型观察查看，密文和校验签名不能当成回复正文
				const body = block.type === "thinking" ? string(block.thinking) ?? string(block.text) : undefined;
				const thought = body && redactSecrets(body);
				const attributes = { sourceType: block.type, masked: !thought || thought !== body, track: "model",
					...localized("explanation", "onlyTheModelResponseAndOriginal") };
				emit("claude.thinking", localized("title", block.type === "thinking" ? "thinkingFragment" : "redactedThinkingFragment"),
					project(ref, { type: block.type, thinking: thought }, index), { type: "observation", text: thought, attributes }, model);
			} else if (assistant && block.type === "tool_use") {
				// 保留工具原名用于派发和文件判断，预览消息不混入操作参数和证据
				const rawName = string(block.name);
				const name = rawName ?? translations.toolCall.zh;
				const input = toolInput(block.input);
				const { previewMessages, ...description } = toolActivity(name, input);
				const attributes = { input, uuid: row.uuid, callId: block.id, cwd: string(row.cwd), sourceType: rawName ?? block.type, ...description };
				const entity = emit("tool", rawName ?? localized("title", "toolCall"), project(ref, { type: block.type, name: block.name, id: block.id, input }, index), {
					type: "span", status: "pending", attributes, annotations: previewMessages?.map(({ primary, ...message }) => ({ message, primary })),
					keys: string(block.id) ? [{ namespace: "claude.tool", scope: nativeScope, value: block.id }] : []
				}, model);
				add(calls, block.id, entity);
				if (name === "SendMessage") rememberPeer(entity, block);
				if (!string(block.id)) trace.diagnostics.push({ evidence: [], ...localized("message", "toolDeclarationLacksACallId"), entity: entity.id });
			} else if (!assistant && block.type === "tool_result") {
				// 行级回执与拒绝标记都只归给唯一结果，附件块和思考块不进入输出
				const receipt = resultCount === 1 ? toolReceipt(row.toolUseResult) : undefined;
				const denialKind = resultCount === 1 ? string(row.toolDenialKind) : undefined;
				const facts = { output: redactSecrets(text(block.content)), assistant: string(row.sourceToolAssistantUUID), error: flag(block.is_error),
					callId: string(block.tool_use_id), denialKind, receipt };
				const rule = denialKind === "permission-rule";
				const attributes = { ...facts, sourceType: block.type, status: receipt?.status, contentString: typeof block.content === "string",
					interrupted: denialKind === "interrupted" ? true : receipt?.interrupted,
					denied: rule || denialKind === "user-rejected" ? true : undefined,
					exitCode: receipt?.exitCode,
					...localized("explanation", "visibleToolOutputTheRequestIs") };
				const details = receiptDetails(row.toolUseResult, receipt, facts.output);
				const entity = emit("tool.result", localized("title", "toolResult"), project(ref, { ...facts, details }, index), { attributes });
				if (allowImages && visibleSource(block)) registerImages(ctx, entity, ref, block.content, resultCount === 1 ? row.toolUseResult : undefined);
				if (attributes.denied) emit("permission", localized("title", rule ? "deniedByPolicy" : "markedAsDeniedByTheUser"), project(ref, { toolDenialKind: denialKind }), {
					status: "denied", attributes: { sourceType: "toolDenialKind", denialKind, callId: facts.callId,
						...localized("explanation", rule ? "permissionRulesBlockedTheToolA"
							: "theClientMarkedThisCallAs") }
				}, entity);
				add(results, block.tool_use_id, entity);
				add(uuids, row.uuid, entity);
				if (!string(block.tool_use_id)) trace.diagnostics.push({ evidence: [], ...localized("message", "toolResultLacksACallId"), entity: entity.id });
			} else if (visible && (assistant || resultCount) && block.type === "text" && string(block.text)) {
				const attributes = { sourceType: row.type, uuid: string(row.uuid), ...localized("explanation", assistant
					? "visibleTextFromTheModelResponse" : agentId ? "taskInputSentFromTheParent" : "visibleTextInThisInput") };
				const body = redactSecrets(block.text);
				const entity = emit(assistant ? "message.assistant" : "message.user", localized("title", assistant ? "assistant" : agentId ? "dispatchedInput" : "user"),
					project(ref, { type: block.type, text: body }, index), { text: body, attributes,
						message: assistant ? { speaker: "assistant", stage: "unknown" } : { speaker: "user", stage: agentId ? "delegatedInput" : "input" } }, model ?? turn);
				if (visibleSource(row) && visibleSource(msg) && visibleSource(block)) add(messages, row.uuid, entity);
				if (assistant) {
					replies.push(entity);
					imageOwner ??= entity;
				} else add(uuids, row.uuid, entity);
			} else if (!assistant && visible && (block.type === "image" || block.type === "document")) {
				// 附件与正文分别提供证据，仅正文所在的消息进入对话目录
				const image = block.type === "image";
				const evidence = project(ref, block, index);
				const attributes = { sourceType: block.type, masked: image || block.source?.type === "base64" || evidence.masked,
					...localized("explanation", "onlyTheAttachmentTypeAndOriginal") };
				const attachment = emit("claude.attachment", localized("title", image ? "imageInput" : "documentInput"),
					evidence, { attributes });
				if (allowImages && image && !imageOwner) registerImages(ctx, attachment, ref, [block]);
			}
		}

		// 助手分段文字各自保留原定位，图片只附在同一物理行的首条回复，纯图另建一条发言
		if (assistant && allowImages) {
			const refs = blocks.flatMap((block: any, i: number) => block?.type === "image" && visibleSource(block) && visibleSource(block.source) ?
				[project(ref, { type: block.type }, i)] : []);
			if (refs.length) {
				if (!imageOwner) {
					imageOwner = emit("message.assistant", localized("title", "assistant"), refs[0]!, {
						evidence: refs, attributes: { sourceType: row.type, uuid: string(row.uuid) },
						message: { speaker: "assistant", stage: "unknown" }
					}, model);
					replies.push(imageOwner);
				} else imageOwner.evidence.push(...refs);
			}
		}
		if (allowImages && imageOwner) registerImages(ctx, imageOwner, ref, content);
	}
	pair(trace, calls, results, owners);
	resolveCompactions(trace, boundaries, summaries, messages);

	// 停止原因可能出现在同一响应的末行，结束轮次与显式最终答复分开
	for (const reply of replies) {
		const reason = owners.get(reply)?.attributes?.stopReason;
		if (reason === "tool_use") {
			reply.attributes!.phase = "commentary";
			reply.message!.stage = "progress";
		} else if (reason === "end_turn" || reason === "stop_sequence") reply.message!.stage = "turnEnd";
	}

	// 权限钩子必须位于已确认的一对调用和回执之间，不能根据相邻位置推测授权对象
	for (const decision of decisions) {
		const key = string(decision.attributes?.callId);
		if (!key) continue;
		const call = calls.get(key)?.[0];
		const result = results.get(key)?.[0];
		if (!call || result?.attributes?.callEntity !== call.id || decision.sequence <= call.sequence || decision.sequence >= result.sequence) continue;
		owners.set(decision, call);
		decision.attributes!.callEntity = call.id;
	}
	// 日志读完才有本次打开的资源版本，文件本身排在元数据和时间证据之前
	agent.evidence.unshift(ctx.evidence(path));
	for (const entity of models.values()) measure(trace, entity);
	for (const [entity, owner] of owners) {
		// 拒绝授权从唯一配对的结果继承调用标识，未配对的权限事件保留独立身份
		if (entity.kind === "permission" && owner.kind === "tool.result" && owner.attributes?.callEntity) {
			entity.attributes!.callEntity = owner.attributes.callEntity;
		}
		trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id: entity.id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
	for (const [entity, index, key, kind] of links) {
		const candidates = index.get(key);
		if (candidates?.length === 1) trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: candidates[0]!.id },
			kind: "plugin.claude.record." + kind, confidence: "confirmed", basis: "source.record", evidence: [] });
		else if (candidates) trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", "multipleMatchesForThisCorrelationId"), candidates: candidates.map(e => e.id) });
	}
	return { calls, tasks, agent, tool: string(meta?.toolUseId), parent: string(meta?.parentAgentId) };
}

/**
 * 使用派发元数据及主流回执交叉核对代理归属
 * @param ctx 插件资源服务
 * @param entry 选定的主会话
 */
export async function readStreams(ctx: IPluginContext, entry: IEntryPoint) {
	const path = await ctx.files.resolve(entry);
	const session = sessionFile.exec(path)?.[1];
	if (!session || entry.id !== session) throw new Error("Claude Code 主会话路径或身份无效");
	const trace: TTrace = { actors: [], entities: [], references: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const queues: IQueueIndex = { deliveries: new Map(), removals: new Map() };
	const main = await stream(ctx, trace, session, path, queues);
	const streams = new Map<string, IStream>([[session, main]]);
	const prefix = path.slice(0, -6) + "/subagents/";
	for await (const file of ctx.files.glob(prefix + "agent-*.jsonl")) {
		const agent = /^agent-([\w-]+)\.jsonl$/.exec(file.name)?.[1];
		if (!agent || streams.has(agent) || !file.key.startsWith(prefix)) continue;
		streams.set(agent, await stream(ctx, trace, session, file.key, queues, agent));
	}

	// 先登记全部候选，再将一对一且无循环的执行流挂到派发工具下
	const targets = new Map<IEntity, IEntity[]>();
	for (const [id, child] of streams) {
		if (child === main) continue;
		const parent = streams.get(child.parent ?? session);
		const declarations = parent ? [...parent.calls.values()].flat().filter(e => ["Task", "Agent"].includes(toolName(e))) : [];
		const candidates = declarations.filter(e => (child.tool || e.attributes?.agentId)
			&& (!child.tool || e.attributes?.callId === child.tool) && (!e.attributes?.agentId || e.attributes.agentId === id));
		const call = candidates[0];
		if (!call || candidates.length !== 1 || parent === child) {
			trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "noUniqueSubagentDispatch"), candidates: candidates.map(e => e.id) });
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
			trace.diagnostics.push({ evidence: [], entity: call.id, ...localized("message", "conflictingDispatchRelationships"), candidates: agents.map(e => e.id) });
			continue;
		}
		parents.set(child.id, call.actor!);
		trace.relations.push({ from: { type: "entity", id: call.id }, to: { type: "entity", id: child.id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
	linkQueue(trace, queues, parents);
	linkPeers(trace, parents);

	// 同一上级下的多个代理可以互相收到状态快照，只引用已核实派发的目标，不改写任务最终状态
	for (const stream of streams.values()) for (const [status, target] of stream.tasks) {
		const parent = parents.get(target);
		if (parent && (stream.agent.id === parent || parents.get(stream.agent.id) === parent)) {
			trace.relations.push({ from: { type: "entity", id: status.id }, to: { type: "entity", id: target },
				kind: "plugin.claude.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
	}
	linkNotifications(trace);
	return trace;
}

/**
 * 在主流和全部子流完成配对后一次提交标准活动
 * @param ctx 当前授权目录
 * @param entry 主会话入口
 * @param id 用于扩展关系的插件标识
 */
async function* open(ctx: IPluginContext, entry: IEntryPoint, id: string) {
	const trace = await readStreams(ctx, entry);
	complete(trace, entry, id);
	yield JSON.parse(JSON.stringify(trace));
}

/** 官方来源和演示实例共用视图贡献项 */
const manifest = {
	name: "Claude Code", version: pluginPackage.version,
	provides: ["claude.session", "claude.message", "claude.tool", "claude.task"],
	contributes: {
		fields, inspectors,
		tracks: [{ id: "agents", type: "event", kind: "agent", label: { key: "subagentLog" } }],
		columns: [{ id: "model", label: { key: "model" }, field: "model" }],
		metrics: [
			{ id: "tokens.input", label: { key: "input" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.output", label: { key: "output" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.total", label: { key: "totalTokens" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.cached", label: { key: "cacheHits" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "tokens.created", label: { key: "cacheWrites" }, unit: "token", aggregation: "sum", mode: "delta" },
			{ id: "context.tokens", label: { key: "postCompactionReading" }, unit: "token", aggregation: "last", mode: "gauge" },
			{ id: "cost.usd", label: { key: "clientCostEstimate" }, unit: "USD", aggregation: "last", mode: "estimate" }
		]
	}
} satisfies Pick<IPlugin, "name" | "version" | "provides" | "contributes">;

/**
 * 以独立命名空间提供同一套 Claude Code 协议和词典
 * @param id 来源标识，缺省使用官方插件名
 */
export function createSource(id = "claude") {
	return definePlugin({
		...manifest, id, apiVersion: 2, roots: [], messages: dictionary(id).messages,
		source: { discover, open: (ctx, entry) => open(ctx, entry, id) },
	});
}

export default createSource();
