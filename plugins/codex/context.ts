import { type translations, localized } from "./translations.js";
import { string } from "./catalog.js";
import type { ILocalizedMessage } from "@agent-insights/sdk";

/** 本插件声明的上下文及工具用途消息 */
type TKey = keyof typeof translations;

/** 上下文中可独立定位的内容，正文只来自当时写入日志的可见部分 */
export interface IContext {
	/** 用于分组的稳定名称 */
	title: string;

	/** 标题对应的消息，原生标题不声明 */
	titleMessage?: ILocalizedMessage;

	/** 记录对会话的作用，缺少正文时说明原因 */
	explanation: string;

	/** 说明对应的消息键 */
	explanationKey?: string;

	/** 嵌套说明保留局部词典键，随工作台语言重新求值 */
	explanationArgs?: ILocalizedMessage["args"];

	/** 可以展示的历史正文，不使用当前文件或环境补写 */
	text?: string;

	/** 是否有内容因保护规则被省略 */
	masked?: boolean;

	/** 结构化内容或无正文记录的短提示 */
	preview?: string;

	/** 固定预览对应的消息键，原生片段不声明 */
	previewKey?: string;

	/** 由多条结构化变化合成的摘要，语言切换时复用原始读数 */
	previewMessages?: ILocalizedMessage[];

	/** 已从当前记录核实的结构化属性 */
	fields?: Record<string, unknown>;

	/** 内容块在原始数组中的位置，从 0 开始，非数组时省略 */
	index?: number;
}

/** 同一原始消息中的对话正文和附带上下文 */
interface IMessageParts {
	/** 仅包含可见的发言文本 */
	body: string;

	/** 是否有明确的用户文本来源标记 */
	human: boolean;

	/** 是否出现用户图片或其包装，配对前还需核对附件是否相同 */
	image: boolean;

	/** 各上下文块，按原始顺序排列 */
	contexts: IContext[];
}

// 在保留正文的同时标明其中被省略的敏感片段
const hidden = "〔内容已遮盖〕";
const credential = /(?:api[-_]?key|password|authorization|cookie|token|secret|credentials?|private[-_]?key|encrypted_content|base_instructions|developer_instructions|thinking|reasoning_content|raw_content|signature|env(?:ironment)?)(?:["'])?\s*[:=]|(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{12,}|data:[\w.+/-]+;base64,|<\|(?:im_start|channel)\|>|"role"\s*:\s*"(?:system|developer)"/i;

/**
 * 保留可见正文和换行，避免从混合消息中截取出未遮盖的敏感片段
 * @param text 来自已核实角色或来源的文本
 */
export function visible(text: string): string {
	// 多行的受保护区段须整体替换，缺少结束标签时保守地遮盖至末尾
	const body = text.replace(/<(system(?:-reminder)?|developer(?:_instructions)?|permissions(?: instructions)?|env(?:ironment)?(?:_variables)?|thinking|reasoning|attachment|input_image)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, hidden)
		.replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, hidden);

	// 跨行的赋值或嵌套配置没有可靠的结束位置，不能只删除字段名而留下下一行的值
	if (/(?:api[-_]?key|password|authorization|cookie|token|secret|credentials?|private[-_]?key|encrypted_content|base_instructions|developer_instructions|env(?:ironment)?)["']?\s*[:=][ \t]*(?:[\r\n{|>[\x60]|["'][^\r\n"']*(?:\r?\n|$)|[^\r\n]*\\\r?\n)/i.test(body)) return hidden;

	// 项目指令可能混入凭据、命令行环境变量或序列化的配置，按行保留其余说明
	return body.replace(/[^\r\n]+/g, line => {
		const plain = line.replaceAll('\\"', '"');
		return credential.test(plain) || /(?:^|\s)(?:export\s+|set\s+|\$env:)?[A-Z_][A-Z0-9_]*\s*=/.test(plain) ? hidden : line;
	});
}

/**
 * 将环境或配置信息限定为已知的可展示字段
 * @param value 原始状态或设置对象
 * @param depth 当前环境对象的嵌套层数，根对象为 0
 */
