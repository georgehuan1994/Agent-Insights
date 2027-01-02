import { extendExplanation, indexed, localized, localizePreview, phrase, translations } from "./translations.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { IEntity, IPluginContext } from "@agent-insights/sdk";
import { resource } from "./edits.js";
import { connectFragments } from "./fragments.js";
import { imageAttachment, localImages, privateImage, publishImages, type TLocalImages } from "./images.js";
import { historyEvents, requestEvents, retryEvent } from "./local-history.js";
import { describePart } from "./local-parts.js";
import { pairTools, type IRequestTools } from "./local-pairing.js";
import { confirmationLabel, describeTool, parameterFields, parameters, toolName } from "./local-tools.js";
import { toolOutput } from "./local-result.js";
import { count, list, projected, record, type IQueueChange, type TRecordData, type Replay } from "./replay.js";
import { argumentsOf as protectToolData, visible } from "./sdk-display.js";

import { action } from "./actions.js";
import { attach, displayFields, type TTrace } from "./facts.js";

/** 区分重复标识的候选索引 */
type TCandidates = Map<string, IEntity[]>;

/**
 * 保留同名对象，禁止后写入者悄悄覆盖已有候选
 * @param map 请求内或会话内的索引
 * @param value 工作台标识
 * @param entity 对应活动
 */
function index(map: TCandidates, value: unknown, entity: IEntity): void {
	if (typeof value !== "string" || !value) return;
	const candidates = map.get(value) ?? [];
	candidates.push(entity);
	map.set(value, candidates);
}

const privateParts = new Set(["thinking", "redacted_thinking", "reasoning", "image", "input_image", "document", "attachment", "base64", "draft"]);

/**
 * 区分主线发言和附属内容，不能把系统提示、草稿或思考片段拼入助手回答
 * @param value 待提取正文的工作台容器
 */
function protectedPart(value: any): boolean {
	return value?.role === "system" || value?.role === "developer" || privateParts.has(value?.kind)
		|| privateParts.has(value?.type) || !!(value?.hidden || value?.isHidden || value?.isPrivate || value?.isThinking);
}

/**
 * 读取主线消息中的 Markdown 正文，附属片段在独立活动中保留
 * @param value Markdown 对象或普通字符串
 * @returns 文字内容，无法识别时返回 undefined
 */
function markdown(value: any): string | undefined {
	if (typeof value === "string") return visible(value) ?? value;
	if (protectedPart(value)) return;
	const text = typeof value?.value === "string" ? value.value : value?.text;
	return typeof text === "string" ? visible(text) ?? text : undefined;
}

/**
 * 为缺少唯一标识的元素增加内容指纹，避免槽位被替换后指向其他活动
 * @param value 区分当前元素的字段
 * @returns SHA-256 摘要的前 20 个十六进制字符
 */
function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}

/**
 * 读取模型工具参数，保留无法解析的文本
 * @param value 模型传入的 JSON 参数串
 */
function argumentsOf(value: unknown): any {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/**
 * 解释工作台保存的响应枚举，未知编号仍由原字段展示
 * @param value 请求的 modelState.value 或索引的 lastResponseState
 */
export function responseStatus(value: unknown) {
	if (typeof value === "number" && Number.isInteger(value)) return (["inProgress", "complete", "canceled", "failed", "waitingForInput"] as const)[value];
}

/**
 * 读取工作台记录的 Unix 毫秒时间戳，忽略负数、非数字和超出日期范围的值
 * @param value 卡片或模型轮次中的时间字段
 */
function timestamp(value: unknown): number | undefined {
	const ms = count(value);
	return ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

/**
 * 提取工具卡片、终端和子代理结果，不将 isComplete 误作调用成功
 * @param entity 卡片对应的展示观察
 * @param part 最终响应片段
 */
function card(entity: IEntity, part: TRecordData): void {
	const data = record(part.toolSpecificData);
	const details = record(part.resultDetails);
	const confirmed = part.isConfirmed?.type;
	const terminalState = record(data.terminalCommandState);
	const exitCode = Number.isSafeInteger(terminalState.exitCode) ? terminalState.exitCode : undefined;
	const command = markdown(data.commandLine?.original ?? data.commandLine);
	const terminal = data.kind === "terminal" || part.toolId === "run_in_terminal";
	const delegate = data.kind === "subagent" || part.toolId === "runSubagent";

	// 原始命令用于核对模型提议，展示文案和编辑版本不能单独证明实际执行的命令
	entity.kind = terminal ? "command" : delegate ? "agent" : "tool";
	const invocation = markdown(part.invocationMessage);
	const title = command || markdown(data.description) || invocation || markdown(part.toolId);
	if (title) entity.label = { raw: title };
	else Object.assign(entity, localized("label", "toolCard"));

	// 只保留卡片明确报告的时点，结束时间倒退时仍可定位开始时间
	const start = timestamp(part.startedAt);
	if (start !== undefined) entity.start = start;
	const end = timestamp(part.completedAt);
	if (end !== undefined && (entity.start === undefined || end >= entity.start)) entity.end = end;

	// 拒绝和取消优先于工具结果，缺少结果时只区分执行中与未知
	entity.status = confirmed === 0 || part.isConfirmed === false ? "denied" : confirmed === 5 ? "cancelled"
		: part.resultError || details.isError === true || exitCode !== undefined && exitCode !== 0 ? "failed"
		: exitCode === 0 || details.isError === false ? "success" : part.isComplete === false ? "pending" : "unknown";

	// 布尔错误标记只记录错误状态，不能当作输出或阻止后续补齐模型工具结果
	const input = protectToolData(data.prompt ?? argumentsOf(details.input) ?? command);
	const error = typeof part.resultError === "boolean" ? undefined : protectToolData(part.resultError);
	const output = protectToolData(data.terminalCommandOutput?.text ?? data.result ?? details.output ?? error);
	const fields = parameters(input, data);
	// 链接只说明卡片提及了资源，与结构化路径和文件返回证据分别保留
	const hints = Array.from(invocation?.matchAll(/\]\((file:\/\/[^)]+)\)/gi) ?? [], match => resource(match[1])).filter(Boolean);
	const attrs = entity.attributes!;
	Object.assign(attrs, {
		track: entity.kind, ...confirmationLabel(part.isConfirmed),
		...localized("explanation", terminal ? "theTerminalCardRecordsTheOriginal"
			: delegate ? "theWorkbenchLinksSubagentTasksTo"
			: "theSavedToolCardSConfirmation"),
		toolId: part.toolId, toolName: part.toolId, toolCallId: part.toolCallId, subAgentInvocationId: part.subAgentInvocationId,
		confirmation: protectToolData(part.isConfirmed), complete: part.isComplete, error, command, exitCode,
		terminalTimestamp: timestamp(terminalState.timestamp), terminalDuration: count(terminalState.duration),
		uriHints: hints.length ? hints : undefined,
		resultError: typeof part.resultError === "boolean" ? part.resultError : undefined,
		userEdited: markdown(data.commandLine?.userEdited), toolEdited: markdown(data.commandLine?.toolEdited),
		forDisplay: markdown(data.commandLine?.forDisplay), cwd: resource(data.cwd), terminalCommandId: visible(data.terminalCommandId),
		isBackground: data.isBackground, description: markdown(data.description), pastTenseMessage: markdown(part.pastTenseMessage),
		input, output, ...fields, ...(input != null ? { inputFromHost: true, ...localized("inputSource", "workbenchCard") } : {}),
		...(parameterFields.some(key => fields[key] != null) ? localized("parameterSource", "workbenchCard") : {}),
		...(output != null ? localized("outputSource", "workbenchCard") : {}),
		truncated: data.terminalCommandOutput?.truncated, agentName: visible(data.agentName), model: visible(data.modelId ?? data.modelName),
	});
}

