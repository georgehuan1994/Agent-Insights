import { getLocale, tr } from "./i18n.ts";
import { w, type TKey } from "./messages.ts";
import { CopyButton, format, Summary, time } from "./display.tsx";

// 只为已知字段补充含义，保留原始键用于核对和复制，插件可另行声明字段标题
export const activityFields = new Map<string, TKey>([
	["endSourceType", "endRecordType"], ["toolName", "toolName"], ["sessionId", "sessionId"], ["title", "sessionTitle"],
	["lastResponseState", "indexResponseCode"], ["responseStatus", "responseStatus"], ["hasPendingEdits", "pendingEdits"],
	["responseTimestamp", "responseTimestamp"], ["timeSpentWaiting", "rawWaitValue"], ["isSystemInitiated", "systemInitiated"],
	["previousValue", "before"], ["currentValue", "after"], ["mode", "interactionMode"], ["delivery", "delivery"],
	["questionCount", "questions"], ["responseCount", "responseRecords"], ["allowSkip", "skipAllowed"], ["isUsed", "used"],
	["buttonCount", "confirmationButtons"], ["requestedRoundLimit", "requestedTurnLimit"], ["progressCount", "extraProgressEntries"],
	["matchedButton", "matchedOptionInNextRequest"],
	["workspaceEditCount", "workspaceEdits"], ["oldResourceCount", "entriesWithAnOldResource"], ["newResourceCount", "entriesWithANewResource"],
	["resolvedName", "autoSelectedName"], ["contextLengthBefore", "contextSizeBeforeSummary"], ["numRoundsSinceLastSummarization", "turnsSinceLastSummary"],
	["promptTokens", "inputTokens"], ["completionTokens", "totalOutputTokens"], ["lastCallCompletionTokens", "finalOutputTokens"],
	["inputTokens", "inputTokens"], ["outputTokens", "outputTokens"], ["cacheReadTokens", "cacheReadTokens"],
	["cachedTokens", "cachedTokens"], ["copilotCredits", "copilotUsage"], ["numRounds", "turnsInvolved"],
	["summarizationMode", "summaryMode"], ["previousModel", "previousModel"], ["newModel", "newModel"], ["selectedModel", "selectedModel"],
	["sessionWasActive", "activeBeforeRestore"], ["continuePendingWork", "resumePendingWork"], ["decision", "permissionDecision"],
	["errorCode", "errorCode"], ["confirmationLabel", "confirmationMethod"], ["inputSource", "inputSource"], ["outputSource", "resultSource"],
	["truncated", "outputTruncated"], ["complete", "cardComplete"], ["startLine", "startLine"], ["endLine", "endLine"],
	["query", "searchText"], ["includePattern", "searchScope"], ["isRegexp", "regularExpression"], ["resource", "resource"],
	["parameterSource", "additionalParameterSource"], ["responseIndex", "responseIndexZeroBased"], ["source", "source"],
	["outcome", "result"], ["error", "error"], ["toolCallRoundId", "toolRoundId"],
	["referenceStatus", "referenceStatus"], ["automaticallyAdded", "addedAutomatically"], ["epoch", "operationNumber"], ["currentEpoch", "currentCursor"],
	["active", "active"], ["review", "reviewCode"], ["reviewStatus", "reviewStatus"], ["isDeleted", "fileDeleted"], ["newUri", "newResourceUri"],
	["checkpointId", "checkpointId"], ["undoStopId", "undoBoundaryId"], ["operation", "operation"], ["reason", "reason"],
	["commandUuid", "commandId"], ["deliveryId", "deliveryId"], ["agentName", "agentName"], ["commandSummary", "commandSummary"],
	["permissionKind", "permissionType"], ["agentDisplayName", "agentDisplayName"], ["cancelled", "canceled"], ["parentToolCallId", "parentCallId"],
	["denied", "denied"], ["hash", "contentHash"], ["originalHash", "originalHash"], ["currentHash", "currentHash"],
	["originatingMessageId", "sourceMessageId"], ["availability", "referenceIntegrity"], ["editGroups", "batchesIncludingEmptyOnes"],
	["editCount", "editsApplied"], ["done", "editGroupComplete"], ["isEdit", "editTarget"], ["referenceName", "referenceName"],
	["isPasted", "pastedInput"], ["materialKind", "materialType"], ["resultError", "cardErrorFlag"],
	["metadataPromptTokens", "metadataInputTokens"], ["metadataCompletionTokens", "metadataOutputTokens"],
	["terminalCommandId", "terminalCommandId"], ["isBackground", "runInBackground"], ["pastTenseMessage", "completionMessage"], ["description", "description"],
	["reportedDuration", "toolDuration"], ["wallDuration", "callToReturn"],
	["observedEnd", "observedEndTime"], ["turnEndReason", "endReason"],
	["undoCheckpointId", "undoCheckpointId"], ["nextCheckpointId", "nextCheckpointId"],
	["eventKind", "fileEventNumber"], ["toolInputRetry", "toolInputRetries"],
	["version", "version"], ["producer", "recordSource"], ["copilotVersion", "copilotVersion"], ["errorType", "errorType"]
]);