function stateFields(value: unknown, depth = 0): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return result;

	// 不遍历未知对象，尤其不能展开环境变量表、凭据、指令或工具描述
	for (const [name, field] of Object.entries(value)) {
		if (/^(cwd|shell|current_date|timezone|os|platform|model|effort|approval_policy|sandbox_mode|network_access|workspace_root|working_directory)$/.test(name)) {
			if (typeof field === "string") result[name] = visible(field);
			else if (typeof field === "boolean" || field === null) result[name] = field;
		} else if (depth < 2 && /^(environment_context|execution_environment|workspace|settings|context)$/.test(name)) {
			const nested = stateFields(field, depth + 1);
			if (Object.keys(nested).length) result[name] = nested;
		}
	}
	return result;
}

/**
 * 从环境说明中保留有明确边界的可见字段，未知字段不按普通文本回放
 * @param body 用户角色中附带的环境说明
 */
function environment(body: string): IContext {
	// 先移除整段私密内容，避免把变量表里碰巧同名的字段当作工作目录
	const safe = visible(body);
	const fields = /<(cwd|shell|current_date|timezone|os|platform|workspace_root|working_directory)>([^<>]*)<\/\1>/gi;
	const parts = Array.from(safe.matchAll(fields));
	const remainder = safe.replace(fields, "").replace(/<\/?environment_context\s*>/gi, "").trim();
	const text = remainder ? parts.map(match => match[0]).join("\n") : safe;
	return {
		...localized("title", "environmentDetails"), text: parts.length ? text : undefined, masked: !!remainder || text.includes(hidden),
		...localized("explanation", parts.length ? "workingEnvironmentSuppliedToTheModel" :
			"noSafeEnvironmentFieldsToDisplay"),
		...(parts.length ? { preview: parts.map(match => match[2]).join(" · ").slice(0, 200) } : localized("preview", "noVisibleEnvironmentFields"))
	};
}

/**
 * 从已保护的项目约定提取第一条可读说明，保留标题和标签以外的普通 Markdown
 * @param text 已按完整文本遮盖私密字段的项目正文
 */