/**
 * 投影文档位置，只读取资源地址和文档选区，输入框的范围与附件正文不参与展示
 * @param value 直接 URI、带 uri 和 range 的位置对象或文件路径
 */
function location(value: any) {
	const uri = value?.uri ?? value;
	const path = resource(uri);
	const range = record(value?.range);
	const { startLineNumber, startColumn, endLineNumber, endColumn } = range;
	const valid = [startLineNumber, startColumn, endLineNumber, endColumn].every(n => Number.isSafeInteger(n) && n > 0)
		&& (startLineNumber < endLineNumber || startLineNumber === endLineNumber && startColumn <= endColumn);
	return {
		resource: path, range: valid ? { startLineNumber, startColumn, endLineNumber, endColumn } : undefined,
		preview: valid && path ? path + " " + startLineNumber + ":" + startColumn + "–" + endLineNumber + ":" + endColumn : path,
	};
}

/**
 * 区分请求附件和响应引用，兼容直接地址、文档选区以及引用变量包装的地址
 * @param item 附件或引用条目
 * @param attachment 是否为输入附件
 */
function contextFields(item: TRecordData, attachment: boolean) {
	// 图片只发布附件类别和粘贴标记，不传入原图、文件地址或剪贴板内容
	if (attachment && imageAttachment(item)) {
		return { materialKind: "image", sourceType: "variableData.variables", ...localized("displayName", "imageAttachment"),
			name: undefined, isPasted: typeof item.isPasted === "boolean" ? item.isPasted : undefined,
			...localized("explanation", "theRequestIncludesAnImageOnly"), masked: true };
	}
	const reference = item.reference;
	const file = ["file", "folder", "directory", "workspace", "promptFile"].includes(item.kind);
	const value = attachment ? file ? item.value : undefined : reference?.value ?? reference;
	const name = resource(markdown(item.name) ?? markdown(reference?.variableName));
	const status = item.options?.status?.kind;
	const availability = Number.isInteger(status) ? ([undefined, "complete2", "partial", "omitted"] as const)[status] : undefined;

	// 粘贴文本即使以文件协议开头也保留为文本，不将其当作文件目标
	const address = typeof value === "string" ? /^(?:file|vscode-remote):\/\//i.test(value) ? value : undefined :
		value?.uri || typeof value?.path === "string" ? value : undefined;
	const fields = location(address);
	return {
		materialKind: visible(item.kind), name, ...fields, automaticallyAdded: item.automaticallyAdded,
		value: attachment && !file ? protectToolData(item.value) : undefined,
		sourceType: attachment ? "variableData.variables" : "contentReferences",
		...localized("displayName", attachment ? fields.range ? "attachmentSelection" : "inputAttachment" : "responseReference"),
		...localized("explanation", attachment ? "onlyVerifiableNamesResourceAddressesAnd"
			: "aResponseReferencedThisResourceA"),
		referenceStatus: status, availabilityKey: availability, availability: availability && translations[availability].zh,
		previewOriginal: availability ? fields.preview || name || visible(item.kind) : undefined,
		preview: [fields.preview || name || item.kind, availability && translations[availability].zh].filter(Boolean).join(" · "),
	};
}

/**
 * 由最终响应生成一次展示，先登记全部卡片再关联交错的子代理工具
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param request 请求字段
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 * @param images 可见的响应图片，保留到卡片与模型回执配对结束
 * @returns 按工具调用标识归组的卡片，重复标识保留所有候选
 */
