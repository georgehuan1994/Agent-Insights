import type { IEntity, IField, IInspector } from "@agent-insights/sdk";
import { localized, type translations, phrase, phrases, tally } from "./translations.js";

/**
 * 保留非空字符串，避免把结构化载荷拼接进标题和预览
 * @param value 原生字段
 */
export function string(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/**
 * 保留非负整数读数，缺失时不能用零代替
 * @param value 行号、数量或毫秒读数
 */
export function count(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 保留来源明确记录的布尔标记
 * @param value 原生状态字段
 */
export function flag(value: unknown) {
	return typeof value === "boolean" ? value : undefined;
}

/**
 * 拼接可展示的操作对象，完整交给宿主遮盖后再进行单行截取
 * @param parts 按展示顺序排列的可选字段
 */
export function preview(...parts: (string | undefined)[]) {
	return parts.filter(Boolean).join(" · ") || undefined;
}

const privateInput = /^(?:attachments?|draft|inputState|transformedContent|thinking|redactedThinking|reasoning(?:Text|Content)?|rawContent|encryptedContent|signature|(?:system|developer|base)Instructions|systemPrompt|env(?:ironment)?|(?:access|refresh|session|auth|id)?token|password|x?apikey|authorization|(?:set)?cookie|(?:client)?secret|privatekey|credentials?)$/i;
const privateBlocks = new Set(["thinking", "redacted_thinking", "reasoning", "base64", "input_image", "image", "document", "attachment", "draft"]);
export const hidden = "〔内容已遮盖〕";

/**
 * 同时保护工具参数、预览和证据，保留自定义工具可公开的参数结构
 * @param input 当前 `tool_use.input` 或嵌套参数
 * @param depth 当前嵌套深度，根参数为 0
 */
export function toolInput(input: unknown, depth = 0): unknown {
	// 在选择命令或搜索词之前检查完整字符串，防止带有私有内容的嵌套文本进入预览
	if (typeof input === "string") {
		const text = input.replaceAll('\\"', '"');
		if (/<(?:thinking|reasoning|attachment|input_image|system(?:-reminder)?|developer)\b|data:[\w.+/-]+;base64,|"(?:draft|attachments?|reasoning[_-]?(?:text|content)|thinking|inputState)"\s*:/i.test(text)
			|| /(?:api[-_]?key|password|token|authorization|cookie|secret|private[-_]?key)["']?\s*[:=]|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{12,}/i.test(text)) return hidden;
		return input;
	}
	if (!input || typeof input !== "object") return input;

	// 受保护块使用占位符，数组中的其他参数保留原始下标
	if (depth >= 64) return hidden;
	if (Array.isArray(input)) return input.map(item => toolInput(item, depth + 1));
	const block = input as Record<string, unknown>;
	if (block.role === "system" || block.role === "developer" ||
		[block.type, block.kind].some(type => typeof type === "string" && privateBlocks.has(type))) return hidden;
	return Object.fromEntries(Object.entries(block)
		.filter(([key]) => !privateInput.test(key.replace(/[_-]/g, "")))
		.map(([key, value]) => [key, toolInput(value, depth + 1)]));
}

const operations = new Map<string, [keyof typeof translations, keyof typeof translations]>([
	["enqueue", ["queueInput", "theClientQueuedInputSendTime"]],
	["dequeue", ["dequeueInput", "theClientDequeuedInputCheckSubsequent"]],
	["remove", ["removeFromQueue", "theClientRemovedAnInputFrom"]]
]);
const queueReasons = new Map<string, keyof typeof translations>([["absorbed_mid_turn", "includedInThisTurn"], ["cleared_on_cancel", "clearedOnCancellation"]]);

/**
 * 区分队列操作并保留不明确的原值，不把移除解释为发送或取消
 * @param operation 队列操作，如 `enqueue`
 * @param reason 来源记录的操作原因，如 `absorbed_mid_turn`
 */
export function queueActivity(operation?: string, reason?: string) {
	const known = operation ? operations.get(operation) : undefined;
	return {
		...localized("displayName", known?.[0] ?? "inputQueueOperation"),
		...localized("explanation", known?.[1] ?? "theQueueChangedItsPurposeIs"),
		...(reason && queueReasons.has(reason) ? localized("preview", queueReasons.get(reason)!) : { preview: preview(known ? undefined : operation, reason) })
	};
}

/**
 * 读取明确给出的列表长度，缺失时不推断为空列表
 * @param value 附件中可能包含私有文本的列表
 */
function size(value: unknown) {
	return Array.isArray(value) ? value.length : undefined;
}

/**
 * 仅接受短标识，排除误填的通知正文和凭据
 * @param value 通知发送方或后台任务的标识
 */
export function taskKey(value: unknown) {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(value) && toolInput(value) !== hidden ? value : undefined;
}

/**
 * 区分任务通知、同伴消息和协调者输入，不展示内部消息正文
 * @param attachment 已排除人工补充的排队附件
 */
function queuedAttachment(attachment: any) {
	if (attachment.origin?.kind === "task-notification") {
		// 通知中的任务用量可能与子代理实际用量重合，仅保留读数供对照
		const notificationTokens = count(attachment.usage?.totalTokens);
		const notificationTools = count(attachment.usage?.toolUses);
		const notificationDuration = count(attachment.usage?.durationMs);
		return { ...localized("displayName", "queuedTaskNotification"), ...localized("explanation", "theBackgroundTaskSentAQueued"),
			previewMessages: phrases(tally("toolCalls", notificationTools), tally("notificationTokens", notificationTokens)),
			facts: { notificationTokens, notificationTools, notificationDuration } };
	}
	if (attachment.origin?.kind === "peer") {
		// 交回消息只表示代理发起交接，不据此判断后台任务已经结束
		const handback = flag(attachment.origin.handback);
		const senderTaskId = taskKey(attachment.origin.senderTaskId);
		return { ...localized("displayName", handback ? "subagentHandoff" : "queuedPeerMessage"), track: "agent",
			...localized("explanation", handback ? "aSubagentReturnedWorkViaThe" : "aPeerMessageArrivedViaThe"),
			facts: { handback, senderTaskId } };
	}
	if (attachment.origin?.kind === "coordinator") {
		return { ...localized("displayName", "coordinatorMessage"), track: "agent", ...localized("explanation", "theCoordinatorAddedAnInternalMessage") };
	}
	return { ...localized("displayName", "queuedInputAttachment"), ...localized("explanation", "thisAttachmentMayNotBeA") };
}

/**
 * 投影任务状态的已知枚举，省略描述、输出文件和终端内容
 * @param attachment 后台任务状态快照
 */
function taskStatus(attachment: any) {
	const state = attachment.status;
	const taskStatus = state === "running" || state === "completed" || state === "failed" || state === "stopped" ? state : undefined;
	const taskType = attachment.taskType === "local_agent" || attachment.taskType === "local_bash" ? attachment.taskType : undefined;
	const taskId = taskType ? taskKey(attachment.taskId) : undefined;
	return { ...localized("displayName", "backgroundTaskStatus"), ...localized("explanation", "statusReportedAtThisInstantThe"),
		previewMessages: phrases(taskType ? phrase(taskType === "local_agent" ? "localAgent" : "localCommand") : undefined,
			taskStatus ? phrase(taskStatus) : undefined), facts: { taskId, taskType, taskStatus } };
}

/** 附件可展示的简短说明与独立写入证据的事实 */
interface IAttachmentActivity extends Pick<IEntity, "previewMessages"> {
	/** 附件的展示用途 */
	displayName: string;

	/** 此条记录能核实的信息及其限制 */
	explanation: string;

	/** 归属的时间轴轨道，未指定时由活动类别决定 */
	track?: string;

	/** 无需动态插值的短文本 */
	preview?: string;

	/** 允许写入证据的附件元数据 */
	facts?: Record<string, unknown>;
}

/**
 * 解释会话附件，只公开已知的计数、开关和格式可核实的标识
 * @param attachment 原始附件，如 `skill_listing` 或 `total_tokens_reminder`
 */
export function attachmentActivity(attachment: any): IAttachmentActivity {
	switch (attachment?.type) {
		case "environment": {
			const snapshot = attachment.snapshot;
			const platform = ["win32", "darwin", "linux"].includes(snapshot?.platform) ? string(snapshot.platform) : undefined;
			const isGitRepo = flag(snapshot?.isGitRepo);
			const environmentChanges = size(attachment.changes);
			return { ...localized("displayName", environmentChanges ? "environmentUpdate" : "environment"), ...localized("explanation", "theClientRecordedWorkspaceDetailsPaths"),
				preview: platform, previewMessages: phrases(isGitRepo === undefined ? undefined : phrase(isGitRepo ? "gitRepository" : "outsideGit"),
					tally("environmentChangeCount", environmentChanges)),
				facts: { platform, isGitRepo, environmentChanges, isWorktree: flag(snapshot?.isWorktree), extraDirectoryCount: size(snapshot?.additionalWorkingDirectories) } };
		}
		case "model": {
			// 兼容客户端配置的其他模型及上下文长度后缀，不把附件说明或自定义别名作为型号
			const id = string(attachment.identity?.modelId);
			const model = id && /^(?:claude-[\w.-]{1,80}|gpt-\d[\w.-]{0,64}|deepseek-v\d[\w.-]{0,64})(?:\[\d{1,4}[km]\])?$/i.test(id)
				&& toolInput(id) !== hidden ? id : undefined;
			return { ...localized("displayName", "modelInformation"), ...localized("explanation", "sessionContextDescribesTheModelCheck"),
				preview: model, facts: { model } };
		}
		case "agent_listing_delta": {
			const addedTypes = size(attachment.addedTypes);
			const removedTypes = size(attachment.removedTypes);
			return { ...localized("displayName", "agentListUpdate"), ...localized("explanation", "availableAgentTypesChangedCheckAgent"),
				previewMessages: phrases(tally("addedTypes", addedTypes), tally("removedTypes", removedTypes)),
				facts: { addedTypes, removedTypes, builtInTypes: size(attachment.builtInTypes), isInitial: flag(attachment.isInitial) } };
		}
		case "skill_listing": {
			const skillCount = count(attachment.skillCount) ?? size(attachment.names);
			return { ...localized("displayName", "skills"), ...localized("explanation", "availableSkillCountUsageIsUnknown"),
				previewMessages: phrases(tally("skillTotal", skillCount)), facts: { skillCount, isInitial: flag(attachment.isInitial) } };
		}
		case "total_tokens_reminder": {
			// 仅识别完整协议行，剩余数独立于模型回执中的消耗量，不从其他提醒文字中抽取数字
			const match = /^<total_tokens>(\d+) tokens left<\/total_tokens>$/.exec(string(attachment.text) ?? "");
			const remainingTokens = match ? count(Number(match[1])) : undefined;
			return { ...localized("displayName", "tokenUsageReminder"), ...localized("explanation", "remainingTokensAreForReferenceAnd"),
				previewMessages: phrases(tally("tokenBalance", remainingTokens)), facts: { remainingTokens } };
		}
		case "instructions": {
			const instructionFiles = size(attachment.files);
			const changed = flag(attachment.changed);
			return { ...localized("displayName", changed ? "instructionFileUpdate" : "instructionFiles"), ...localized("explanation", "numberOfInstructionFilesAddedTo"),
				previewMessages: phrases(tally("fileCount", instructionFiles)), facts: { instructionFiles, changed } };
		}
		case "session_context": {
			const hasGitStatus = attachment.context?.gitStatus != null ? true : undefined;
			return { ...localized("displayName", "sessionContext"), ...localized("explanation", "theClientAddedSessionContextWorkspace"),
				previewMessages: hasGitStatus ? [phrase("includesGitStatus")] : undefined, facts: { hasGitStatus } };
		}
		case "date": {
			const raw = string(attachment.date);
			const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
			const changed = flag(attachment.changed);
			return { ...localized("displayName", changed ? "dateUpdate" : "dateReminder"), ...localized("explanation", "dateSuppliedToTheModelSee"), preview: date, facts: { date, changed } };
		}
		case "remote_session_change": {
			const managedCommit = flag(attachment.managedCommit);
			const managedPr = flag(attachment.managedPr);
			return { ...localized("displayName", "remoteSessionSettings"), ...localized("explanation", "clientSettingsForManagingCommitsAnd"),
				previewMessages: phrases(managedCommit === undefined ? undefined : phrase(managedCommit ? "managedCommits" : "unmanagedCommits"),
					managedPr === undefined ? undefined : phrase(managedPr ? "managedPullRequests" : "unmanagedPullRequests")), facts: { managedCommit, managedPr } };
		}
		case "prompt_snapshot": {
			const promptParts = size(attachment.systemPrompt);
			const promptTools = size(attachment.tools);
			return { ...localized("displayName", "promptSnapshot"), ...localized("explanation", "systemPromptComponentCountsOnlyInternal"),
				previewMessages: phrases(tally("fragments", promptParts), tally("tools", promptTools)), facts: { promptParts, promptTools } };
		}
		case "task_reminder": {
			const itemCount = count(attachment.itemCount) ?? size(attachment.content);
			return { ...localized("displayName", "taskReminder"), ...localized("explanation", "numberOfTasksInThisReminder"),
				previewMessages: phrases(tally("taskCount", itemCount)), facts: { itemCount } };
		}
		case "queued_command":
			return queuedAttachment(attachment);
		case "task_status":
			return taskStatus(attachment);
		case "command_permissions": {
			const allowedToolCount = size(attachment.allowedTools);
			return { ...localized("displayName", "commandPermissions"), ...localized("explanation", "permissionsAddedByTheClientVerify"),
				previewMessages: phrases(tally("permissions", allowedToolCount)), facts: { allowedToolCount } };
		}
		case "hook_permission_decision": {
			const callId = string(attachment.toolUseID);
			const hookEvent = attachment.hookEvent === "PermissionRequest" ? "PermissionRequest" : undefined;
			const decision = ["allow", "deny", "ask"].includes(attachment.decision) ? string(attachment.decision) : undefined;
			return { ...localized("displayName", "permissionHookDecision"), ...localized("explanation", "theHookAdvisedOnAPermission"),
				previewMessages: decision ? [phrase(decision === "deny" ? "deny" : decision === "allow" ? "allow" : "askForConfirmation")] : undefined,
				facts: { hookEvent, callId, decision } };
		}
		case "plan_mode":
		case "plan_mode_exit": {
			const exit = attachment.type === "plan_mode_exit";
			const planExists = flag(attachment.planExists);
			const isSubAgent = flag(attachment.isSubAgent);
			return { ...localized("displayName", exit ? "exitPlanMode" : "planModeReminder"), ...localized("explanation", exit
				? "theClientRecordedTheEndOf" : "guidanceForTheCurrentPlanRepeated"),
				previewMessages: phrases(isSubAgent === undefined ? undefined : phrase(isSubAgent ? "subagent" : "mainSession"),
					planExists === undefined ? undefined : phrase(planExists ? "planExists" : "noPlanYet")), facts: { planExists, isSubAgent } };
		}
		case "auto_mode": {
			const bypass = flag(attachment.bypass);
			const autoModeConsentFlow = flag(attachment.autoModeConsentFlow);
			return { ...localized("displayName", "autoModeSettings"), ...localized("explanation", "autoModeConfigurationIndividualPermissionDecisions"),
				previewMessages: bypass === undefined ? undefined : [phrase(bypass ? "skipPermissionChecks" : "keepPermissionChecks")],
				facts: { bypass, autoModeConsentFlow, bashFirst: flag(attachment.bashFirst), steerOnly: flag(attachment.steerOnly) } };
		}
		case "read_truncation_notice":
			return { ...localized("displayName", "truncatedRead"), ...localized("explanation", "theClientTruncatedThisReadThe"),
				facts: { callId: string(attachment.toolUseID) } };
		case "thinking_drop": {
			// 丢弃记录中的哈希、首尾块和客户端请求都可能携带内部信息，只公开显式计数
			const droppedBlocks = count(attachment.newlyDropped?.blockCount);
			const droppedTurns = count(attachment.newlyDropped?.turnCount);
			return { ...localized("displayName", "droppedThinkingBlocks"), ...localized("explanation", "numberOfDroppedThinkingBlocksAnd"),
				previewMessages: phrases(tally("droppedBlockCount", droppedBlocks), tally("affectedTurnCount", droppedTurns)),
				facts: { droppedBlocks, droppedTurns, sentThinkingBlocks: count(attachment.thinkingBlocksSent),
					sentThinkingTurns: count(attachment.thinkingTurnsSent) } };
		}
		case "plan_file_reference":
			return { ...localized("displayName", "planFileReference"), ...localized("explanation", "contextReferencesAPlanFileIts") };
		case "compact_file_reference":
			return { ...localized("displayName", "fileReferenceAfterCompaction"), ...localized("explanation", "aFileReferenceSurvivedCompactionNo") };
		case "file": {
			const attachedLines = count(attachment.content?.file?.numLines);
			const attachedStartLine = count(attachment.content?.file?.startLine);
			const attachedTotalLines = count(attachment.content?.file?.totalLines);
			return { ...localized("displayName", "fileAttachment"), ...localized("explanation", "theClientAddedFileContentTo"),
				previewMessages: phrases(attachedStartLine && attachedStartLine > 1 ? phrase("readStart", { start: attachedStartLine }) : undefined,
					tally("lineCount", attachedLines)), facts: { attachedLines, attachedStartLine, attachedTotalLines } };
		}
		case "edited_text_file":
			return { ...localized("displayName", "fileChangeHint"), ...localized("explanation", "theClientProvidedAChangeSnippet") };
		case "nested_memory": {
			const memoryDiffers = flag(attachment.content?.contentDiffersFromDisk);
			return { ...localized("displayName", "directoryMemory"), ...localized("explanation", "additionalMemoryLoadedForTheWorking"),
				previewMessages: phrases(attachment.content?.type === "Project" ? phrase("projectMemory") : undefined, memoryDiffers ? phrase("differsFromDisk") : undefined),
				facts: { memoryDiffers } };
		}
		case "invoked_skills": {
			const invokedSkills = size(attachment.skills);
			return { ...localized("displayName", "invokedSkills"), ...localized("explanation", "skillsPreviouslyInvokedByTheClient"),
				previewMessages: phrases(tally("skillTotal", invokedSkills)), facts: { invokedSkills } };
		}
		case "silent_turn_reminder":
			return { ...localized("displayName", "silentTurnHint"), ...localized("explanation", "theClientAddedAHintFor") };
		default: {
			// 部分工具提示具有独立的附件类型，只保留其显式关联的调用和原始类型
			const callId = string(attachment?.toolUseID);
			if (callId && typeof attachment.banner === "string") {
				return { ...localized("displayName", "toolHint"), ...localized("explanation", "theClientAddedGuidanceForThis"), facts: { callId } };
			}
			return { ...localized("displayName", "sessionAttachment"), ...localized("explanation", "thePurposeOfThisAttachmentIs") };
		}
	}
}

// 各语种可以分别表达请求的目标、变化前的状态和回执确认的状态
export const taskStates = new Map([
	["pending", { request: "setPending", previous: "wasPending", current: "pending" } as const],
	["in_progress", { request: "setInProgress", previous: "wasInProgress", current: "inProgress" } as const],
	["completed", { request: "setCompleted", previous: "wasCompleted", current: "completed" } as const],
	["deleted", { request: "setDeleted", previous: "wasDeleted", current: "deleted" } as const]
]);

/**
 * 提取清单任务的请求目标，状态变更只表示意图，不用请求覆盖回执
 * @param name 任务清单工具名
 * @param input 已过滤私有字段的工具入参
 */
function taskActivity(name: string, input: any) {
	const taskSubject = string(input?.subject);
	if (name === "TaskCreate") {
		return { ...localized("displayName", "createTask"), taskSubject, preview: taskSubject,
			...localized("explanation", "requestedANewTaskTheReceipt") };
	}

	// 清单编号与后台任务标识分开显示，防止把计划条目当作已启动的子代理
	const taskItemId = taskKey(input?.taskId);
	const item = taskItemId ? "#" + taskItemId : undefined;
	if (name === "TaskGet") {
		return { ...localized("displayName", "viewTask"), taskItemId, preview: item, ...localized("explanation", "requestedTheTaskDescriptionStatusAnd") };
	}
	const requestedTaskStatus = string(input?.status);
	const status = requestedTaskStatus && taskStates.get(requestedTaskStatus);
	const changes = phrases(status ? phrase(status.request) : undefined,
		!taskSubject && string(input?.description) ? phrase("updateDescription") : undefined,
		string(input?.activeForm) ? phrase("updateProgressText") : undefined,
		size(input?.addBlockedBy) ? phrase("addPrerequisite") : undefined, size(input?.addBlocks) ? phrase("addDependentTask") : undefined);
	return { ...localized("displayName", "updateTask"), taskItemId, taskSubject, requestedTaskStatus,
		preview: preview(item, taskSubject), previewMessages: changes, ...localized("explanation", "requestedATaskStatusDescriptionOr") };
}

/**
 * 生成工具调用的业务名称和对象，实际结果由同一执行流中的回执确定
 * @param name 工具原名，如 `Read` 或 `Agent`
 * @param input 当前调用的参数
 */
export function toolActivity(name: string, input: any): Record<string, unknown> & Pick<IEntity, "previewMessages"> {
	const path = string(input?.file_path);
	switch (name) {
		case "Read": {
			// 保留原始起始行和请求行数，不能据此断定实际读到了末行
			const offset = count(input?.offset);
			const limit = count(input?.limit);
			return { ...localized("displayName", "readFile"), ...localized("explanation", "theRequestSpecifiesARangeSee"),
				path, offset, limit, preview: path,
				previewMessages: phrases(offset === undefined ? undefined : phrase("readStart", { start: offset }), tally("readLimit", limit)) };
		}
		case "Grep":
		case "Glob": {
			const pattern = string(input?.pattern);
			const directory = string(input?.path);
			const glob = string(input?.glob);
			return { ...localized("displayName", name === "Grep" ? "searchContent" : "findFiles"), ...localized("explanation", name === "Grep"
				? "findMatchingTextInTheSelected" : "findFilesByPathPattern"),
				pattern, path: directory, glob, preview: preview(pattern, directory, glob) };
		}
		case "WebSearch":
		case "WebFetch": {
			const search = name === "WebSearch";
			return { ...localized("displayName", search ? "searchWeb" : "readWebPage"), ...localized("explanation", search ? "submitAQueryToAWeb" : "requestAWebPageByUrl"),
				preview: string(search ? input?.query : input?.url) };
		}
		case "Edit":
		case "MultiEdit":
		case "Write":
			return { ...localized("displayName", name === "Write" ? "writeFile" : name === "MultiEdit" ? "batchEditFiles" : "editFile"),
				path, preview: path, ...localized("explanation", "requestedFileChangesCheckTheTool") };
		case "Bash": {
			const command = string(input?.command);
			const requestBackground = flag(input?.run_in_background);
			return { ...localized("displayName", "runCommand"), track: "command", command, requestBackground,
				preview: command ?? string(input?.description), previewMessages: requestBackground ? [phrase("requestedBackgroundExecution")] : undefined,
				...localized("explanation", "commandSentToTheTerminalExit") };
		}
		case "Skill": {
			const skill = string(input?.skill);
			return { ...localized("displayName", "invokeSkill"), skill, preview: skill, ...localized("explanation", "requestedASkillSeeTheCorresponding") };
		}
		case "TaskList":
			return { ...localized("displayName", "viewTaskList"), ...localized("explanation", "requestedCurrentTaskEntriesTheseEntries") };
		case "TaskCreate":
		case "TaskGet":
		case "TaskUpdate":
			return taskActivity(name, input);
		case "ListAgents":
			return { ...localized("displayName", "listAgents"), track: "agent", ...localized("explanation", "requestedTheAgentListWithoutCreating") };
		case "SendMessage": {
			// 没有明确接收方或摘要时不回退到消息正文，也不按显示名猜测派发关系
			const recipient = string(input?.recipient) ?? string(input?.to);
			const messageSummary = string(input?.summary);
			return { ...localized("displayName", "sendPeerMessage"), track: "agent", recipient, messageSummary,
				preview: preview(recipient, messageSummary), ...localized("explanation", "requestedDeliveryToAPeerThe") };
		}
		case "SubagentHandback":
			return { ...localized("displayName", "subagentReturnsWork"), track: "agent", ...localized("explanation", "theSubagentAskedToHandWork") };
		case "AskUserQuestion": {
			const questions = size(input?.questions);
			return { ...localized("displayName", "askUser"), ...localized("explanation", "requestedMoreInformationFromTheUser"),
				previewMessages: phrases(tally("askedQuestions", questions)) };
		}
		case "EnterPlanMode":
			return { ...localized("displayName", "requestPlanMode"), ...localized("explanation", "requestedPlanModeCheckTheTool") };
		case "ExitPlanMode":
			return { ...localized("displayName", "requestPlanApproval"), ...localized("explanation", "submittedAPlanAndRequestedExit") };
		case "TaskStop": {
			const targetTaskId = taskKey(input?.task_id);
			return { ...localized("displayName", "requestTaskCancellation"), targetTaskId, preview: targetTaskId, ...localized("explanation", "requestedABackgroundTaskStopCheck") };
		}
		case "Agent":
		case "Task": {
			const agentType = string(input?.subagent_type);
			const description = string(input?.description);
			const requestBackground = flag(input?.run_in_background);
			return { ...localized("displayName", "delegateToSubagent"), track: "agent", agentType, description, requestBackground,
				preview: preview(agentType, description), previewMessages: requestBackground ? [phrase("requestedBackgroundExecution")] : undefined,
				...localized("explanation", "requestedASubagentTaskABackground") };
		}
		default:
			return { ...localized("displayName", "toolCall"), path, command: string(input?.command), ...localized("explanation", "toolAndArgumentsRequestedByThe") };
	}
}

/**
 * 解释未单独建模的系统记录，只提取可核对的元数据
 * @param row 主会话或子代理文件中的一行
 */
export function recordActivity(row: any) {
	const type = string(row.type);
	const subtype = string(row.subtype);
	const sourceType = subtype ?? type ?? "其他记录";
	const identifiers = { uuid: string(row.uuid), parentUuid: string(row.parentUuid) };
	const facts = { type, subtype, ...identifiers };
	const attributes = { sourceType, recordType: subtype ? type : undefined, ...identifiers };
	if (type === "custom-title" || type === "ai-title") {
		const custom = type === "custom-title";
		const title = string(custom ? row.customTitle : row.aiTitle);
		return { facts: { ...facts, [custom ? "customTitle" : "aiTitle"]: title },
			attributes: { ...attributes, ...localized("displayName", custom ? "customSessionTitle" : "generatedSessionTitle"),
				preview: title, ...localized("explanation", "titleRecordedAtThisPointThe") } };
	}
	if (type === "last-prompt") {
		// 仅保留可核对的分支末端标识，不展示最近输入的副本
		const leaf = string(row.leafUuid);
		const leafUuid = leaf && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(leaf) ? leaf : undefined;
		return { facts: { ...facts, leafUuid }, attributes: { ...attributes, ...localized("displayName", "latestPromptRecord"), leafUuid,
			...localized("explanation", "theClientSavedTheLastPrompt"), masked: true } };
	}
	if (type === "atis-latch") {
		// 当前样本只有空标记，不推断内部字符串的业务含义
		return { facts, attributes: { ...attributes, ...localized("displayName", "internalClientMarker"),
			...localized("explanation", "clientAtisMarkerOfUnknownPurpose") } };
	}
	if (type === "mode") {
		const sessionMode = ["normal", "plan", "auto"].includes(row.mode) ? string(row.mode) : undefined;
		return { facts: { ...facts, mode: sessionMode }, attributes: { ...attributes, ...localized("displayName", "sessionMode"), sessionMode,
			...(sessionMode && localized("preview", sessionMode === "normal" ? "normalMode" : sessionMode === "plan" ? "planMode" : "autoMode")),
			...localized("explanation", "sessionModeRecordedByTheClient") } };
	}
	if (type === "system" && subtype === "informational") {
		const level = ["info", "warning", "error"].includes(row.level) ? string(row.level) : undefined;
		const isMeta = flag(row.isMeta);
		return { facts: { ...facts, level, isMeta }, attributes: { ...attributes, ...localized("displayName", "systemNotice"), level, isMeta, masked: true,
			...(level && localized("preview", level === "warning" ? "warning" : level === "error" ? "error" : "information")),
			...localized("explanation", "clientSeverityIsIndependentOfTool") } };
	}
	if (type === "progress") {
		const progressType = string(row.data?.type);
		const callId = string(row.toolUseID);
		return { facts: { ...facts, data: { type: progressType }, toolUseID: callId },
			attributes: { ...attributes, ...localized("displayName", "progress"), progressType, callId,
				preview: progressType, ...localized("explanation", "executionProgressCompletionIsUnconfirmed") } };
	}
	if (/permission/i.test(sourceType)) {
		const decision = string(row.decision);
		return { facts: { ...facts, decision }, attributes: { ...attributes, ...localized("displayName", "permissionEvent"),
			...localized("explanation", "permissionAndExecutionOutcomesAreAssessed"), decision, preview: decision } };
	}

	// 未识别的记录保留原名和定位信息
	return { facts, attributes: { ...attributes, ...localized("explanation", "unknownPurposeOnlyTheOriginalType") } };
}

// 详情字段和分组共用一份定义，避免字段名与插件声明不一致
const fields: IField[] = [
	{ id: "model", type: "string", ...localized("title", "model"), searchable: true },
	{ id: "path", type: "string", ...localized("title", "filePath"), searchable: true },
	{ id: "samples", type: "string", ...localized("title", "usageSample") }
];
const inspectors: IInspector[] = [];

/**
 * 注册同组的标量字段和对应的属性面板
 * @param id 面板标识
 * @param title 面板名称
 * @param items 依次给出属性键、中文名和可选类型，缺省为字符串
 */
function group(id: string, title: keyof typeof translations, items: [string, keyof typeof translations, IField["type"]?][]) {
	for (const [id, title, type = "string"] of items) fields.push({ id, ...localized("title", title), type });
	inspectors.push({ id, ...localized("title", title), type: "properties", fields: items.map(([key]) => key) });
}

group("origin", "recordSource", [
	["sessionId", "sessionId"], ["recordType", "recordType"], ["uuid", "recordId"], ["parentUuid", "predecessorId"],
	["origin", "source"], ["attachmentType", "attachmentType"], ["progressType", "progressType"], ["isMeta", "metaMessage", "boolean"],
	["leafUuid", "branchTipId"], ["level", "severity"], ["sessionMode", "sessionMode"]
]);
group("queue", "inputQueue", [
	["operation", "rawOperation"], ["reason", "reason"], ["commandUuid", "commandId"], ["deliveryId", "deliveryId"], ["humanTurn", "userTurn", "boolean"],
	["notificationTokens", "taskNotificationTokens", "integer"], ["notificationTools", "reportedToolCalls", "integer"],
	["notificationDuration", "reportedTaskDurationMs", "integer"]
]);
group("attachment", "attachmentDetails", [
	["platform", "platform"], ["isGitRepo", "gitRepository", "boolean"], ["isWorktree", "worktree", "boolean"],
	["environmentChanges", "environmentChanges", "integer"], ["changed", "markedUpdated", "boolean"], ["memoryDiffers", "memoryDiffersFromDisk", "boolean"],
	["extraDirectoryCount", "additionalWorkingDirectories", "integer"], ["isInitial", "initialList", "boolean"], ["skillCount", "skillCount", "integer"],
	["addedTypes", "addedAgentTypes", "integer"], ["removedTypes", "removedAgentTypes", "integer"], ["builtInTypes", "builtInAgentTypes", "integer"],
	["hasGitStatus", "includesGitStatus", "boolean"], ["instructionFiles", "instructionFiles2", "integer"], ["date", "promptDate"],
	["managedCommit", "managedCommits", "boolean"], ["managedPr", "managedPullRequests", "boolean"],
	["promptParts", "systemPromptFragments", "integer"], ["promptTools", "snapshotTools", "integer"], ["itemCount", "taskEntries", "integer"],
	["attachedLines", "attachmentLines", "integer"], ["attachedStartLine", "attachmentStartLine", "integer"], ["attachedTotalLines", "totalAttachmentLines", "integer"],
	["invokedSkills", "invokedSkillCount", "integer"], ["remainingTokens", "remainingTokensInReminder", "integer"]
]);
group("thinkingDrop", "thinkingBlockChanges", [
	["droppedBlocks", "droppedBlocks", "integer"], ["droppedTurns", "affectedTurns", "integer"],
	["sentThinkingBlocks", "sentThinkingBlocks", "integer"], ["sentThinkingTurns", "sentThinkingTurns", "integer"]
]);
group("permission", "permissionsAndMode", [
	["permissionMode", "permissionMode"], ["hookEvent", "hookEvent"], ["allowedToolCount", "toolPermissions", "integer"],
	["isSubAgent", "subagentMode", "boolean"], ["planExists", "planExists", "boolean"], ["bypass", "skipPermissionChecks", "boolean"],
	["autoModeConsentFlow", "autoModeAuthorization", "boolean"], ["bashFirst", "preferBash", "boolean"], ["steerOnly", "guidanceOnly", "boolean"]
]);
group("prompt", "inputAndResponses", [
	["promptIndex", "nativeQuestionNumber", "integer"], ["turnIndex", "nativeInteractionNumber", "integer"],
	["imageCount", "images", "integer"], ["documentCount", "documents", "integer"], ["textBlockCount", "textBlocks", "integer"],
	["turnCompanion", "additionalTurnContext", "boolean"],
	["questionCount", "questionsInReceipt", "integer"], ["answerCount", "answersInReceipt", "integer"]
]);
group("execution", "toolExecution", [
	["callId", "callId"], ["callEntity", "callActivityId"], ["assistant", "declaration"], ["offset", "startLine", "integer"], ["limit", "linesRequested", "integer"],
	["pattern", "searchPattern"], ["glob", "fileFilter"], ["status", "receiptStatus"], ["denialKind", "denialReason"],
	["interrupted", "interrupted", "boolean"], ["decision", "permissionDecision"], ["skill", "skillName"],
	["persistedOutputSize", "savedOutputBytes", "integer"], ["fileOperation", "reportedOperation"]
]);
group("background", "backgroundTasksAndNotifications", [
	["requestBackground", "requestedBackgroundExecution", "boolean"], ["backgroundTask", "backgroundLaunch", "boolean"],
	["backgroundTaskId", "backgroundLaunchId"], ["timedOutAfterMs", "waitBeforeBackgroundingMs", "number"],
	["taskType", "taskCategory"], ["taskId", "backgroundTaskId"], ["targetTaskId", "taskIdToStop"],
	["notificationStatus", "subsequentTaskStatus"], ["notificationEntity", "taskNotificationActivityId"]
]);
group("tasks", "taskDetails", [
	["taskItemId", "taskNumber"], ["taskSubject", "taskTitle"], ["requestedTaskStatus", "requestedTaskStatus"],
	["taskStatus", "taskStatus"], ["previousTaskStatus", "previousTaskStatus"], ["updatedFieldCount", "changedTaskFields", "integer"],
	["storedTaskCount", "tasksListed", "integer"]
]);
group("timing", "toolTiming", [
	["reportedDuration", "toolDuration", "number"], ["wallDuration", "callToReturn", "number"]
]);
group("read", "actualRead", [
	["readPath", "readPath"], ["readStartLine", "startLine", "integer"], ["readLineCount", "linesRead", "integer"],
	["totalLines", "totalFileLines", "integer"]
]);
group("matches", "searchResults", [
	["numFiles", "reportedFiles", "integer"], ["matchLines", "returnedLines", "integer"], ["totalMatchLines", "totalLines", "integer"],
	["totalMatches", "matches", "integer"], ["countIsComplete", "completeCount", "boolean"], ["truncated", "truncatedResults", "boolean"],
	["searchCount", "searchesReported", "integer"]
]);
group("web", "networkResponse", [["httpStatus", "httpStatus", "integer"], ["bytes", "responseBytes", "integer"]]);
group("delegation", "agentDispatch", [
	["agentType", "agentType"], ["description", "taskDescription"], ["agentId", "agentId"], ["parentAgentId", "parentAgent"],
	["spawnDepth", "dispatchDepth", "integer"], ["stoppedByUser", "stoppedByUser", "boolean"], ["totalToolUseCount", "toolCalls2", "integer"],
	["recipient", "recipient"], ["messageSummary", "messageSummary"], ["senderTaskId", "sendingTaskId"], ["handback", "returnedWork", "boolean"]
]);
group("files", "fileHistory", [
	["checkpoint", "checkpoint"], ["fileMessageId", "relatedMessage"], ["trackedCount", "trackedFiles", "integer"],
	["backupVersion", "backupVersion", "integer"], ["isSnapshotUpdate", "snapshotUpdate", "boolean"], ["patchRange", "changeScope"],
	["changedFileCount", "confirmedChangedFiles", "integer"], ["patchFileCount", "filesWithPatches", "integer"], ["diffUnavailable", "diffUnavailable", "boolean"]
]);
group("response", "modelResponse", [
	["messageId", "responseId"], ["stopReason", "stopReason"], ["usageStatus", "measurementSource"]
]);
group("turnEnd", "turnEndReason", [
	["turnEndReason", "endMarker"], ["observedEnd", "endTimestamp", "number"]
]);
group("compression", "compaction", [
	["trigger", "trigger"], ["before", "tokensBeforeCompaction", "integer"], ["after", "tokensAfterCompaction", "integer"], ["anchor", "summaryAnchor"],
	["headUuid", "retainedSegmentStart"], ["tailUuid", "retainedSegmentEnd"],
	["preservedCount", "explicitlyRetainedMessages", "integer"], ["referenceCount", "retainedReferences", "integer"]
]);
group("cost", "clientCosts", [
	["cost", "totalEstimateUsd", "number"], ["pricingIncomplete", "includesModelsWithUnknownPrices", "boolean"],
	["costStartTime", "costTrackingStart", "number"], ["totalDuration", "totalDurationMs", "number"],
	["totalAPIDuration", "totalApiDurationMs", "number"], ["totalAPIDurationWithoutRetries", "apiDurationWithoutRetriesMs", "number"],
	["totalToolDuration", "totalToolDurationMs", "number"], ["totalLinesAdded", "totalLinesAdded", "integer"],
	["totalLinesRemoved", "totalLinesDeleted", "integer"]
]);
group("retry", "requestRetry", [
	["retry", "retryNumber", "integer"], ["retries", "maximumRetries", "integer"], ["retryAfter", "retryDelayMs", "integer"]
]);
inspectors.push({ id: "usage", ...localized("title", "responseReadings"), type: "json", fields: ["samples"] });

export { fields, inspectors };
