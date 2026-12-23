import { getLocale } from "./i18n.ts";
import { w } from "./messages.ts";
import { CopyButton, format, Summary, time } from "./display.tsx";

// 只为已知字段补充含义，保留原始键用于核对和复制，插件可另行声明字段标题
export const activityFields = new Map([
	["endSourceType", "结束记录类型"], ["toolName", "工具名称"], ["sessionId", "会话 ID"], ["title", "会话标题"],
	["lastResponseState", "索引响应状态码"], ["responseStatus", "响应状态"], ["hasPendingEdits", "有待处理编辑"],
	["responseTimestamp", "响应记录时间"], ["timeSpentWaiting", "等待字段原值"], ["isSystemInitiated", "系统发起"],
	["previousValue", "变化前"], ["currentValue", "变化后"], ["mode", "交互模式"], ["delivery", "交付方式"],
	["questionCount", "问题数"], ["responseCount", "答复记录数"], ["allowSkip", "允许跳过"], ["isUsed", "已使用"],
	["buttonCount", "确认按钮数"], ["requestedRoundLimit", "请求轮次上限"], ["progressCount", "附加进度条数"],
	["matchedButton", "后续请求匹配的选项序号"],
	["workspaceEditCount", "工作区编辑条目数"], ["oldResourceCount", "含原资源的条目数"], ["newResourceCount", "含新资源的条目数"],
	["resolvedName", "自动模式选中的名称"], ["contextLengthBefore", "摘要前上下文长度"], ["numRoundsSinceLastSummarization", "距上次摘要的轮次读数"],
	["promptTokens", "输入 Token"], ["completionTokens", "累计输出 Token"], ["lastCallCompletionTokens", "末次输出 Token"],
	["inputTokens", "输入 Token"], ["outputTokens", "输出 Token"], ["cacheReadTokens", "缓存读取 Token"],
	["cachedTokens", "缓存 Token"], ["copilotCredits", "Copilot 用量"], ["numRounds", "涉及轮次"],
	["summarizationMode", "摘要方式"], ["previousModel", "原模型"], ["newModel", "新模型"], ["selectedModel", "所选模型"],
	["sessionWasActive", "恢复前处于活动状态"], ["continuePendingWork", "继续未完成工作"], ["decision", "权限决定"],
	["errorCode", "错误码"], ["confirmationLabel", "确认方式"], ["inputSource", "参数来源"], ["outputSource", "结果来源"],
	["truncated", "输出已截断"], ["complete", "卡片已结束"], ["startLine", "起始行"], ["endLine", "结束行"],
	["query", "搜索内容"], ["includePattern", "搜索范围"], ["isRegexp", "使用正则表达式"], ["resource", "资源"],
	["parameterSource", "参数补充来源"], ["responseIndex", "响应下标（从 0 开始）"], ["source", "来源"],
	["outcome", "结果"], ["error", "错误"], ["toolCallRoundId", "工具轮次标识"],
	["referenceStatus", "引用状态"], ["automaticallyAdded", "自动添加"], ["epoch", "操作序号"], ["currentEpoch", "当前游标"],
	["active", "当前生效"], ["review", "审阅状态码"], ["reviewStatus", "审阅状态"], ["isDeleted", "文件已删除"], ["newUri", "新资源地址"],
	["checkpointId", "检查点 ID"], ["undoStopId", "撤销边界 ID"], ["operation", "操作"], ["reason", "原因"],
	["commandUuid", "命令标识"], ["deliveryId", "交付标识"], ["agentName", "代理名称"], ["commandSummary", "命令摘要"],
	["permissionKind", "权限类型"], ["agentDisplayName", "代理显示名"], ["cancelled", "已取消"], ["parentToolCallId", "上级调用 ID"],
	["denied", "已拒绝"], ["hash", "内容哈希"], ["originalHash", "原始内容哈希"], ["currentHash", "当前内容哈希"],
	["originatingMessageId", "来源消息 ID"], ["availability", "引用完整性"], ["editGroups", "原始批次数（含空批次）"],
	["editCount", "实际修改条数"], ["done", "编辑组已结束"], ["isEdit", "编辑目标"], ["referenceName", "引用名称"],
	["isPasted", "粘贴输入"], ["materialKind", "材料类型"], ["resultError", "卡片错误标记"],
	["metadataPromptTokens", "元数据输入 Token"], ["metadataCompletionTokens", "元数据输出 Token"],
	["terminalCommandId", "终端命令 ID"], ["isBackground", "后台运行"], ["pastTenseMessage", "结束提示"], ["description", "说明"],
	["reportedDuration", "工具报告耗时"], ["wallDuration", "调用至返回"],
	["observedEnd", "观察到的结束时间"], ["turnEndReason", "结束依据"],
	["undoCheckpointId", "撤销检查点 ID"], ["nextCheckpointId", "后续检查点 ID"],
	["eventKind", "文件事件编号"], ["toolInputRetry", "工具输入重试次数"],
	["version", "版本"], ["producer", "记录来源"], ["copilotVersion", "Copilot 版本"], ["errorType", "错误类型"]
]);

// 结构化内容保留独立区块，预览组件依旧根据原始字段名判断格式
export const activityBlocks = new Map([
	["input", "输入"], ["arguments", "调用参数"], ["output", "输出"], ["command", "命令"], ["error", "错误"],
	["toolRequests", "模型提议的工具"], ["fileEdits", "工具报告的文件修改"], ["modelTotals", "各模型用量"],
	["usage", "用量"], ["timings", "请求计时"], ["promptTokenDetails", "输入用量明细"], ["modelUsage", "模型用量"],
	["confirmation", "确认记录"], ["range", "引用范围"], ["questions", "提问内容"], ["edits", "编辑内容"],
	["permissionRequest", "权限请求"], ["latestModelCall", "最近模型调用"], ["outputBuffer", "输出缓冲区"],
	["receipt", "工具回执"], ["stdout", "标准输出"], ["stderr", "标准错误"], ["context", "会话上下文"],
	["userEdited", "用户编辑的命令"], ["toolEdited", "工具编辑的命令"], ["forDisplay", "显示用命令"]
]);

/**
 * 将已知的 Unix 毫秒时间戳转换为本机日期和时刻，无法解析时保留原值
 * @param value 工作台记录的时间戳
 */
function localDate(value: unknown): string {
	if (typeof value !== "number" || value < 0 || !Number.isFinite(new Date(value).getTime())) return format(value);
	const date = new Date(value);
	const region = getLocale();
	const day = date.toLocaleDateString(region, { year: "numeric", month: "2-digit", day: "2-digit" });

	// 简体中文继续沿用旧版检查器的短横线分隔，时区始终取浏览器设置
	return (region === "zh-CN" ? day.replaceAll("/", "-") : day) + " " + time({ start: value });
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
	const text = date ? localDate(value) : milliseconds ? value.toLocaleString(getLocale(), { useGrouping: false, maximumFractionDigits: 3 }) + " ms" : typeof value === "boolean" ? value ? w("yes") : w("no") : raw;
	const exit = (name === "exitCode" || name === "exit_code") && /^-?\d+$/.test(raw);
	return <div className="pair"><dt title={name}>{label}</dt>
		<dd className="field-value mono">
			<span title={date || milliseconds ? raw : undefined} className={exit ? Number(value) === 0 ? "tok-ok" : "tok-bad" : undefined}>{text}</span>
			<CopyButton text={raw} label={w("copy") + name}/>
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