function response(trace: TTrace, log: Replay, request: TRecordData, row: number, turn: IEntity, images?: TLocalImages): TCandidates {
	const calls: TCandidates = new Map();
	const parts: IEntity[] = [];
	for (const [position, raw] of list(request.response).entries()) {
		// 工作台可将 Markdown 直接保存为带 value 的对象，省略外层 kind
		const part = record(raw);
		const category = typeof part.kind === "string" ? part.kind : markdown(raw) !== undefined ? "markdown" : "unknown";
		const id = turn.id + "/response/" + position + "/" + fingerprint([category, part.toolCallId ?? part.id ?? markdown(raw)]);
		const attrs: TRecordData = { requestId: request.requestId, responseIndex: position, responseKind: category,
			sourceType: category, subAgentInvocationId: part.subAgentInvocationId };
		const entity: IEntity = { scope: turn.scope,
			id, type: "observation", kind: "copilot." + category, label: { raw: String(category) }, ...(turn.actor && { actor: turn.actor }),
			sequence: trace.entities.length, evidence: [],
			attributes: attrs,
		};
		switch (category) {
			case "image":
				// 独立图片片段没有正文，保留助手消息入口，隐藏的片段仍只占用原始位置
				attrs.masked = true;
				if (images && !privateImage(part)) {
					entity.type = "event";
					entity.kind = "message.assistant";
					entity.label = { raw: "Copilot" };
				}
				break;
			case "toolInvocationSerialized":
				card(entity, part);
				index(calls, part.toolCallId, entity);
				if (entity.kind === "agent") {
					trace.actors.push({ id, name: markdown(entity.attributes?.agentName) ?? (entity.label && "raw" in entity.label ? entity.label.raw : ""), role: "subagent" });
				}
				break;
			case "markdown":
			case "markdownContent": {
				// 角色不同的附属记录仍可核对原始内容，但不归入助手发言
				const auxiliary = protectedPart(part) || protectedPart(part.content);
				const text = auxiliary ? undefined : markdown(raw) ?? markdown(part.content);
				if (!text?.trim()) {
					if (auxiliary) attrs.fragment = protectToolData(raw);
					Object.assign(attrs, localized("displayName", auxiliary ? "protectedResponseFragment" : "emptyResponseFragment"));
					Object.assign(attrs, localized("explanation", "noVisibleTextOnlyTheResponse"));
					break;
				}
				entity.type = "event";
				entity.kind = "message.assistant";
				entity.label = { raw: "Copilot" };
				entity.text = text;
				Object.assign(attrs, localized("explanation", "assistantTextSavedInFragmentOrder"));
				break;
			}
			case "mcpServersStarting":
				Object.assign(attrs, localized("displayName", "startingMcpServer"));
				Object.assign(attrs, localized("explanation", "serverStartupRecordedCompletionIsUnconfirmed"));
				attrs.track = "event";
				break;
			case "thinking":
			case "reasoning":
			case "redacted_thinking":
				Object.assign(attrs, localized("displayName", "thinkingFragment"));
				Object.assign(attrs, localized("explanation", "onlyTheFragmentPositionIsRetained"));
				if (category !== "redacted_thinking") {
					const thought = visible(part.value) ?? visible(part.thinking) ?? visible(part.text) ?? visible(part.content);
				if (thought !== undefined) entity.text = thought;
				}
				break;
			case "undoStop":
				Object.assign(entity, localized("label", "undoBoundary"));
				attrs.undoStopId = part.id;
				attrs.track = "file";
				Object.assign(attrs, localized("explanation", "linksEditCheckpointsInTheSame"));
				break;
			case "inlineReference": {
				// 符号引用把文档范围放在 location 中，普通引用可直接指向 URI
				const ref = part.inlineReference;
				// 引用名有时直接使用 URI，加入正文之前同时检查原文和解码后的查询字段
				const referenceName = resource(visible(part.name) ?? visible(ref?.name));
				const target = location(ref?.location ?? ref ?? part.uri);
				Object.assign(attrs, target, {
					...localized("displayName", "inlineReference"), referenceName, preview: [referenceName, target.preview].filter(Boolean).join(" · "),
					...localized("explanation", "aResourceLocationInTheAssistant"),
				});
				break;
			}
			case "codeblockUri":
				Object.assign(attrs, location(part.uri), {
					...localized("displayName", part.isEdit === true ? "editTarget" : "codeBlockLocation"), track: "file",
					isEdit: typeof part.isEdit === "boolean" ? part.isEdit : undefined,
					...localized("explanation", "resourceReferencedByACodeBlock"),
				});
				break;
			case "textEditGroup":
			case "notebookEditGroup": {
				// 完成标记有时附带一个空批次，分别列出原始批次和实际修改条数
				const batches = Array.isArray(part.edits) && part.edits.every(Array.isArray) ? part.edits : undefined;
				const editCount = batches?.reduce((sum: number, batch: unknown[]) => sum + batch.length, 0);
				const target = location(part.uri);
				Object.assign(attrs, target, {
					...localized("displayName", category === "textEditGroup" ? "textEditGroup" : "notebookEditGroup"),
					track: "file", ...localized("explanation", "responseEditGroupCheckTheEdit"),
					editGroups: batches?.length, editCount, done: typeof part.done === "boolean" ? part.done : undefined,
					preview: [editCount === undefined ? undefined : indexed("modificationCount", { count: editCount }), target.preview].filter(Boolean).join(" · "),
				});
				if (editCount !== undefined) localizePreview(entity, target.preview, phrase("modificationCount", { count: editCount }));
				break;
			}
			case "questionCarousel": {
				Object.assign(entity, localized("label", "question"));
				attrs.track = "event";
				Object.assign(attrs, localized("explanation", "questionIdsAndAnswerCountsAre"));
				// 分别展示原问题、候选项和实际答复，不把默认值当作已选值
				const questions = list(part.questions);
				const ids = new Set(questions.map(item => item?.id).filter(id => typeof id === "string" && id));
				attrs.questions = questions.map(item => markdown(item?.title) ?? markdown(item?.message)).filter(Boolean);
				attrs.questionDetails = protectToolData(part.questions);
				attrs.answers = protectToolData(part.data);
				if (Array.isArray(part.questions)) attrs.questionCount = questions.length;
				if (typeof part.allowSkip === "boolean") attrs.allowSkip = part.allowSkip;
				if (typeof part.isUsed === "boolean") attrs.isUsed = part.isUsed;
				if (part.data === record(part.data) && ids.size && ids.size === questions.length) {
					attrs.responseCount = [...ids].filter(id => Object.hasOwn(part.data, id)).length;
				}
				attrs.preview = [attrs.questionCount !== undefined ? attrs.questionCount + " 个问题" : undefined,
					attrs.responseCount !== undefined ? attrs.responseCount + " 条答复记录" : undefined, attrs.questions[0]].filter(Boolean).join(" · ");
				localizePreview(entity, attrs.questions[0], attrs.questionCount !== undefined ? phrase("questionCount", { count: attrs.questionCount }) : undefined,
					attrs.responseCount !== undefined ? phrase("replyCount", { count: attrs.responseCount }) : undefined);
				break;
			}
			case "confirmation": {
				// 继续执行的确认卡只报告请求的轮次上限，不能由按钮或使用标记推断实际选择
				const limit = part.data?.copilotRequestedRoundLimit;
				const roundLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
				Object.assign(entity, localized("label", roundLimit !== undefined ? "requestContinuation" : "confirmAction"));
				attrs.track = "event";
				Object.assign(attrs, localized("explanation", "savedConfirmationPromptTheUsedFlag"));
				attrs.buttons = protectToolData(part.buttons);
				attrs.data = protectToolData(part.data);
				attrs.message = protectToolData(part.message);
				attrs.requestedRoundLimit = roundLimit;
				if (Array.isArray(part.buttons)) attrs.buttonCount = part.buttons.length;
				if (typeof part.isUsed === "boolean") attrs.isUsed = part.isUsed;
				attrs.preview = [roundLimit !== undefined ? "请求上限 " + roundLimit + " 轮" : markdown(part.title),
					attrs.isUsed === true ? "已使用" : attrs.isUsed === false ? "未使用" : undefined].filter(Boolean).join(" · ");
				localizePreview(entity, roundLimit === undefined ? markdown(part.title) : undefined,
					roundLimit !== undefined ? phrase("requestedLimit", { count: roundLimit }) : undefined,
					typeof attrs.isUsed === "boolean" ? phrase(attrs.isUsed ? "used" : "unused") : undefined);
				break;
			}
			default:
				if (!describePart(part, attrs, entity)) Object.assign(attrs, localized("explanation", "unknownWorkbenchResponseFragmentOriginalType"));
				break;
		}

		// 资源引用沿用已解码核对的地址，其余片段保留源字段，便于检查未知响应和完整卡片
		const keys = ["requests", row, "response", position];
		localImages(images, log, id, keys, part, "response");
		const reference = category === "inlineReference" || category === "codeblockUri";
		entity.evidence = log.evidence(keys, reference ? projected(attrs) : raw);
		if (attrs.masked) entity.evidence[0]!.masked = true;
		displayFields(attrs);
		trace.entities.push(entity);
		parts.push(entity);
	}

	// 各段的原始证据先独立固定，再恢复跨行内引用的阅读顺序
	connectFragments(trace, parts);

	// 子工具可能与主代理的工具交错，仅凭最近出现的代理不能确定归属
	const parents = new Map<string, string>();
	for (const entity of parts) {
		const attrs = entity.attributes!;
		let parent = attrs.subAgentInvocationId;

		// 提问片段可能没有子代理标记，仅在同一请求中唯一对应提问工具时沿用其归属
		if (entity.kind === "copilot.questionCarousel" && !attrs.masked) {
			const resolveId = request.response[attrs.responseIndex as number]?.resolveId;
			const candidates = typeof resolveId === "string" ? calls.get(resolveId) : undefined;
			const tool = candidates?.length === 1 ? candidates[0] : undefined;
			const agent = tool?.attributes?.subAgentInvocationId;
			if (tool && toolName(tool.attributes?.toolId) === "vscodeaskquestions" && (!parent || parent === agent)) {
				trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: tool.id },
					kind: "plugin.copilot.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
				if (!parent && typeof agent === "string" && agent) {
					parent = agent;
					extendExplanation(attrs, "relatedQuestion");
					entity.evidence.push({ ...tool.evidence[0]!, ...localized("label", "subagentAttributionQuestionTool") });
				}
			}
		}
		const agents = typeof parent === "string" ? calls.get(parent)?.filter(item => item.kind === "agent" && item !== entity) ?? [] : [];
		let owner = turn;

		// 仅接受唯一且不会成环的上级，无法确认时仍由原请求收纳
		let ancestor = agents.length === 1 ? agents[0]!.id : undefined;
		while (ancestor && ancestor !== entity.id) ancestor = parents.get(ancestor);
		if (ancestor === entity.id) {
			trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", "cycleInSubagentAttributionFurtherExpansion"), candidates: agents.map(item => item.id) });
		} else if (parent && agents.length === 1) {
			owner = agents[0]!;
			parents.set(entity.id, owner.id);
			entity.actor = owner.id;
			const indirect = entity.evidence.some(({ label }) => label && "message" in label
				&& ["subagentAttributionQuestionTool", "subagentAttributionEditTarget"].includes(label.message.key));
			trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id: entity.id },
				kind: "delegates", confidence: indirect ? "inferred" : "confirmed", basis: "source.record", evidence: [] });
		} else if (parent) {
			trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", "subagentCallMissingOrAmbiguous"), candidates: agents.map(item => item.id) });
		}
		trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id: entity.id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
	return calls;
}

