import type { IEntity, ILocalizedMessage } from "@agent-insights/sdk";
import { phrase } from "./translations.js";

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
const tools = new Map([
	["view", "查看文件或目录"], ["read_file", "读取文件"], ["readfile", "读取文件"], ["copilot_readfile", "读取文件"],
	["grep", "搜索文本"], ["grep_search", "搜索文本"], ["glob", "查找文件"], ["file_search", "查找文件"],
	["edit", "编辑文件"], ["edit_file", "编辑文件"], ["replace_string_in_file", "替换文件内容"],
	["apply_patch", "应用补丁"], ["create", "创建文件"]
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
	a.displayName = item.kind === "command" ? "执行命令" : tools.get(name) ?? "调用工具";
	a.preview = preview(item.kind === "command" ? a.command ?? item.title : a.toolName ?? item.title, search, a.path);
	if (typeof a.exitCode === "number") messages.push(phrase("commandExit", { code: String(a.exitCode) }));
	if (changes.length) messages.push(phrase("fileChanges", { count: changes.length }));
	if (messages.length) item.previewMessages = messages;
	a.explanation = item.kind === "command" ? "命令取自工具调用，非零退出码表示命令失败" :
		"SDK 记录了工具执行请求，结果根据同一执行者和调用标识核对";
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
			a.explanation = "记录会话创建时的写入来源、模型选择与工作目录";
			break;
		case "session.resume": {
			const active = a.sessionWasActive === true || a.continuePendingWork === true;
			a.preview = preview(active ? "延续已有工作" : "冷恢复", a.selectedModel);
			a.explanation = active ? "继续跟踪恢复前尚未完成的轮次和调用" : "重新建立执行上下文，恢复前缺少结束记录的调用结果未知";
			break;
		}
		case "session.title_changed":
			a.explanation = "记录此次保存的会话标题，目录可能显示其他时刻的标题";
			a.preview = preview(a.title);
			break;
		case "session.model_change":
			a.track = "model";
			a.preview = a.previousModel && a.newModel ? preview(a.previousModel + " → " + a.newModel) : preview(a.newModel, a.selectedModel);
			a.explanation = "记录会话模型选择的变化，具体轮次以该轮报告的模型为准";
			break;
		case "user.message":
			if (a.delivery === "steering") a.displayName = "用户补充";
			a.explanation = a.delivery === "steering" ? "用户在当前任务中补充的要求，沿用已有轮次" : "用户提交给 Copilot 的可见消息";
			break;
		case "assistant.turn_start":
			a.displayName = "助手轮次";
			a.preview = preview(a.model, a.turnId ? "轮次 " + a.turnId : undefined);
			a.explanation = a.endSourceType ? "同一执行者的轮次起止已配对，轮次结束不代表每个工具都成功" : "只记录到轮次开始，未确认结束时间";
			break;
		case "assistant.turn_end":
			a.explanation = "未能配对同一执行者的轮次开始，仅保留结束记录";
			a.preview = preview(a.turnId);
			break;
		case "assistant.message":
		case "assistant.usage": {
			const usage = a.sourceType === "assistant.usage";
			const requests = Array.isArray(a.toolRequests) ? a.toolRequests : [];
			a.explanation = usage ? "模型接口报告的用量，同一 API 调用的分块读数按标识去重" :
				"助手消息中的输出量属于回放上下文，与接口用量分开统计";
			if (requests.length) a.explanation += "。工具提议只表示模型发出请求，执行情况需核对工具记录";
			if (!item.text) a.preview = preview(a.model, ...requests.slice(0, 3).map(request => request.name),
				requests.length ? requests.length + " 项提议" : undefined,
				a.inputTokens !== undefined ? "输入 " + a.inputTokens : undefined,
				a.outputTokens !== undefined ? "输出 " + a.outputTokens : undefined,
				a.cacheReadTokens !== undefined ? "缓存命中 " + a.cacheReadTokens : undefined);
			break;
		}
		case "session.error":
		case "abort":
			a.explanation = a.sourceType === "abort" ? "记录响应中止及已报告的原因" : "记录会话错误及其来源消息";
			a.preview = preview(a.errorType, item.text);
			break;
		case "permission.requested":
		case "permission.completed": {
			const result = item.outcome === "success" ? "已批准" : item.outcome === "denied" ? "已拒绝" :
				item.outcome === "cancelled" ? "已取消" : item.outcome === "pending" ? "等待决定" : "决定未知";
			a.displayName = item.type === "span" ? "权限请求" : "权限结果";
			a.preview = preview(a.permissionKind, result, a.commandSummary);
			a.explanation = "权限决定仅说明是否允许操作，实际执行结果由工具记录确认";
			break;
		}
		case "subagent.started":
		case "subagent.completed":
		case "subagent.failed":
			a.displayName = item.type === "span" ? "派发子代理" : "子代理结果";
			a.preview = preview(a.agentDisplayName ?? a.agentName ?? a.agentId, a.model, item.text);
			a.explanation = "子代理按派发调用标识核对结束记录，父代理标识用于区分嵌套任务";
			break;
		case "tool.execution_start":
			tool(item);
			break;
		case "tool.execution_complete":
			a.preview = preview(a.toolCallId);
			if (typeof a.exitCode === "number") item.previewMessages = [phrase("commandExit", { code: String(a.exitCode) })];
			a.explanation = "记录工具返回的结果";
			break;
	}

	// 孤立的完成事件是一个时点，不能将其解释为完整区间
	if (item.type === "event" && ["tool", "permission", "agent"].includes(item.kind)) {
		a.explanation += "。没有唯一的开始记录，无法确认耗时";
	}
	if (item.evidence.some(ref => ref.masked)) a.masked = true;
}
