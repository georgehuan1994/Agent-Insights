import type { IEntity, IField, IInspector } from "@agent-insights/sdk";
import { phrase, phrases, tally } from "./translations.js";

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

const operations = new Map([
	["enqueue", ["输入入队", "客户端将输入加入等待队列，尚不能确认发送时间"]],
	["dequeue", ["输入出队", "客户端从等待队列取出输入，是否进入对话需核对后续消息"]],
	["remove", ["从队列移除", "客户端移除了队列中的输入，仅凭移除记录无法确认是否交付"]]
]);
const queueReasons = new Map([["absorbed_mid_turn", "本轮吸收"], ["cleared_on_cancel", "取消时清空"]]);

/**
 * 区分队列操作并保留不明确的原值，不把移除解释为发送或取消
 * @param operation 队列操作，如 `enqueue`
 * @param reason 来源记录的操作原因，如 `absorbed_mid_turn`
 */
export function queueActivity(operation?: string, reason?: string) {
	const known = operation ? operations.get(operation) : undefined;
	return {
		displayName: known?.[0] ?? "输入队列操作",
		explanation: known?.[1] ?? "记录了一次队列变化，具体用途尚未确认",
		preview: preview(known ? undefined : operation, reason && (queueReasons.get(reason) ?? reason))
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
		return { displayName: "排队任务通知", explanation: "后台任务通过队列交付通知，其中的读数不重复计入会话用量",
			previewMessages: phrases(tally("toolCalls", notificationTools), tally("notificationTokens", notificationTokens)),
			facts: { notificationTokens, notificationTools, notificationDuration } };
	}
	if (attachment.origin?.kind === "peer") {
		// 交回消息只表示代理发起交接，不据此判断后台任务已经结束
		const handback = flag(attachment.origin.handback);
		const senderTaskId = taskKey(attachment.origin.senderTaskId);
		return { displayName: handback ? "子代理交回消息" : "排队同伴消息", track: "agent",
			explanation: handback ? "子代理通过队列交回工作，任务状态仍以回执或通知为准" : "同伴发来的协作消息经队列交付，沿用当前轮次",
			facts: { handback, senderTaskId } };
	}
	if (attachment.origin?.kind === "coordinator") {
		return { displayName: "协调者消息", track: "agent", explanation: "协调者向执行流补充内部消息，沿用当前轮次" };
	}
	return { displayName: "排队输入附件", explanation: "此附件未确认为人工补充，仅列出来源和类别" };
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
	return { displayName: "后台任务状态", explanation: "记录后台任务在此刻报告的状态，不代表当前轮次已经结束",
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
			return { displayName: environmentChanges ? "运行环境更新" : "运行环境", explanation: "客户端记录了工作区环境，目录和环境正文不展示",
				preview: platform, previewMessages: phrases(isGitRepo === undefined ? undefined : phrase(isGitRepo ? "gitRepository" : "outsideGit"),
					tally("environmentChangeCount", environmentChanges)),
				facts: { platform, isGitRepo, environmentChanges, isWorktree: flag(snapshot?.isWorktree), extraDirectoryCount: size(snapshot?.additionalWorkingDirectories) } };
		}
		case "model": {
			// 兼容客户端配置的其他模型及上下文长度后缀，不把附件说明或自定义别名作为型号
			const id = string(attachment.identity?.modelId);
			const model = id && /^(?:claude-[\w.-]{1,80}|gpt-\d[\w.-]{0,64}|deepseek-v\d[\w.-]{0,64})(?:\[\d{1,4}[km]\])?$/i.test(id)
				&& toolInput(id) !== hidden ? id : undefined;
			return { displayName: "模型信息", explanation: "记录会话上下文中的模型说明，实际响应模型以各次调用为准",
				preview: model, facts: { model } };
		}
		case "agent_listing_delta": {
			const addedTypes = size(attachment.addedTypes);
			const removedTypes = size(attachment.removedTypes);
			return { displayName: "代理清单更新", explanation: "列出可用代理类型的变化，是否实际派发需核对代理调用",
				previewMessages: phrases(tally("addedTypes", addedTypes), tally("removedTypes", removedTypes)),
				facts: { addedTypes, removedTypes, builtInTypes: size(attachment.builtInTypes), isInitial: flag(attachment.isInitial) } };
		}
		case "skill_listing": {
			const skillCount = count(attachment.skillCount) ?? size(attachment.names);
			return { displayName: "技能清单", explanation: "说明当前可用的技能数量，不能据此判断哪些技能已经使用",
				previewMessages: phrases(tally("skillTotal", skillCount)), facts: { skillCount, isInitial: flag(attachment.isInitial) } };
		}
		case "total_tokens_reminder": {
			// 仅识别完整协议行，剩余数独立于模型回执中的消耗量，不从其他提醒文字中抽取数字
			const match = /^<total_tokens>(\d+) tokens left<\/total_tokens>$/.exec(string(attachment.text) ?? "");
			const remainingTokens = match ? count(Number(match[1])) : undefined;
			return { displayName: "Token 用量提醒", explanation: "客户端报告的剩余 Token 仅供对照，不计入模型用量",
				previewMessages: phrases(tally("tokenBalance", remainingTokens)), facts: { remainingTokens } };
		}
		case "instructions": {
			const instructionFiles = size(attachment.files);
			const changed = flag(attachment.changed);
			return { displayName: changed ? "指令文件更新" : "指令文件", explanation: "记录附加到上下文的指令文件数量，文件路径和指令内容不展示",
				previewMessages: phrases(tally("fileCount", instructionFiles)), facts: { instructionFiles, changed } };
		}
		case "session_context": {
			const hasGitStatus = attachment.context?.gitStatus != null ? true : undefined;
			return { displayName: "会话上下文", explanation: "客户端补充的会话背景，不展开工作区状态正文",
				previewMessages: hasGitStatus ? [phrase("includesGitStatus")] : undefined, facts: { hasGitStatus } };
		}
		case "date": {
			const raw = string(attachment.date);
			const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
			const changed = flag(attachment.changed);
			return { displayName: changed ? "日期更新" : "日期提示", explanation: "客户端向模型提供的日期，不能代替活动的时间戳", preview: date, facts: { date, changed } };
		}
		case "remote_session_change": {
			const managedCommit = flag(attachment.managedCommit);
			const managedPr = flag(attachment.managedPr);
			return { displayName: "远程会话设置", explanation: "记录远程会话的提交和拉取请求管理设置，不能据此确认发生了提交",
				previewMessages: phrases(managedCommit === undefined ? undefined : phrase(managedCommit ? "managedCommits" : "unmanagedCommits"),
					managedPr === undefined ? undefined : phrase(managedPr ? "managedPullRequests" : "unmanagedPullRequests")), facts: { managedCommit, managedPr } };
		}
		case "prompt_snapshot": {
			const promptParts = size(attachment.systemPrompt);
			const promptTools = size(attachment.tools);
			return { displayName: "提示词快照", explanation: "仅统计系统提示的组成部分，不展示内部指令",
				previewMessages: phrases(tally("fragments", promptParts), tally("tools", promptTools)), facts: { promptParts, promptTools } };
		}
		case "task_reminder": {
			const itemCount = count(attachment.itemCount) ?? size(attachment.content);
			return { displayName: "任务提醒", explanation: "本次提醒中包含的任务条目数，任务正文不展示",
				previewMessages: phrases(tally("taskCount", itemCount)), facts: { itemCount } };
		}
		case "queued_command":
			return queuedAttachment(attachment);
		case "task_status":
			return taskStatus(attachment);
		case "command_permissions": {
			const allowedToolCount = size(attachment.allowedTools);
			return { displayName: "命令权限配置", explanation: "客户端附加的工具许可范围，不能据此确认具体调用已获授权",
				previewMessages: phrases(tally("permissions", allowedToolCount)), facts: { allowedToolCount } };
		}
		case "hook_permission_decision": {
			const callId = string(attachment.toolUseID);
			const hookEvent = attachment.hookEvent === "PermissionRequest" ? "PermissionRequest" : undefined;
			const decision = ["allow", "deny", "ask"].includes(attachment.decision) ? string(attachment.decision) : undefined;
			return { displayName: "权限钩子决定", explanation: "钩子对授权请求给出处理意见，工具执行结果以对应回执为准",
				previewMessages: decision ? [phrase(decision === "deny" ? "deny" : decision === "allow" ? "allow" : "askForConfirmation")] : undefined,
				facts: { hookEvent, callId, decision } };
		}
		case "plan_mode":
		case "plan_mode_exit": {
			const exit = attachment.type === "plan_mode_exit";
			const planExists = flag(attachment.planExists);
			const isSubAgent = flag(attachment.isSubAgent);
			return { displayName: exit ? "退出计划模式" : "计划模式提示", explanation: exit
				? "客户端记录了计划模式结束，后续执行情况需另行核实" : "为当前工作提供计划模式提示，重复提示不代表多次进入该模式",
				previewMessages: phrases(isSubAgent === undefined ? undefined : phrase(isSubAgent ? "subagent" : "mainSession"),
					planExists === undefined ? undefined : phrase(planExists ? "planExists" : "noPlanYet")), facts: { planExists, isSubAgent } };
		}
		case "auto_mode": {
			const bypass = flag(attachment.bypass);
			const autoModeConsentFlow = flag(attachment.autoModeConsentFlow);
			return { displayName: "自动模式设置", explanation: "记录自动模式下的配置，无法据此确认具体权限选择",
				previewMessages: bypass === undefined ? undefined : [phrase(bypass ? "skipPermissionChecks" : "keepPermissionChecks")],
				facts: { bypass, autoModeConsentFlow, bashFirst: flag(attachment.bashFirst), steerOnly: flag(attachment.steerOnly) } };
		}
		case "read_truncation_notice":
			return { displayName: "读取截断提示", explanation: "客户端提示读取内容已截断，工具回执可能只包含部分内容",
				facts: { callId: string(attachment.toolUseID) } };
		case "thinking_drop": {
			// 丢弃记录中的哈希、首尾块和客户端请求都可能携带内部信息，只公开显式计数
			const droppedBlocks = count(attachment.newlyDropped?.blockCount);
			const droppedTurns = count(attachment.newlyDropped?.turnCount);
			return { displayName: "思考块丢弃提示", explanation: "客户端报告本次丢弃的思考块数量与涉及的轮次，不展示思考内容或指纹",
				previewMessages: phrases(tally("droppedBlockCount", droppedBlocks), tally("affectedTurnCount", droppedTurns)),
				facts: { droppedBlocks, droppedTurns, sentThinkingBlocks: count(attachment.thinkingBlocksSent),
					sentThinkingTurns: count(attachment.thinkingTurnsSent) } };
		}
		case "plan_file_reference":
			return { displayName: "计划文件引用", explanation: "上下文引用了一份计划文件，省略计划正文与文件位置" };
		case "compact_file_reference":
			return { displayName: "压缩后文件引用", explanation: "上下文压缩后保留的文件引用，不额外计为一次读取" };
		case "file": {
			const attachedLines = count(attachment.content?.file?.numLines);
			const attachedStartLine = count(attachment.content?.file?.startLine);
			const attachedTotalLines = count(attachment.content?.file?.totalLines);
			return { displayName: "文件附件", explanation: "客户端为上下文补充文件内容，仅记录行号和行数，不生成文件版本",
				previewMessages: phrases(attachedStartLine && attachedStartLine > 1 ? phrase("readStart", { start: attachedStartLine }) : undefined,
					tally("lineCount", attachedLines)), facts: { attachedLines, attachedStartLine, attachedTotalLines } };
		}
		case "edited_text_file":
			return { displayName: "文件变化提示", explanation: "客户端提供了文本文件的变化提示，不根据片段推断完整文件版本" };
		case "nested_memory": {
			const memoryDiffers = flag(attachment.content?.contentDiffersFromDisk);
			return { displayName: "目录记忆", explanation: "为当前工作目录加载的补充上下文，省略路径与正文",
				previewMessages: phrases(attachment.content?.type === "Project" ? phrase("projectMemory") : undefined, memoryDiffers ? phrase("differsFromDisk") : undefined),
				facts: { memoryDiffers } };
		}
		case "invoked_skills": {
			const invokedSkills = size(attachment.skills);
			return { displayName: "已调用技能", explanation: "客户端记录的已调用技能清单，不据此重复计算工具调用",
				previewMessages: phrases(tally("skillTotal", invokedSkills)), facts: { invokedSkills } };
		}
		case "silent_turn_reminder":
			return { displayName: "静默轮次提示", explanation: "客户端为未发言的轮次补充提示，不记为新的用户输入" };
		default: {
			// 部分工具提示具有独立的附件类型，只保留其显式关联的调用和原始类型
			const callId = string(attachment?.toolUseID);
			if (callId && typeof attachment.banner === "string") {
				return { displayName: "工具提示", explanation: "客户端为这次工具调用附加了提示，省略提示正文", facts: { callId } };
			}
			return { displayName: "会话附件", explanation: "此附件的具体用途尚未确认，仅列出来源和类别" };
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
		return { displayName: "创建清单任务", taskSubject, preview: taskSubject,
			explanation: "请求向任务清单添加条目，新任务的编号以回执为准" };
	}

	// 清单编号与后台任务标识分开显示，防止把计划条目当作已启动的子代理
	const taskItemId = taskKey(input?.taskId);
	const item = taskItemId ? "#" + taskItemId : undefined;
	if (name === "TaskGet") {
		return { displayName: "查看清单任务", taskItemId, preview: item, explanation: "请求查看所选任务的说明、状态和依赖关系" };
	}
	const requestedTaskStatus = string(input?.status);
	const status = requestedTaskStatus && taskStates.get(requestedTaskStatus);
	const changes = phrases(status ? phrase(status.request) : undefined,
		!taskSubject && string(input?.description) ? phrase("updateDescription") : undefined,
		string(input?.activeForm) ? phrase("updateProgressText") : undefined,
		size(input?.addBlockedBy) ? phrase("addPrerequisite") : undefined, size(input?.addBlocks) ? phrase("addDependentTask") : undefined);
	return { displayName: "更新清单任务", taskItemId, taskSubject, requestedTaskStatus,
		preview: preview(item, taskSubject), previewMessages: changes, explanation: "请求修改任务状态、内容或依赖关系，是否生效以回执为准" };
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
			return { displayName: "读取文件", explanation: "请求参数限定读取范围，实际读取的行数以工具回执为准",
				path, offset, limit, preview: path,
				previewMessages: phrases(offset === undefined ? undefined : phrase("readStart", { start: offset }), tally("readLimit", limit)) };
		}
		case "Grep":
		case "Glob": {
			const pattern = string(input?.pattern);
			const directory = string(input?.path);
			const glob = string(input?.glob);
			return { displayName: name === "Grep" ? "搜索内容" : "查找文件", explanation: name === "Grep"
				? "按搜索表达式在指定范围内查找文本" : "按路径模式查找文件",
				pattern, path: directory, glob, preview: preview(pattern, directory, glob) };
		}
		case "WebSearch":
		case "WebFetch": {
			const search = name === "WebSearch";
			return { displayName: search ? "搜索网页" : "读取网页", explanation: search ? "向网络搜索服务提交查询" : "按网址请求网页内容",
				preview: string(search ? input?.query : input?.url) };
		}
		case "Edit":
		case "MultiEdit":
		case "Write":
			return { displayName: name === "Write" ? "写入文件" : name === "MultiEdit" ? "批量编辑文件" : "编辑文件",
				path, preview: path, explanation: "记录请求修改的文件，实际变化以工具回执和文件版本为准" };
		case "Bash": {
			const command = string(input?.command);
			const requestBackground = flag(input?.run_in_background);
			return { displayName: "执行命令", track: "command", command, requestBackground,
				preview: command ?? string(input?.description), previewMessages: requestBackground ? [phrase("requestedBackgroundExecution")] : undefined,
				explanation: "记录提交给终端的命令，退出码和输出取自匹配的工具回执" };
		}
		case "Skill": {
			const skill = string(input?.skill);
			return { displayName: "调用技能", skill, preview: skill, explanation: "请求调用指定技能，执行结果以对应工具回执为准" };
		}
		case "TaskList":
			return { displayName: "查看任务清单", explanation: "请求列出当前任务清单中的条目，清单条目不代表后台进程" };
		case "TaskCreate":
		case "TaskGet":
		case "TaskUpdate":
			return taskActivity(name, input);
		case "ListAgents":
			return { displayName: "查看代理列表", track: "agent", explanation: "查询代理列表，不会因此创建新的子代理" };
		case "SendMessage": {
			// 没有明确接收方或摘要时不回退到消息正文，也不按显示名猜测派发关系
			const recipient = string(input?.recipient) ?? string(input?.to);
			const messageSummary = string(input?.summary);
			return { displayName: "发送协作消息", track: "agent", recipient, messageSummary,
				preview: preview(recipient, messageSummary), explanation: "请求向协作方发送消息，工具返回不代表接收方已处理" };
		}
		case "SubagentHandback":
			return { displayName: "子代理交回工作", track: "agent", explanation: "子代理请求将工作交回上级，最终状态以执行流和通知为准" };
		case "AskUserQuestion": {
			const questions = size(input?.questions);
			return { displayName: "询问用户", explanation: "向用户请求补充信息，调用至返回的跨度可能包含等待答复的时间",
				previewMessages: phrases(tally("askedQuestions", questions)) };
		}
		case "EnterPlanMode":
			return { displayName: "请求进入计划模式", explanation: "请求切换到计划模式，是否成功以工具回执为准" };
		case "ExitPlanMode":
			return { displayName: "请求确认计划", explanation: "提交计划并请求退出计划模式，调用状态只说明本次请求的处理结果" };
		case "TaskStop": {
			const targetTaskId = taskKey(input?.task_id);
			return { displayName: "请求停止任务", targetTaskId, preview: targetTaskId, explanation: "请求停止后台任务，是否停止需核对对应回执" };
		}
		case "Agent":
		case "Task": {
			const agentType = string(input?.subagent_type);
			const description = string(input?.description);
			const requestBackground = flag(input?.run_in_background);
			return { displayName: "派发子代理", track: "agent", agentType, description, requestBackground,
				preview: preview(agentType, description), previewMessages: requestBackground ? [phrase("requestedBackgroundExecution")] : undefined,
				explanation: "请求子代理执行任务，后台启动回执只说明任务已经启动" };
		}
		default:
			return { displayName: "工具调用", path, command: string(input?.command), explanation: "记录模型请求的工具和参数，执行状态以可匹配的回执为准" };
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
			attributes: { ...attributes, displayName: custom ? "自定义会话标题" : "自动生成会话标题",
				preview: title, explanation: "记录当时的会话标题，当前目录标题可能已经变化" } };
	}
	if (type === "last-prompt") {
		// 仅保留可核对的分支末端标识，不展示最近输入的副本
		const leaf = string(row.leafUuid);
		const leafUuid = leaf && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(leaf) ? leaf : undefined;
		return { facts: { ...facts, leafUuid }, attributes: { ...attributes, displayName: "最近提示记录", leafUuid,
			explanation: "客户端保存了最近的提示信息，未将其作为新提问", masked: true } };
	}
	if (type === "atis-latch") {
		// 当前样本只有空标记，不推断内部字符串的业务含义
		return { facts, attributes: { ...attributes, displayName: "客户端内部标记",
			explanation: "客户端保存的 ATIS 标记，具体用途未确认，不计为用户输入或工具执行" } };
	}
	if (type === "mode") {
		const sessionMode = ["normal", "plan", "auto"].includes(row.mode) ? string(row.mode) : undefined;
		return { facts: { ...facts, mode: sessionMode }, attributes: { ...attributes, displayName: "会话模式", sessionMode,
			preview: sessionMode === "normal" ? "普通模式" : sessionMode === "plan" ? "计划模式" : sessionMode === "auto" ? "自动模式" : undefined,
			explanation: "客户端保存的会话模式，重复记录同一模式不表示发生了切换" } };
	}
	if (type === "system" && subtype === "informational") {
		const level = ["info", "warning", "error"].includes(row.level) ? string(row.level) : undefined;
		const isMeta = flag(row.isMeta);
		return { facts: { ...facts, level, isMeta }, attributes: { ...attributes, displayName: "系统提示", level, isMeta, masked: true,
			preview: level === "warning" ? "警告" : level === "error" ? "错误" : level === "info" ? "信息" : undefined,
			explanation: "客户端记录的提示级别不代表对应工具或整轮执行的最终结果，省略提示正文" } };
	}
	if (type === "progress") {
		const progressType = string(row.data?.type);
		const callId = string(row.toolUseID);
		return { facts: { ...facts, data: { type: progressType }, toolUseID: callId },
			attributes: { ...attributes, displayName: "执行进度", progressType, callId,
				preview: progressType, explanation: "记录执行中的进度信息，不能据此确认任务完成" } };
	}
	if (/permission/i.test(sourceType)) {
		const decision = string(row.decision);
		return { facts: { ...facts, decision }, attributes: { ...attributes, displayName: "权限记录",
			explanation: "记录权限相关事件，授权结果与工具执行结果分别判定", decision, preview: decision } };
	}

	// 未识别的记录保留原名和定位信息
	return { facts, attributes: { ...attributes, explanation: "此记录的具体用途尚未确认，仅保留原始类型和可核对的标识" } };
}

