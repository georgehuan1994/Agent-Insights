import type { IEntity, ILocalizedMessage } from "@agent-insights/sdk";
import { type translations, extendExplanation, localized, localizePreview, phrase } from "./translations.js";

const hidden = "〔内容已遮盖〕";
const protectedText = /<(?:system(?:-reminder)?|developer|thinking|reasoning|attachment|input_image|env(?:ironment)?_variables)\b|-----BEGIN [\w ]*PRIVATE KEY-----|data:[\w.+/-]+;base64,|"(?:thinking|reasoningText|transformedContent|attachments?|inputState|encrypted_content|signature)"\s*:|"(?:role|type)"\s*:\s*"(?:system|developer|thinking|redacted_thinking|image|document|base64)"/i;
const secret = /(?:api[-_]?key|password|token|authorization|cookie|secret|credentials?|private[-_]?key|env(?:ironment)?)["']?\s*[:=]|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{12,}/i;
const privateField = /^(?:env(?:ironment)?|attachments?|inputState|draft|transformedContent|thinking|reasoning(?:Text|Content)?|redactedThinking|rawContent|encryptedContent|signature|(?:system|developer|base)Instructions|systemPrompt|(?:access|refresh|session|auth|id)?token|password|x?apikey|authorization|(?:set)?cookie|(?:client)?secret|privatekey|credentials?)$/i;
const privateBlocks = new Set(["thinking", "redacted_thinking", "base64", "input_image", "image", "document", "attachment"]);

/**
 * 保护 Copilot 两类日志中会进入标题、工具参数或证据的完整文本，保留可独立核对的非敏感行
 * @param value 已知来源的可见文本
 * @returns 非文本或空白返回空值，无法界定受保护内容时整体遮盖
 */
export function visible(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return;
	const plain = value.replaceAll('\\"', '"');
	if (protectedText.test(plain)) return hidden;
	if (!secret.test(plain)) return value;

	// 仅独占一行的简单赋值可以逐行遮盖，嵌套配置和跨行赋值没有可靠的结束边界
	const cleaned = value.replace(/^[ \t]*(?:api[-_]?key|password|access[-_]?token|refresh[-_]?token|token|authorization|cookie|secret)[ \t]*[:=][ \t]*[\w.+/=-]+[ \t]*$/gim, hidden);
	return secret.test(cleaned.replaceAll('\\"', '"')) ? hidden : cleaned;
}

/**
 * 保留自定义工具的嵌套参数，排除受保护的配置、附件和内部消息
 * @param input SDK 工具执行事件或工作台卡片中的参数及其子项
 * @param depth 当前嵌套深度，根参数为 0
 */
export function argumentsOf(input: unknown, depth = 0): unknown {
	if (typeof input === "string") return visible(input) ?? input;
	if (!input || typeof input !== "object") return input;

	// 限制不可信数据的递归深度，数组中的受保护块保留占位以免其余下标错位
	if (depth >= 64) return hidden;
	if (Array.isArray(input)) return input.map(item => argumentsOf(item, depth + 1));
	const block = input as Record<string, unknown>;
	const type = block.type ?? block.kind;
	if (block.role === "system" || block.role === "developer" ||
		typeof type === "string" && privateBlocks.has(type)) return hidden;

	// 自定义工具没有固定字段表，保留其余参数的名称、结构、空值和布尔值
	return Object.fromEntries(Object.entries(block)
		.filter(([key]) => !privateField.test(key.replace(/[_-]/g, "")))
		.map(([key, value]) => [key, argumentsOf(value, depth + 1)]));
}

/**
 * 拼接已核实的短字段，清理换行及方向控制符，长度由宿主在二次遮盖后限制
 * @param values 依展示顺序排列的说明或参数，缺失项省略
 */
function preview(...values: unknown[]): string | undefined {
	const parts = values.filter((v): v is string => typeof v === "string" && !!v);
	return parts.join(" · ").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim() || undefined;
}

// 仅匹配 SDK 与迁移日志里已知的工具名，自定义工具在预览中保留原名
const tools = new Map<string, keyof typeof translations>([
	["view", "viewFileOrDirectory"], ["read_file", "readFile"], ["readfile", "readFile"], ["copilot_readfile", "readFile"],
	["grep", "searchText"], ["grep_search", "searchText"], ["glob", "findFiles"], ["file_search", "findFiles"],
	["edit", "editFile"], ["edit_file", "editFile"], ["replace_string_in_file", "replaceFileContents"],
	["apply_patch", "applyPatch"], ["create", "createFile"]
]);

/**
 * 生成已校验行号对应的范围消息，缺少一侧边界时不补造另一侧
 * @param start 从 1 开始的首行
 * @param end 从 1 开始的末行，包含该行
 */
export function readRange(start?: number, end?: number) {
	if (start && end) {
		if (end >= start) return start === end ? phrase("readLine", { line: start }) : phrase("readRange", { start, end });
	} else if (start) return phrase("readStart", { start });
	else if (end) return phrase("readEnd", { end });
}

/**
 * 根据原生工具和输入字段说明操作，保留工具原名用于查询与统计
 * @param item 已核对执行结果和文件变化的工具活动
 */
function tool(item: IEntity) {
	const a = item.attributes!;
	const input = a.arguments as Record<string, unknown> | undefined;
	const name = String(a.toolName ?? "").toLowerCase();
	const changes = Array.isArray(a.fileEdits) ? a.fileEdits.filter(edit => edit?.path) : [];
	const path = visible(input?.path ?? input?.filePath ?? input?.file_path);
	const search = input?.query ?? input?.pattern ?? input?.glob;
	const range = Array.isArray(input?.view_range) ? input.view_range : [input?.startLine, input?.endLine];

	// 只有读取工具的成对行号可以解释为行范围，其他工具保留参数原值
	const messages: ILocalizedMessage[] = [];
	if (["view", "read_file", "readfile", "copilot_readfile"].includes(name) &&
		range.length === 2 && range.every(Number.isSafeInteger) && range[0] > 0) {
		const throughEnd = name === "view" && range[1] === -1;
		const lines = throughEnd ? phrase("readThroughEnd", { start: range[0] }) : range[1] > 0 ? readRange(range[0], range[1]) : undefined;
		if (lines) {
			messages.push(lines);
			a.startLine = range[0];
			if (!throughEnd) a.endLine = range[1];
		}
	}

	// 文件变更由完成事件直接报告，失败时也可能已经写入部分文件
	a.path = path ?? changes[0]?.path;
	a.cwd = visible(input?.cwd ?? input?.workingDirectory);
	Object.assign(a, localized("displayName", item.kind === "command" ? "runCommand" : tools.get(name) ?? "invokeTool"));
	a.preview = preview(item.kind === "command" ? a.command ?? item.title : a.toolName ?? item.title, search, a.path);
	if (typeof a.exitCode === "number") messages.push(phrase("commandExit", { code: String(a.exitCode) }));
	if (changes.length) messages.push(phrase("fileChanges", { count: changes.length }));
	if (messages.length) item.previewMessages = messages;
	Object.assign(a, localized("explanation", item.kind === "command" ? "commandFromTheToolCallA" :
		"theSdkRecordedAToolRequest"));
}

/**
 * 在配对完成后生成工作台说明，派生的用途和概括不写入原始证据
 * @param item 已还原的 SDK 活动，同一执行区间保留开始和结束两份证据
 */
export function describe(item: IEntity): void {
	const a = item.attributes!;
	switch (a.sourceType) {
		case "session.start":
			a.preview = preview(a.producer, a.selectedModel, a.cwd);
			Object.assign(a, localized("explanation", "writerModelAndWorkingDirectoryAt"));
			break;
		case "session.resume": {
			const active = a.sessionWasActive === true || a.continuePendingWork === true;
			a.preview = preview(active ? "延续已有工作" : "冷恢复", a.selectedModel);
			localizePreview(item, a.selectedModel, phrase(active ? "continueExistingWork" : "coldResume"));
			Object.assign(a, localized("explanation", active ? "continueTrackingPendingTurnsAndCalls" : "rebuiltExecutionContextCallsWithoutCompletion"));
			break;
		}
		case "session.title_changed":
			Object.assign(a, localized("explanation", "titleSavedAtThisPointThe"));
			a.preview = preview(a.title);
			break;
		case "session.model_change":
			a.track = "model";
			a.preview = a.previousModel && a.newModel ? preview(a.previousModel + " → " + a.newModel) : preview(a.newModel, a.selectedModel);
			Object.assign(a, localized("explanation", "sessionModelChoiceChangedSeeEach"));
			break;
		case "user.message":
			if (a.delivery === "steering") Object.assign(a, localized("displayName", "followUp"));
			Object.assign(a, localized("explanation", a.delivery === "steering" ? "followUpInstructionsFromTheUser" : "visibleUserMessageSentToCopilot"));
			break;
		case "assistant.turn_start":
			Object.assign(a, localized("displayName", "assistantTurn"));
			a.preview = preview(a.model, a.turnId ? "轮次 " + a.turnId : undefined);
			if (a.turnId) localizePreview(item, a.model, phrase("turnLabel", { id: String(a.turnId) }));
			Object.assign(a, localized("explanation", a.endSourceType ? "turnBoundariesMatchedForTheSame" : "turnStartOnlyEndTimeUnknown"));
			break;
		case "assistant.turn_end":
			Object.assign(a, localized("explanation", "noMatchingTurnStartForThis"));
			a.preview = preview(a.turnId);
			break;
		case "assistant.message":
		case "assistant.usage": {
			const usage = a.sourceType === "assistant.usage";
			const requests = Array.isArray(a.toolRequests) ? a.toolRequests : [];
			Object.assign(a, localized("explanation", usage ? "modelApiUsageChunksAreDeduplicated" :
				"assistantOutputInReplayContextIs"));
			if (requests.length) extendExplanation(a, "requiresExecutionEvidence");
			if (!item.text) localizePreview(item, preview(a.model, ...requests.slice(0, 3).map(request => request.name)),
				requests.length ? phrase("proposalCount", { count: requests.length }) : undefined,
				typeof a.inputTokens === "number" ? phrase("inputCount", { count: a.inputTokens }) : undefined,
				typeof a.outputTokens === "number" ? phrase("outputCount", { count: a.outputTokens }) : undefined,
				typeof a.cacheReadTokens === "number" ? phrase("cacheHitCount", { count: a.cacheReadTokens }) : undefined);
			if (!item.text) a.preview = preview(a.model, ...requests.slice(0, 3).map(request => request.name),
				requests.length ? requests.length + " 项提议" : undefined,
				a.inputTokens !== undefined ? "输入 " + a.inputTokens : undefined,
				a.outputTokens !== undefined ? "输出 " + a.outputTokens : undefined,
				a.cacheReadTokens !== undefined ? "缓存命中 " + a.cacheReadTokens : undefined);
			break;
		}
		case "session.error":
		case "abort":
			Object.assign(a, localized("explanation", a.sourceType === "abort" ? "responseInterruptionAndReportedReason" : "sessionErrorAndSourceMessage"));
			a.preview = preview(a.errorType, item.text);
			break;
		case "permission.requested":
		case "permission.completed": {
			const result = item.outcome === "success" ? "approved" : item.outcome === "denied" ? "rejected" :
				item.outcome === "cancelled" ? "canceled" : item.outcome === "pending" ? "awaitingDecision" : "decisionUnknown";
			Object.assign(a, localized("displayName", item.type === "span" ? "permissionRequest" : "permissionResult"));
			a.preview = preview(a.permissionKind, localized("preview", result).preview, a.commandSummary);
			localizePreview(item, preview(a.permissionKind, a.commandSummary), phrase(result));
			Object.assign(a, localized("explanation", "permissionDecisionsDescribeAuthorizationSeeThe"));
			break;
		}
		case "subagent.started":
		case "subagent.completed":
		case "subagent.failed":
			Object.assign(a, localized("displayName", item.type === "span" ? "delegateToSubagent" : "subagentResult"));
			a.preview = preview(a.agentDisplayName ?? a.agentName ?? a.agentId, a.model, item.text);
			Object.assign(a, localized("explanation", "subagentBoundariesAreMatchedByDispatch"));
			break;
		case "tool.execution_start":
			tool(item);
			break;
		case "tool.execution_complete":
			a.preview = preview(a.toolCallId);
			if (typeof a.exitCode === "number") item.previewMessages = [phrase("commandExit", { code: String(a.exitCode) })];
			Object.assign(a, localized("explanation", "toolResult2"));
			break;
	}

	// 孤立的完成事件是一个时点，不能将其解释为完整区间
	if (item.type === "event" && ["tool", "permission", "agent"].includes(item.kind)) {
		extendExplanation(a, "missingStart");
	}
	if (item.evidence.some(ref => ref.masked)) a.masked = true;
}