/**
 * 核对单数摘要是否为数组中已有记录的副本，不能仅以摘要边界相同为依据
 * @param legacy 旧式 metadata.summary，可能只保留文字
 * @param current 同一请求中 summaries 数组的一项
 */
function duplicateSummary(legacy: unknown, current: unknown): boolean {
	if (isDeepStrictEqual(legacy, current)) return true;
	const fields = record(legacy);
	const entry = record(current);
	if (typeof legacy === "string") return entry.text === legacy;
	if (typeof fields.text !== "string" || !fields.text || fields.text !== entry.text) return false;

	// 新格式可能补充用量或耗时，双方共有的数据若存在冲突则仍分别展示
	return Object.entries(fields).every(([key, value]) => !Object.hasOwn(entry, key) || isDeepStrictEqual(value, entry[key]));
}

/**
 * 保留每一项模型提议及其完整标识对应的返回值，登记可关联的轮次
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param metadata 当前请求的模型元数据
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 * @param rounds 会话内轮次候选，用于跨请求摘要
 * @param hidden 是否由请求或响应容器明确标记为私有
 * @param images 可见的模型回执图片，按完整调用标识登记
 * @returns 当前请求的模型提议，按工作台调用标识分组
 */
function models(trace: TTrace, log: Replay, metadata: TRecordData, row: number, turn: IEntity, rounds: TCandidates, hidden: boolean, images?: TLocalImages): TCandidates {
	const root = ["requests", row, "result", "metadata"];
	const results = record(metadata.toolCallResults);
	const issued: TCandidates = new Map();

	/**
	 * 将模型回执追加到提议或孤立结果，证据下标以本次追加前的长度为起点
	 * @param entity 本次交付所在的活动
	 * @param full 模型调用的完整标识，如 `read-0__vscode-0`
	 * @param output 已提取的可见文本，缺少正文仍保留回执
	 */
	function appendReceipt(entity: IEntity, full: string, output: string | undefined) {
		const result = record(results[full]);
		const key = [...root, "toolCallResults", full];
		localImages(images, log, entity.id, key, result, "result");
		const refs = log.evidence(key, { output });
		const offset = entity.evidence.length;
		entity.evidence.push(...refs);
		attach(entity, { role: "receipt", channel: "model", stage: "completed", finalForRequest: true,
			evidence: refs.map((_, i) => offset + i), result: { ...(output !== undefined && { output }),
				outcome: result.isError === true ? "failed" : result.isError === false ? "success" : "unknown" } });
	}

	// 结果字典的键没有轮次信息，同请求复用完整标识时不能把一份结果发给多个提议
	const occurrences = new Map<string, number>();
	for (const round of list(metadata.toolCallRounds)) {
		for (const call of list(round?.toolCalls)) {
			const id = call?.id;
			if (typeof id === "string" && id && !id.includes("〔内容已遮盖〕")) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
		}
	}
	for (const [position, round] of list(metadata.toolCallRounds).entries()) {
		if (round !== record(round)) continue;
		const ref = [...root, "toolCallRounds", position];
		const id = turn.id + "/model/" + position + "/" + fingerprint([round.id, round.modelId]);

		// 轮次只记录一个时点，后续工具调用或下一轮的时间无法证明本轮耗时
		const roundTimestamp = timestamp(round.timestamp);
		const model = round.modelId ?? turn.attributes?.model;
		const toolCount = Array.isArray(round.toolCalls) ? round.toolCalls.length : undefined;
		const attrs = { roundId: round.id, model, output: markdown(round.response), roundTimestamp,
			sourceType: "toolCallRounds", ...localized("explanation", "modelResponsesAndToolProposalsIn"),
			preview: [model, toolCount === undefined ? undefined : toolCount + " 项工具提议"].filter(Boolean).join(" · ") };
		const entity: IEntity = { scope: turn.scope, id, type: "span", kind: "model", ...(turn.actor && { actor: turn.actor }),
			label: { message: { key: "numberedModelTurn", args: { index: position + 1 } } },
			...(roundTimestamp !== undefined && { start: roundTimestamp }), sequence: trace.entities.length, attributes: displayFields(attrs), evidence: log.evidence(ref, projected(attrs)) };
		if (toolCount !== undefined) localizePreview(entity, model, phrase("toolProposalCount", { count: toolCount }));
		trace.entities.push(entity);
		index(rounds, round.id, entity);
		trace.relations.push({ from: { type: "entity", id: turn.id }, to: { type: "entity", id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		retryEvent(trace, log, row, position, entity);

		// 先使用完整标识提取模型返回值，关联工作台卡片时才去掉形如 `__vscode-0` 的后缀
		for (const [i, call] of list(round.toolCalls).entries()) {
			if (call !== record(call)) continue;
			const full = typeof call.id === "string" ? call.id : "";
			const paired = occurrences.get(full) === 1 && Object.hasOwn(results, full);
			const input = protectToolData(argumentsOf(call.arguments));
			const output = paired ? toolOutput(results[full]) : undefined;

			// 重用完整标识时按模型轮次和调用槽位区分提议，两级下标均从 0 开始
			const info = { toolCallId: full, toolId: call.name, input, output, ...parameters(input),
				modelCallSlot: (occurrences.get(full) ?? 0) > 1 ? [position, i] : undefined,
				...(input != null ? localized("inputSource", "modelToolProposal") : {}), ...(output != null ? localized("outputSource", "modelToolResult") : {}),
				subAgentInvocationId: call.subAgentInvocationId, track: "model",
				...localized("explanation", "toolProposedByTheModelResults") };
			const previewMessages = describeTool(info, true);
			const name = markdown(call.name);
			const proposal: IEntity = { scope: turn.scope, id: id + "/call/" + i + "/" + fingerprint([full, call.name]), type: "event",
				kind: "copilot.toolCall", ...(name === undefined ? localized("label", "modelToolCall") : { label: { raw: name } }),
				attributes: displayFields(info), ...(turn.actor && { actor: turn.actor }), ...(previewMessages && { annotations: previewMessages.map(message => ({ message })) }),
				sequence: trace.entities.length, evidence: log.evidence([...ref, "toolCalls", i], { toolCallId: full, toolId: call.name, input }) };
			attach(proposal, { role: "proposal", action: action(info), evidence: proposal.evidence.map((_, n) => n),
				modelResponse: metadata.toolCallResults === results ? "observable" : "unknown" });
			if (paired) appendReceipt(proposal, full, output);
			trace.entities.push(proposal);
			trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: proposal.id },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
			index(issued, full.replace(/__vscode-\d+$/, ""), proposal);
		}
	}

	// 孤立或有多个候选的模型回执独立展示，既不忽略空内容，也不从短标识猜测提议
	for (const [full, result] of Object.entries(results)) {
		if (occurrences.get(full) === 1) continue;
		const id = turn.id + "/result/" + fingerprint(full);
		const output = toolOutput(result);
		const orphan: IEntity = { scope: turn.scope, id, kind: "copilot.modelResult", type: "event", ...localized("label", "toolResult"),
			...(turn.actor && { actor: turn.actor }), attributes: displayFields({ toolCallId: full, output, sourceType: "toolCallResults" }),
			sequence: trace.entities.length, evidence: [] };
		appendReceipt(orphan, full, output);
		trace.entities.push(orphan);
		trace.relations.push({ from: { type: "entity", id: turn.id }, to: { type: "entity", id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		const candidates = issued.get(full.replace(/__vscode-\d+$/, ""))?.filter(item => item.attributes?.toolCallId === full);
		trace.diagnostics.push({ evidence: [], entity: id, ...(candidates && { candidates: candidates.map(item => item.id) }), ...localized("message", "noUniqueMatchingStartEvent") });
	}

	// 旧版单数记录可能与数组中的同一份摘要并存，数组内同轮多次摘要仍需分别保留
	const summaries = list(metadata.summaries);
	const legacy = metadata.summary;
	const entries = [...summaries.entries()];
	if (legacy && !summaries.some(item => duplicateSummary(legacy, item))) {
		entries.push([-1, legacy]);
	}
	const previous = new Map<string, IEntity[]>();
	for (const [i, summary] of entries) {
		if (!summary || typeof summary !== "string" && summary !== record(summary)) continue;
		const { toolCallRoundId, source, outcome, summarizationMode, numRounds, numRoundsSinceLastSummarization, usage } = summary;
		const duration = count(summary.durationMs);

		// 同一请求可能再次写入精简副本，只有正文、轮次、耗时和用量都能核对时才标记，保留独立证据
		const signature = i >= 0 && typeof toolCallRoundId === "string" && toolCallRoundId &&
			typeof summary.text === "string" && summary.text && duration !== undefined && usage === record(usage)
			? fingerprint([toolCallRoundId, summary.text, duration]) : undefined;
		const matches = signature ? previous.get(signature) : undefined;
		const duplicate = matches?.length === 1 && isDeepStrictEqual(matches[0]!.attributes?.usage, usage) ? matches[0] : undefined;
		const status = outcome === "success" ? "success" : outcome === "failed" ? "failed" : undefined;
		const origin = source === "foreground" ? "foreground" : source === "background" ? "background" : undefined;
		const summaryCount = count(numRounds);
		const fields = { toolCallRoundId, source, outcome, summarizationMode, numRounds, numRoundsSinceLastSummarization, usage,
			model: visible(summary.model), contextLengthBefore: count(summary.contextLengthBefore) };

		// 摘要自身可能只有耗时，所概括轮次和请求的起止时间都不能代替它的时刻
		const masked = hidden || privateImage(record(summary));
		const text = masked ? undefined : visible(typeof summary === "string" ? summary : summary.text);
		const attrs = { ...fields, sourceType: i < 0 ? "metadata.summary" : "metadata.summaries",
			compactionStage: duration === undefined ? "checkpoint" : "duration",
			summaryState: masked || text?.includes("〔内容已遮盖〕") ? "masked" : !text ? "missing" : summary.truncated ? "partial" : "available",
			contextBefore: fields.contextLengthBefore, contextBeforeQuality: fields.contextLengthBefore === undefined ? undefined : "measured",
			...localized("explanation", "theModelSummarizedPreviousContextUsage"),
			preview: [duplicate && translations.possibleDuplicate.zh, origin && translations[origin].zh,
				summaryCount !== undefined ? indexed("summaryRounds", { count: summaryCount }) : undefined, status && translations[status].zh]
				.filter(Boolean).join(" · ") || translations.summaryLocationOnly.zh };
		const id = turn.id + "/summary/" + (i < 0 ? "legacy" : i);
		const ref = i < 0 ? [...root, "summary"] : [...root, "summaries", i];
		const brief = !duplicate && !origin && summaryCount === undefined && !status ? text : undefined;
		if (brief) attrs.preview = brief;
		const result = status ?? (outcome === "cancelled" || outcome === "canceled" ? "cancelled" : undefined);
		const entity: IEntity = { scope: turn.scope, id, ...localized("label", "contextSummary"), type: "event", kind: "compaction", ...(turn.actor && { actor: turn.actor }), attributes: displayFields(attrs),
			sequence: trace.entities.length, ...(duration !== undefined && { duration }), ...(result && { status: result }),
			...(text !== undefined && { text }), evidence: log.evidence(ref, { ...fields, durationMs: duration, text }) };
		localizePreview(entity, brief, duplicate && phrase("possibleDuplicate"), origin && phrase(origin),
			summaryCount !== undefined ? phrase("summaryRounds", { count: summaryCount }) : undefined, status && phrase(status),
			!text && !duplicate && !origin && summaryCount === undefined && !status ? phrase("summaryLocationOnly") : undefined);
		trace.entities.push(entity);
		if (signature) index(previous, signature, entity);
		if (duplicate) trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: duplicate.id },
			kind: "plugin.copilot.record.references", confidence: "inferred", basis: "source.record", evidence: [] });
		trace.relations.push({ from: { type: "entity", id: turn.id }, to: { type: "entity", id },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		if (!toolCallRoundId) continue;
		const targets = rounds.get(toolCallRoundId) ?? [];
		if (targets.length === 1) trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: targets[0]!.id },
			kind: "plugin.copilot.record.summarizes", confidence: "confirmed", basis: "source.record", evidence: [] });
		else trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "summaryTurnMissingOrAmbiguous"), candidates: targets.map(item => item.id) });
	}
	return issued;
}