// 详情字段和分组共用一份定义，避免字段名与插件声明不一致
const fields: IField[] = [
	{ id: "model", type: "string", title: "模型", searchable: true },
	{ id: "path", type: "string", title: "文件路径", searchable: true },
	{ id: "samples", type: "string", title: "用量采样" }
];
const inspectors: IInspector[] = [];

/**
 * 注册同组的标量字段和对应的属性面板
 * @param id 面板标识
 * @param title 面板名称
 * @param items 依次给出属性键、中文名和可选类型，缺省为字符串
 */
function group(id: string, title: string, items: [string, string, IField["type"]?][]) {
	for (const [id, title, type = "string"] of items) fields.push({ id, title, type });
	inspectors.push({ id, title, type: "properties", fields: items.map(([key]) => key) });
}

group("origin", "记录来源", [
	["sessionId", "会话标识"], ["recordType", "记录类型"], ["uuid", "记录标识"], ["parentUuid", "前驱标识"],
	["origin", "来源"], ["attachmentType", "附件类型"], ["progressType", "进度类型"], ["isMeta", "元消息", "boolean"],
	["leafUuid", "分支末端标识"], ["level", "提示级别"], ["sessionMode", "会话模式"]
]);
group("queue", "输入队列", [
	["operation", "原始操作"], ["reason", "操作原因"], ["commandUuid", "命令标识"], ["deliveryId", "交付标识"], ["humanTurn", "人工轮次", "boolean"],
	["notificationTokens", "任务通知 Token", "integer"], ["notificationTools", "通知中的工具调用次数", "integer"],
	["notificationDuration", "通知中的任务耗时（毫秒）", "integer"]
]);
group("attachment", "附件信息", [
	["platform", "运行平台"], ["isGitRepo", "Git 仓库", "boolean"], ["isWorktree", "工作树", "boolean"],
	["environmentChanges", "环境变化数", "integer"], ["changed", "标记为已更新", "boolean"], ["memoryDiffers", "记忆与磁盘内容不同", "boolean"],
	["extraDirectoryCount", "附加工作目录数", "integer"], ["isInitial", "初始清单", "boolean"], ["skillCount", "技能数", "integer"],
	["addedTypes", "新增代理类型数", "integer"], ["removedTypes", "移除代理类型数", "integer"], ["builtInTypes", "内置代理类型数", "integer"],
	["hasGitStatus", "包含 Git 状态", "boolean"], ["instructionFiles", "指令文件数", "integer"], ["date", "提示日期"],
	["managedCommit", "托管提交", "boolean"], ["managedPr", "托管拉取请求", "boolean"],
	["promptParts", "系统提示片段数", "integer"], ["promptTools", "快照工具数", "integer"], ["itemCount", "任务条目数", "integer"],
	["attachedLines", "附件行数", "integer"], ["attachedStartLine", "附件起始行", "integer"], ["attachedTotalLines", "附件文件总行数", "integer"],
	["invokedSkills", "已调用技能数", "integer"], ["remainingTokens", "提醒中的剩余 Token", "integer"]
]);
group("thinkingDrop", "思考块变动", [
	["droppedBlocks", "本次丢弃块数", "integer"], ["droppedTurns", "本次涉及轮数", "integer"],
	["sentThinkingBlocks", "已发送思考块数", "integer"], ["sentThinkingTurns", "已发送思考轮数", "integer"]
]);
group("permission", "权限与模式", [
	["permissionMode", "权限模式"], ["hookEvent", "钩子事件"], ["allowedToolCount", "工具许可数", "integer"],
	["isSubAgent", "子代理模式", "boolean"], ["planExists", "已有计划", "boolean"], ["bypass", "跳过权限检查", "boolean"],
	["autoModeConsentFlow", "自动模式授权流程", "boolean"], ["bashFirst", "优先使用 Bash", "boolean"], ["steerOnly", "仅引导", "boolean"]
]);
group("prompt", "输入位置与答复", [
	["promptIndex", "原生提问序号", "integer"], ["turnIndex", "原生交互序号", "integer"],
	["imageCount", "图片数", "integer"], ["documentCount", "文档数", "integer"], ["textBlockCount", "正文段数", "integer"],
	["turnCompanion", "轮次补充上下文", "boolean"],
	["questionCount", "回执问题数", "integer"], ["answerCount", "回执答复数", "integer"]
]);
group("execution", "工具执行", [
	["callId", "调用标识"], ["callEntity", "调用活动标识"], ["assistant", "声明记录"], ["offset", "起始行", "integer"], ["limit", "请求行数", "integer"],
	["pattern", "搜索表达式"], ["glob", "文件筛选"], ["status", "回执状态"], ["denialKind", "拒绝原因"],
	["interrupted", "执行中断", "boolean"], ["decision", "权限决定"], ["skill", "技能名称"],
	["persistedOutputSize", "已保存输出字节数", "integer"], ["fileOperation", "回执操作"]
]);
group("background", "后台任务与通知", [
	["requestBackground", "请求后台运行", "boolean"], ["backgroundTask", "后台启动", "boolean"],
	["backgroundTaskId", "后台启动标识"], ["timedOutAfterMs", "转为后台前的等待时间（毫秒）", "number"],
	["taskType", "任务类别"], ["taskId", "后台任务标识"], ["targetTaskId", "请求停止的任务标识"],
	["notificationStatus", "后续任务状态"], ["notificationEntity", "后续任务通知活动标识"]
]);
group("tasks", "任务信息", [
	["taskItemId", "清单任务编号"], ["taskSubject", "任务标题"], ["requestedTaskStatus", "请求设置的任务状态"],
	["taskStatus", "任务状态"], ["previousTaskStatus", "变更前的任务状态"], ["updatedFieldCount", "任务变更字段数", "integer"],
	["storedTaskCount", "任务清单条目数", "integer"]
]);
group("timing", "工具计时", [
	["reportedDuration", "工具报告耗时", "number"], ["wallDuration", "调用至返回", "number"]
]);
group("read", "实际读取", [
	["readPath", "读取路径"], ["readStartLine", "起始行", "integer"], ["readLineCount", "读取行数", "integer"],
	["totalLines", "文件总行数", "integer"]
]);
group("matches", "搜索结果", [
	["numFiles", "回执文件数", "integer"], ["matchLines", "返回行数", "integer"], ["totalMatchLines", "总行数", "integer"],
	["totalMatches", "匹配项数", "integer"], ["countIsComplete", "计数完整", "boolean"], ["truncated", "结果已截断", "boolean"],
	["searchCount", "回执搜索次数", "integer"]
]);
group("web", "网络响应", [["httpStatus", "HTTP 状态码", "integer"], ["bytes", "响应字节数", "integer"]]);
group("delegation", "代理派发", [
	["agentType", "代理类型"], ["description", "任务说明"], ["agentId", "代理标识"], ["parentAgentId", "上级代理"],
	["spawnDepth", "派发深度", "integer"], ["stoppedByUser", "用户停止", "boolean"], ["totalToolUseCount", "工具调用次数", "integer"],
	["recipient", "消息接收方"], ["messageSummary", "消息摘要"], ["senderTaskId", "发送方任务标识"], ["handback", "交回工作", "boolean"]
]);
group("files", "文件历史", [
	["checkpoint", "检查点"], ["fileMessageId", "关联消息"], ["trackedCount", "跟踪文件数", "integer"],
	["backupVersion", "备份版本", "integer"], ["isSnapshotUpdate", "快照更新", "boolean"], ["patchRange", "修改范围"],
	["changedFileCount", "明确变更文件数", "integer"], ["patchFileCount", "含补丁文件数", "integer"], ["diffUnavailable", "差异不可用", "boolean"]
]);
group("response", "模型响应", [
	["messageId", "响应标识"], ["stopReason", "停止原因"], ["usageStatus", "计量依据"]
]);
group("turnEnd", "轮次结束依据", [
	["turnEndReason", "结束标记"], ["observedEnd", "结束记录时刻", "number"]
]);
group("compression", "压缩信息", [
	["trigger", "触发方式"], ["before", "压缩前 Token", "integer"], ["after", "压缩后 Token", "integer"], ["anchor", "摘要锚点"],
	["headUuid", "保留段开头"], ["tailUuid", "保留段末尾"],
	["preservedCount", "显式保留消息数", "integer"], ["referenceCount", "保留段引用总数", "integer"]
]);
group("cost", "客户端费用", [
	["cost", "累计估算（美元）", "number"], ["pricingIncomplete", "含定价未知的模型", "boolean"],
	["costStartTime", "费用统计起点", "number"], ["totalDuration", "累计耗时（毫秒）", "number"],
	["totalAPIDuration", "累计 API 耗时（毫秒）", "number"], ["totalAPIDurationWithoutRetries", "累计 API 耗时（不含重试，毫秒）", "number"],
	["totalToolDuration", "累计工具耗时（毫秒）", "number"], ["totalLinesAdded", "累计新增行数", "integer"],
	["totalLinesRemoved", "累计删除行数", "integer"]
]);
group("retry", "请求重试", [
	["retry", "重试序号", "integer"], ["retries", "最大重试次数", "integer"], ["retryAfter", "重试延迟（毫秒）", "integer"]
]);
inspectors.push({ id: "usage", title: "响应读数", type: "json", fields: ["samples"] });

export { fields, inspectors };