function instructionPreview(text: string): string {
	// 只去除 Codex 添加的固定标题行和外层指令标签，不把路径或标签当作第一句
	const content = text.trim().replace(/^# AGENTS\.md instructions[^\r\n]*(?:\r?\n|$)/i, "")
		.trim().replace(/^<(?:user_instructions|INSTRUCTIONS)\b[^>]*>/i, "")
		.replace(/<\/(?:user_instructions|INSTRUCTIONS)>\s*$/i, "").trim();
	const first = content.split(/\r?\n/).find(line => line.trim() && line.trim() !== hidden)?.trim();
	if (!first) return content.includes(hidden) ? hidden : "未记录指令正文";
	return first.length > 160 ? first.slice(0, 159) + "…" : first;
}

// 列表按来源概括用途，指令中的工具和代理声明不代表实际发生了调用
const instructions = new Map<string, [title: TKey, preview: TKey, explanation: TKey]>([
	["system", ["systemInstructions", "systemBehaviorRules", "systemRequirementsForTheCurrentSession"]],
	["model.base_instructions", ["baseModelInstructions", "modelBehaviorAndResponseRules", "baseRulesTheModelFollowsWhen"]],
	["generic.developer_instructions", ["developerInstructions", "applicationRequirements", "taskRequirementsAndConstraintsSuppliedBy"]],
	["host_skills.instructions", ["hostSkills", "availableSkillsAndUsage", "skillsProvidedByTheHostIncluding"]],
	["permissions.instructions", ["permissions", "allowedActionsAndApprovalRequirements", "actionsPermittedAndConditionsRequiringApproval"]],
	["tools.deferred_namespaces", ["onDemandTools", "discoverableToolGroups", "toolGroupsTheModelCanLook"]],
	["multi_agent.role_instructions", ["agentRole", "currentAgentResponsibilities", "theCurrentAgentSRoleAnd"]],
	["multi_agent.mode_instructions", ["multiAgentMode", "delegationAndCoordinationRules", "howToDelegateTasksAndCoordinate"]]
]);

/**
 * 识别对话之外的来源，即使角色为用户也要排除自动注入的内容
 * @param role 消息角色
 * @param kind 和当前内容块对齐的来源标记，如 `environments.environment_context`
 * @param text 当前块的明文内容，非文本块为空
 * @returns 可公开的上下文，普通发言返回空值
 */
function contextBlock(role: string, kind: string, text: string): IContext | undefined {
	// 附件和推理块可能与指令共用消息角色，不能按角色将其文本当作指令
	if (/(?:reasoning|thinking|attachment|input_image)/i.test(kind)) {
		return { ...localized("title", "otherContext"), ...localized("explanation", "thisBlockRecordsAnAttachmentOr"), ...localized("preview", "protectedContent"), masked: true };
	}

	// 同一条消息中的来源标记优先，旧版日志再按包装和角色识别
	const body = text.trimStart();
	let instruction = instructions.get(kind);
	if (!instruction) {
		if (/permission/i.test(kind) || /^<permissions instructions\b/i.test(body)) instruction = instructions.get("permissions.instructions");
		else if (/base_instructions/i.test(kind)) instruction = instructions.get("model.base_instructions");
		else if (role === "system" || /system/i.test(kind) || /^<system(?:-reminder)?\b/i.test(body)) instruction = instructions.get("system");
		else if (role === "developer" || /developer/i.test(kind) || /^<developer(?:_instructions)?\b/i.test(body)) instruction = instructions.get("generic.developer_instructions");
	}
	if (instruction) {
		const [title, preview, explanation] = instruction;

		// 仅剥离包住整个指令块的协议标签，正文中的凭据和嵌套私密区段仍按原规则处理
		const wrapped = body.match(/^<(system(?:-reminder)?|developer(?:_instructions)?|permissions(?: instructions)?)\b[^>]*>([\s\S]*?)<\/\1\s*>\s*$/i);
		const content = visible(wrapped?.[2] ?? text);
		if (!content.trim()) return { ...localized("title", title), ...localized("explanation", explanation), ...localized("preview", "noInstructionTextRecorded") };
		return { ...localized("title", title), ...localized("preview", preview), ...localized("explanation", explanation), text: content, masked: content.includes(hidden) };
	}
	if (!body) return { ...localized("title", "nonTextContext"), ...localized("explanation", "noReadableTextInThisRecord"), ...localized("preview", "noTextRecorded") };

	// 稳定标记优先于包装中的具体路径，不把指令误认作一轮新的用户提问
	if (role === "user") {
		if (/^<environment_context\b/i.test(body) || /(?:^|\.)environment_context$/.test(kind)) return environment(body);
		const agents = /^# AGENTS\.md instructions\b/i.test(body) || /(?:^|\.)agents_md$/.test(kind);
		if (agents || kind === "user.instructions" || /^<(?:user_instructions|INSTRUCTIONS)\b/i.test(body) || /(?:^|\.)(?:user_instructions|project_instructions)$/.test(kind)) {
			const content = visible(text);
			return {
				...localized("title", agents ? "agentsMdInstructions" : "userProjectConventions"), text: content,
				preview: instructionPreview(content), masked: content.includes(hidden),
				...localized("explanation", "projectConventionsProvidedWithTheOriginal")
			};
		}
		if (!kind || kind === "user.text") return;
	}
	if (role === "assistant") return;
	return { ...localized("title", "unknownContext"), ...localized("explanation", "unverifiedSourceExcludedFromUserAnd"), ...localized("preview", "unknownSource"), masked: true };
}

/**
 * 逐块拆分可见发言与上下文，不将附件、系统指令或私有推理并入发言
 * @param payload 模型消息或已完成的消息条目
 * @param role 从消息角色或完成条目类型取得的身份
 */
export function messageParts(payload: any, role: string): IMessageParts {
	const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
	const content = payload.content;
	const blocks = Array.isArray(content) && content.length ? content : [{ type: "text", text: content }];
	const contexts: IContext[] = [];
	const body: string[] = [];
	let human = false;
	let image = false;
	for (const [index, block] of blocks.entries()) {
		// 来源数组有缺口时只允许已识别的包装，不将缺失标记当作旧版普通消息
		const kind = kinds == null ? "" : (Array.isArray(kinds) && string(kinds[index])) || "unknown";
		const isText = /^(input_text|output_text|text)$/i.test(block?.type);
		const text = isText ? string(block.text) ?? "" : "";

		// 图片包装也可能标为用户文本，路径只参与原始记录的内存比对，残缺标签同样不能回放
		const wrapper = /^\s*<\/?image(?:\s|>|$)/i.test(text);
		if (role === "user" && (wrapper || kind === "user.image" || /^(?:local_image|input_image|image)$/i.test(block?.type))) {
			image = true;
			if (wrapper && (blocks[index - 1]?.type === "input_image" || blocks[index + 1]?.type === "input_image")) continue;
			contexts.push({
				...localized("title", "imageAttachment"), ...localized("preview", "protectedContent"), masked: true, index,
				...localized("explanation", "anImageOrImageMarkerAppears")
			});
			continue;
		}

		const context = contextBlock(role, kind, text);
		if (context) {
			if (Array.isArray(content) && content.length) context.index = index;
			if (!text && !context.masked && (!isText || payload.encrypted_content)) {
				context.masked = true;
				Object.assign(context, localized("explanation", "noPublicTextInThisBlock"));
				Object.assign(context, localized("preview", "protectedContent"));
			}

			// 未知来源也可能包含伪装成标记的凭据，和工具名一样只保留通过校验的值
			if (/^[\w.-]{1,100}$/.test(kind) && visible(kind) !== hidden) context.fields = { contentKind: kind };
			contexts.push(context);
		} else {
			if (kind === "user.text" && role === "user") human = true;
			body.push(text);
		}
	}
	return { body: body.join("\n"), human, image, contexts };
}

/** 工具声明中的可见名称和本地提供的用途说明 */
interface IToolSummary {
	/** 原生工具名，名称无法识别或含敏感信息时省略 */
	name?: string;

	/** 经名称核实的中文用途，未知工具不补写 */
	purpose?: string;
}

/** 顶层声明可以是单个工具，也可以是包含一组工具的命名空间 */
interface IToolGroup extends IToolSummary {
	/** 按原始顺序排列的子工具，空数组表示已知为空，缺省表示未记录子清单 */
	tools?: IToolSummary[];
}

// 仅使用已核实的名称对应的本地说明，同名工具在不同命名空间内可以有不同用途
const toolPurposes = new Map<string, TKey>([
	["functions", "runCodeAndTools"],
	["functions.exec", "runJavascriptAndInvokeTools"],
	["functions.wait", "waitForCodeAndReadNew"],
	["functions.request_user_input_async", "askTheUserAQuestionAnd"],
	["functions.send_message_to_user_async", "sendAProgressUpdateOrReminder"],
	["functions.list_agent_models", "listModelsAvailableToSubagents"],
	["functions.exec_command", "runATerminalCommand"],
	["functions.write_stdin", "sendInputToARunningTerminal"],
	["functions.apply_patch", "editFilesUsingAPatch"],
	["functions.view_image", "viewALocalImage"],
	["clock", "manageTimeAndWaiting"],
	["clock.sleep", "pauseForASpecifiedDuration"],
	["clock.curr_time", "readCurrentTime"],
	["collaboration", "manageSubagentsAndCoordinateTasks"],
	["collaboration.spawn_agent", "createASubagentAndAssignA"],
	["collaboration.followup_task", "addATaskToAnExisting"],
	["collaboration.send_message", "sendAMessageToAnotherAgent"],
	["collaboration.list_agents", "listAgentsForThisTask"],
	["collaboration.wait_agent", "waitForAnAgentMessageOr"],
	["collaboration.interrupt_agent", "interruptAnAgentSCurrentTask"],
	["mcp__cua_repl", "controlAppsAndBrowsersWithAn"],
	["mcp__cua_repl.js", "runAnInterfaceAutomationScript"],
	["mcp__cua_repl.js_reset", "resetTheInterfaceAutomationRuntime"]
]);

/**
 * 从单项声明提取经校验的名称，只在名称与所属分组均明确时说明用途
 * @param declaration 原始工具声明，可能使用直接名称或嵌套的函数名称
 * @param namespace 所属命名空间，顶层省略，空字符串表示所属分组名称未识别
 */
function toolSummary(declaration: unknown, namespace?: string): IToolSummary {
	if (!declaration || typeof declaration !== "object") return {};
	const nested = "function" in declaration ? declaration.function : undefined;
	const name = ("name" in declaration && string(declaration.name)) ||
		(nested && typeof nested === "object" && "name" in nested && string(nested.name));
	if (typeof name !== "string" || !/^[\w.:-]{1,200}$/.test(name) || visible(name) === hidden) return {};

	// 名称之外的描述、参数、示例和执行指令均不进入投影
	const purpose = toolPurposes.get(namespace === undefined ? name : namespace + "." + name);
	return purpose ? { name, ...localized("purpose", purpose) } : { name };
}

/**
 * 按声明中的层级提取命名空间及其直接子工具，保留无法识别的条目位置
 * @param declaration 顶层工具或命名空间
 */
function toolGroup(declaration: unknown): IToolGroup {
	const group: IToolGroup = toolSummary(declaration);
	if (declaration && typeof declaration === "object" && "tools" in declaration && Array.isArray(declaration.tools)) {
		group.tools = declaration.tools.map(item => toolSummary(item, group.name ?? ""));
	}
	return group;
}

/**
 * 提取工具清单的声明数量和明确提供的名称，不展开描述或参数定义
 * @param tools 记录中的工具清单，空数组表示已知为零项
 * @param dynamic 是否为动态工具清单更新
 */
export function toolContext(tools: unknown, dynamic: boolean): IContext {
	// 延续顶层条目数的口径，不能将命名空间中的工具再次计入
	const list = Array.isArray(tools) ? tools.map(toolGroup) : undefined;
	const names = list?.flatMap(item => item.name ? [item.name] : []);
	const count = list?.length;
	const summary = dynamic ? "dynamicToolsAvailableToSubsequentSteps" : "additionalToolsDeclaredToTheModel";
	return {
		...localized("title", dynamic ? "dynamicToolUpdate" : "additionalToolDeclarations"),
		explanationKey: names ? names.length === count ? summary : "partialTools" : "unknownTools",
		explanationArgs: names && names.length === count ? undefined : { summary: { key: summary } },
		explanation: (dynamic ? "记录后续步骤可用的动态工具清单" : "向模型声明附加工具，不代表已调用或执行") +
			(names ? names.length === count ? "" : "，部分条目未提供可识别的名称" : "，清单缺失或格式未识别，数量未知"),
		...(names ? { preview: names.slice(0, 4).join(" · ").slice(0, 200) } : localized("preview", "unknownCount")),
		fields: { toolCount: count, tools: names, toolGroups: list }
	};
}

/**
 * 提取配置中经核实的模型和运行限制
 * @param payload 轮次配置或线程设置
 * @param sourceType 原始记录类别，如 `turn_context`
 */
export function settingsContext(payload: any, sourceType: string): IContext {
	// 线程快照使用独立的设置对象，配置更新仅采集推理强度，不保留推理内容
	const settings = sourceType === "thread_settings_applied" ? payload.thread_settings ?? payload : payload;
	const values = stateFields(settings);
	const model = values.model, cwd = values.cwd, approval = values.approval_policy;
	const sandbox = string(settings.sandbox_policy?.type) ?? values.sandbox_mode;
	const effort = values.effort ?? string(settings.reasoning_effort) ?? string(settings.reasoning?.effort);
	const title = sourceType === "turn_context" ? "contextSettings" : sourceType === "thread_settings_applied" ? "threadSettingsApplied" : "settingsUpdate";
	const preview = [model, cwd, approval, sandbox, effort].filter(Boolean).join(" · ");
	const summary = sourceType === "turn_context" ? "turnConfiguration" : "threadConfiguration";
	return {
		...localized("title", title), ...(preview ? { preview: preview.slice(0, 200) } : localized("preview", "noVisibleSettings")),
		explanationKey: preview ? summary : "missingConfiguration", explanationArgs: preview ? undefined : { summary: { key: summary } },
		explanation: "记录" + (sourceType === "turn_context" ? "本轮采用的模型和运行环境" : "当前线程的运行设置") +
			(preview ? "" : "，此条未提供可识别的公开配置"),
		fields: { model, cwd, approval, sandbox, effort }
	};
}