/**
 * 根据最终请求状态区分最近一次输入、累计输出和最近一次输出
 * @param trace 追踪数据
 * @param log 快照及操作证据
 * @param request 已提交请求
 * @param row 从 0 开始的请求下标
 * @param turn 所属交互
 */
function usage(trace: TTrace, log: Replay, request: TRecordData, row: number, turn: IEntity): void {
	const totals = list(request.modelTotals);

	// 最终请求汇总已包括子代理，只有在两项分量覆盖全部模型时才能给出请求总量
	const completeRequest = totals.length > 0 && totals.every(item => count(item?.inputTokens) !== undefined && count(item?.outputTokens) !== undefined);
	if (completeRequest) turn.attributes!.includesSubagents = true;
	else if (totals.length || request.promptTokens != null || request.completionTokens != null) turn.attributes!.tokenIncomplete = true;
	const at = turn.end !== undefined && (turn.start === undefined || turn.end >= turn.start) ? { clock: "unix", ms: turn.end } : undefined;

	// 明确记录的当前窗口与请求累计分别保存，末次输入和摘要调用量不补作窗口读数
	const context = record(request.contextUsage);
	const current = count(context.currentTokens);
	if (current !== undefined) {
		Object.assign(turn.attributes!, displayFields({ contextQuality: "measured", contextLimit: count(context.tokenLimit) || undefined }));
		trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric: "context.tokens", mode: "gauge", scope: turn.actor!, subject: turn.id, unit: "token",
			value: current, ...(at && { at }), evidence: log.evidence(["requests", row, "contextUsage"], { currentTokens: current, tokenLimit: count(context.tokenLimit) }) });
	}
	const metrics = [
		["promptTokens", "tokens.input", "inputTokens"],
		["completionTokens", "tokens.output", "outputTokens"],
		["lastCallCompletionTokens", "copilot.lastOutput", ""],
		["cachedTokens", "tokens.cached", "cachedTokens"],
	] as const;
	for (const [field, metric, aggregate] of metrics) {
		// 各模型均有读数时使用汇总值，否则保留请求自己的读数，避免重复计数
		const complete = aggregate && totals.length > 0 && totals.every(item => count(item?.[aggregate]) !== undefined);
		const value = complete ? totals.reduce((sum, item) => sum + item[aggregate], 0) : count(request[field]);
		if (value === undefined) continue;
		const source = complete ? "modelTotals" : field;
		trace.measurements.push({ id: "reading:" + (trace.measurements.length + 1), sourceOrder: trace.measurements.length + 1, metric, subject: turn.id, value, unit: "token", ...(completeRequest && complete && at && { at }),
			mode: complete || field === "completionTokens" ? "cumulative" : "gauge", scope: turn.id,
			evidence: log.evidence(["requests", row, source], request[source]) });
	}
}