// 结构化内容保留独立区块，预览组件依旧根据原始字段名判断格式
export const activityBlocks = new Map<string, TKey>([
	["input", "input"], ["arguments", "arguments"], ["output", "output"], ["command", "command"], ["error", "error"],
	["toolRequests", "proposedTools"], ["fileEdits", "reportedFileEdits"], ["modelTotals", "usageByModel"],
	["usage", "usage"], ["timings", "requestTiming"], ["promptTokenDetails", "inputTokenBreakdown"], ["modelUsage", "modelUsage"],
	["confirmation", "confirmationRecord"], ["range", "referenceRange"], ["questions", "question"], ["answers", "answers"], ["edits", "edits"],
	["permissionRequest", "permissionRequest"], ["latestModelCall", "lastModelCall"], ["outputBuffer", "outputBuffer"],
	["receipt", "toolReceipt"], ["stdout", "standardOutput"], ["stderr", "standardError"], ["context", "sessionContext"],
	["userEdited", "userEditedCommand"], ["toolEdited", "toolEditedCommand"], ["forDisplay", "displayCommand"]
]);

/**
 * 将已知的 Unix 毫秒时间戳转换为本机日期和时刻，无法解析时保留原值
 * @param value 工作台记录的时间戳
 */
function localDate(value: unknown): string {
	if (typeof value !== "number" || value < 0 || !Number.isFinite(new Date(value).getTime())) return format(value);
	const date = new Date(value);
	const region = getLocale();
	const day = date.toLocaleDateString(region, { year: "numeric", month: "2-digit", day: "2-digit", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

	return day + " " + time({ start: value });
}

/**
 * 展示可读字段和原始键，复制时保留字段值的原始格式
 * @param props 活动字段与可选的格式化文本
 */
export function ActivityValue({ name, label, value, date = false }: {
	/** 原始属性键，嵌套时间如 timing.created */
	name: string;

	/** 本地化字段名称 */
	label: string;

	/** 已脱敏的字段值 */
	value: unknown;

	/** 是否按 Unix 毫秒时间戳展示 */
	date?: boolean;
}) {
	const raw = format(value);

	// 单位随数值展示，避免窄侧栏拆开单位，复制与悬停仍保留原始精度
	const milliseconds = (name === "reportedDuration" || name === "wallDuration") && typeof value === "number";
	const text = date ? localDate(value) : milliseconds ? tr("web.milliseconds", "{n} ms", "{n} ms", { n: value }) : typeof value === "boolean" ? value ? w("yes") : w("no") : raw;
	const exit = (name === "exitCode" || name === "exit_code") && /^-?\d+$/.test(raw);
	return <div className="pair"><dt title={name}>{label}</dt>
		<dd className="field-value mono">
			<span title={date || milliseconds ? raw : undefined} className={exit ? Number(value) === 0 ? "tok-ok" : "tok-bad" : undefined}>{text}</span>
			<CopyButton text={raw} label={tr("web.copyField", "复制{name}", "Copy {name}", { name: name })}/>
		</dd>
	</div>;
}

/**
 * 单列 VS Code 索引中的时间，避免用最近一次请求的时刻代替索引活动的起止
 * @param props 工作台索引保留的时间字段
 */
export function IndexTiming({ fields }: {
	/** 已脱敏的工作台索引属性 */
	fields: Record<string, unknown>;
}) {
	const timing = fields.timing;
	const times = timing && typeof timing === "object" && !Array.isArray(timing) ? timing as Record<string, unknown> : {};
	const items = [
		["timing.created", w("sessionCreated"), times.created],
		["timing.lastRequestStarted", w("lastRequestStarted"), times.lastRequestStarted],
		["timing.lastRequestEnded", w("lastRequestEnded"), times.lastRequestEnded],
		["lastMessageDate", w("lastMessage"), fields.lastMessageDate]
	] as const;
	const known = items.filter(([,, value]) => value != null);
	if (!known.length) return null;
	return <details open><Summary>{w("indexLocalTime")}</Summary>
		<dl>{known.map(([name, label, value]) => <ActivityValue key={name} name={name} label={label} value={value} date/>)}</dl>
	</details>;
}