/**
 * 将一次中间状态变化转换为独立观察，队列变化只属于会话
 * @param change 经过回放验证的变化
 * @param turn 发生响应状态变化的原请求，队列变化省略
 */
function observation(change: IQueueChange, turn?: IEntity): IEntity {
	const { previousValue, currentValue, ref } = change;
	const sourceType = turn ? "modelState" : "pendingRequests";
	const title = turn ? currentValue === 4 ? "waitingForInput" : currentValue === 0 ? "resumeExecution" : "waitEnded" : "pendingRequests";
	const explanation = turn ? "updatedResponseStatusThisRecordCan"
		: "thePendingRequestCountChangedA";
	const previous = responseStatus(previousValue), current = responseStatus(currentValue);
	const preview = turn ? (previous ? translations[previous].zh : previousValue) + " → " + (current ? translations[current].zh : currentValue)
		: (change.delivery === "steering" ? "补充输入 · " : "") + previousValue + " → " + currentValue;
	const displayName = turn ? undefined : currentValue > previousValue ? "requestQueued" : "fewerPendingRequests";
	const data = { previousValue, currentValue, requestId: turn?.attributes?.requestId, delivery: change.delivery };
	const event: IEntity = { scope: turn?.scope ?? { stream: "copilot", segment: ref.path, history: "current" },
		id: (turn ? turn.id + "/" : "") + sourceType + "/" + ref.line,
		kind: "copilot." + sourceType, ...localized("label", title), type: "observation", ...(turn?.actor && { actor: turn.actor }),
		// 合并前暂存所属请求和输入消息之后的最早插入位置，避免请求被整体重写后状态先于请求
		sequence: turn ? turn.sequence + 2 : 0,
		attributes: displayFields({ ...data, ...(displayName ? localized("displayName", displayName) : {}), sourceType, track: "event", ...localized("explanation", explanation), preview }),
		evidence: [{ ...ref, projected: true, raw: JSON.stringify(data) }],
	};
	if (turn) localizePreview(event, undefined, phrase("statusChange", {
		before: previous ? { key: previous } : { key: "verbatim", args: { text: String(previousValue) } },
		after: current ? { key: current } : { key: "verbatim", args: { text: String(currentValue) } },
	}));
	else if (!turn && change.delivery === "steering") localizePreview(event, undefined, phrase("queueChange", { before: String(previousValue), after: String(currentValue) }));
	return event;
}

/**
 * 按原始行序插入中间状态，保持最终请求和响应片段的相对次序
 * @param trace 最终快照中的活动和关系
 * @param history 已核实归属的请求变化及独立的队列变化
 */
function mergeHistory(trace: TTrace, history: IEntity[]): void {
	if (!history.length) return;
	const items = trace.entities;
	const changes = new Map<number, IEntity[]>();
	history.sort((a, b) => a.evidence[0]!.line! - b.evidence[0]!.line!);

	// 会话事件按当时已出现的请求定位，旧请求迟来的重写不能把队列变化提前到其他轮次
	const turns = items.filter(item => item.kind === "turn");
	let cursor = 0;
	for (const event of history) {
		const line = event.evidence[0]!.line!;
		while (cursor < turns.length && turns[cursor]!.evidence[0]!.line! < line) cursor++;
		const start = event.sequence || (cursor ? turns[cursor - 1]!.sequence + 2 : 0);
		if (!changes.has(start)) changes.set(start, []);
		changes.get(start)!.push(event);
	}

	// 工作台会连同较早的正文整批重写响应，保留原始响应顺序，并以同组后续可核实的首次出现行为上界
	const lines = new Array<number>(items.length);
	let bound = Infinity;
	for (let i = items.length - 1; i >= 0; i--) {
		const entity = items[i]!;
		const line = entity.evidence[0]?.line ?? 0;
		if (entity.attributes?.responseIndex === undefined && entity.kind !== "context" && entity.kind !== "copilot.editedFileEvents") {
			bound = Infinity;
			lines[i] = line;
			continue;
		}
		bound = Math.min(bound, line);
		for (const ref of entity.evidence) {
			const label = ref.label && "message" in ref.label ? ref.label.message.key : undefined;
			if ((label === "supersededCard" || label === "previousQuestion") && ref.line !== undefined) bound = Math.min(bound, ref.line);
		}
		lines[i] = bound;
	}

	// 请求状态始终跟随原请求，晚写入的等待也必须留在该请求与下一次发言之间
	const ordered: IEntity[] = [];
	let pending: IEntity[] = [], next = 0;
	for (let i = 0; i <= items.length; i++) {
		if (changes.has(i)) {
			pending = changes.get(i)!;
			next = 0;
		}
		const end = i === items.length || items[i]!.kind === "turn";
		while (next < pending.length && (end || pending[next]!.evidence[0]!.line! < lines[i]!)) ordered.push(pending[next++]!);
		if (i < items.length) ordered.push(items[i]!);
	}
	for (const [i, entity] of ordered.entries()) entity.sequence = i;
	trace.entities = ordered;
}

/**
 * 从已还原状态生成交互、对话、上下文和模型活动
 * @param trace 待填充的追踪
 * @param log 唯一工作台快照
 * @param image 宿主提供的可选图片登记服务
 */
export function conversation(trace: TTrace, log: Replay, image?: IPluginContext["image"]): void {
	const pending: TLocalImages | undefined = image ? new Map() : undefined;
	const rounds: TCandidates = new Map();
	const requests = new Map<number, IRequestTools>();
	const actors = new Set<string>();
	const history = [...log.queue.map(change => observation(change)), ...historyEvents(log)];
	for (const [row, request] of list(log.state?.requests).entries()) {
		// 保持原请求下标，跳过已删除或损坏的槽位
		if (request !== record(request)) {
			trace.diagnostics.push({ ...localized("message", "invalidObjectInRequestSlot"), evidence: log.evidence(["requests", row]) });
			continue;
		}
		const actor = markdown(request.agent?.id) || "Copilot";
		if (!actors.has(actor)) {
			trace.actors.push({ id: actor, name: actor, role: "agent" });
			actors.add(actor);
		}

		// 同时保留工作台的响应状态、实际耗时和请求时间，避免用时间差覆盖独立读数
		const id = "request/" + row + "/" + fingerprint([request.requestId, request.timestamp, request.message?.text ?? request.message]);
		const { requestId, responseId, responseTimestamp, modelId, modeInfo, isSystemInitiated, modelState, timeSpentWaiting,
			promptTokens, completionTokens, lastCallCompletionTokens, cachedTokens, promptTokenDetails, outputBuffer, copilotCredits, modelTotals } = request;
		const metadata = record(request.result?.metadata);
		const images = !isSystemInitiated && !privateImage(request) ? pending : undefined;
		const status = responseStatus(modelState?.value);
		const attrs = { requestId, responseId, responseTimestamp, model: modelId, mode: modeInfo?.kind, isSystemInitiated,
			state: modelState?.value, ...(status && localized("responseStatus", status)), timeSpentWaiting, promptTokens, completionTokens, lastCallCompletionTokens,
			cachedTokens, promptTokenDetails, sourceType: "requests",
			...localized("explanation", "oneWorkbenchRequestCanIncludeMultiple"),
			preview: [isSystemInitiated ? "系统发起" : undefined, modelId, modeInfo?.kind, status && translations[status].zh].filter(Boolean).join(" · "),
			outputBuffer, copilotCredits, modelTotals, latestModelCall: request.latestModelCall, usage: metadata.usage,
			metadataPromptTokens: count(metadata.promptTokens), metadataCompletionTokens: count(metadata.completionTokens ?? metadata.outputTokens),
			timings: request.result?.timings, error: protectToolData(request.result?.errorDetails), confirmation: protectToolData(request.confirmation) };
		const statuses = ["pending", "success", "cancelled", "failed", "pending"] as const;
		const root = ["requests", row];
		const input = markdown(request.message) ?? visible(list(request.message?.parts).map(markdown).join("")) ?? "";

		// 超长输入只在消息中发布，避免在宿主遮盖前将凭据截成未受保护的标题片段
		const start = timestamp(request.timestamp), end = timestamp(modelState?.completedAt), duration = count(request.elapsedMs);
		const turn: IEntity = { scope: { stream: actor, segment: log.file.path, turn: id, history: "current" }, id, type: "span", kind: "turn", actor,
			label: input && input.length <= 100 ? { raw: input } : { message: { key: "numberedRequest", args: { index: row + 1 } } },
			...(start !== undefined && { start }), ...(end !== undefined && { end }), ...(duration !== undefined && { duration }),
			sequence: trace.entities.length, status: statuses[modelState?.value as number] ?? "unknown", attributes: displayFields(attrs),
			evidence: log.evidence(root, projected(attrs)) };
		localizePreview(turn, [modelId, modeInfo?.kind].filter(Boolean).join(" · "), isSystemInitiated ? phrase("systemInitiated") : undefined, status && phrase(status));
		trace.entities.push(turn);

		// 系统发起的请求独立标注，避免统计为用户提问
		const user = id + "/user";
		trace.entities.push({ scope: turn.scope, id: user, type: "event", kind: isSystemInitiated ? "message.system" : "message.user",
			...localized("label", isSystemInitiated ? "systemInitiated" : "user"), ...(input !== undefined && { text: input }), ...(start !== undefined && { start }), sequence: trace.entities.length,
			attributes: displayFields({ requestId, sourceType: "message", isSystemInitiated,
				...localized("explanation", isSystemInitiated ? "theWorkbenchInitiatedThisRequestIt" : "userMessageSubmittedWithThisRequest") }),
			evidence: log.evidence([...root, "message"], request.message) });
		trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: user },
			kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		requestEvents(trace, log, row, turn);

		// 只关联最终仍能确认身份的请求，历史不产生新的发言、计时或计量
		for (const change of log.transitions.get(request) ?? []) {
			const event = observation(change, turn);
			history.push(event);
			trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: event.id },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
		}

		// 区分输入附件和响应引用，图片通过独立通道定位
		for (const field of ["variables", "contentReferences"]) {
			const keys = field === "variables" ? ["variableData", field] : [field];
			const items = field === "variables" ? request.variableData?.variables : request.contentReferences;
			for (const [i, item] of list(items).entries()) {
				const child = id + "/" + field + "/" + i;

				// 用户图只归属发言，避免下方的附件上下文在执行段中重复计数
				if (field === "variables" && !privateImage(record(request.variableData))) {
					localImages(images, log, user, [...root, ...keys, i], record(item), "attachment");
				}
				const data = contextFields(record(item), field === "variables");
				const entity: IEntity = { scope: turn.scope, id: child, type: "event", kind: "context", label: { raw: data.name ?? data.displayName }, attributes: displayFields(data),
					sequence: trace.entities.length, evidence: log.evidence([...root, ...keys, i], projected(data)) };
				if ("availabilityKey" in data && data.availabilityKey) localizePreview(entity, data.previewOriginal, phrase(data.availabilityKey));
				trace.entities.push(entity);
				trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: child },
					kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
			}
		}

		// 先还原最终展示的响应，再核对模型提议与用量
		const cards = response(trace, log, request, row, turn, images);
		const last = trace.entities.at(-1);
		const prompt = last?.kind === "copilot.confirmation" && last.attributes?.requestedRoundLimit ? last : undefined;
		const hidden = privateImage(request) || privateImage(record(request.result)) || privateImage(metadata);
		const issued = models(trace, log, metadata, row, turn, rounds, hidden, hidden ? undefined : images);
		requests.set(row, { turn, cards, issued, ...(prompt && { prompt }) });
		usage(trace, log, request, row, turn);
	}

	// 先收齐相邻请求的工具和确认回复，再核对是否存在跨请求执行的末轮卡片
	for (const [row, request] of requests) pairTools(trace, log, row, request, requests.get(row + 1));
	if (pending && image) publishImages(pending, trace, image);
	mergeHistory(trace, history);
}
