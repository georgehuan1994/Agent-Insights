import { string } from "./catalog.js";

/** 上下文中可独立定位的内容，正文只来自当时写入日志的可见部分 */
export interface IContext {
	/** 用于分组的稳定名称 */
	title: string;

	/** 记录对会话的作用，缺少正文时说明原因 */
	explanation: string;

	/** 可以展示的历史正文，不使用当前文件或环境补写 */
	text?: string;

	/** 是否有内容因保护规则被省略 */
	masked?: boolean;

	/** 结构化内容或无正文记录的短提示 */
	preview?: string;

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
		title: "环境说明", text: parts.length ? text : undefined, masked: !!remainder || text.includes(hidden),
		explanation: parts.length ? "这条消息向模型提供当时的工作环境，仅展示可核实的环境字段" :
			"记录中没有可安全展示的环境字段，未读取当前环境",
		preview: parts.length ? parts.map(match => match[2]).join(" · ").slice(0, 200) : "无可见环境字段"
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
const instructions = new Map<string, [title: string, preview: string, explanation: string]>([
	["system", ["系统指令", "系统提供的行为规则", "为当前会话设定系统级要求"]],
	["model.base_instructions", ["模型基础指令", "模型的基本行为和回复规则", "为模型设定处理任务时遵循的基础规则"]],
	["generic.developer_instructions", ["开发者指令", "应用提供的任务要求", "由应用向模型补充任务要求和行为约束"]],
	["host_skills.instructions", ["宿主技能说明", "可用技能及使用方式", "说明宿主提供了哪些技能，以及何时、如何使用这些技能"]],
	["permissions.instructions", ["权限说明", "操作权限与审批限制", "说明允许执行的操作及需要审批的条件"]],
	["tools.deferred_namespaces", ["按需加载的工具", "可按需查找的工具分组", "告知模型可以按需查找哪些工具分组，此记录没有执行工具"]],
	["multi_agent.role_instructions", ["代理角色说明", "当前代理的职责与分工", "说明当前代理在协作中的身份、职责和分工"]],
	["multi_agent.mode_instructions", ["多代理协作模式", "任务委派和协作规则", "说明当前协作模式下如何委派任务以及与其他代理配合"]]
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
		return { title: "非指令上下文", explanation: "该内容块记录了附件或推理信息", preview: "内容受保护", masked: true };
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
		if (!content.trim()) return { title, explanation, preview: "未记录指令正文" };
		return { title, preview, explanation, text: content, masked: content.includes(hidden) };
	}
	if (!body) return { title: "非文本上下文", explanation: "此记录没有可读取的文本正文", preview: "未记录文本" };

	// 稳定标记优先于包装中的具体路径，不把指令误认作一轮新的用户提问
	if (role === "user") {
		if (/^<environment_context\b/i.test(body) || /(?:^|\.)environment_context$/.test(kind)) return environment(body);
		const agents = /^# AGENTS\.md instructions\b/i.test(body) || /(?:^|\.)agents_md$/.test(kind);
		if (agents || kind === "user.instructions" || /^<(?:user_instructions|INSTRUCTIONS)\b/i.test(body) || /(?:^|\.)(?:user_instructions|project_instructions)$/.test(kind)) {
			const content = visible(text);
			return {
				title: agents ? "AGENTS.md 项目指令" : "用户项目约定", text: content,
				preview: instructionPreview(content), masked: content.includes(hidden),
				explanation: "这是当时随请求提供的项目约定，正文取自该条历史记录"
			};
		}
		if (!kind || kind === "user.text") return;
	}
	if (role === "assistant") return;
	return { title: "未识别的上下文", explanation: "无法核实内容来源，未将其作为用户或助手发言", preview: "来源未识别", masked: true };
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
				title: "图片附件", preview: "内容受保护", masked: true, index,
				explanation: "用户消息中包含图片或图片标记，附件路径与内容受保护"
			});
			continue;
		}

		const context = contextBlock(role, kind, text);
		if (context) {
			if (Array.isArray(content) && content.length) context.index = index;
			if (!text && !context.masked && (!isText || payload.encrypted_content)) {
				context.masked = true;
				context.explanation = "该内容块没有可公开的文本，附件、加密内容和私有推理不予展示";
				context.preview = "内容受保护";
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
const toolPurposes = new Map<string, string>([
	["functions", "执行代码和调用工具"],
	["functions.exec", "运行 JavaScript 代码并调用工具"],
	["functions.wait", "等待代码继续运行并读取新输出"],
	["functions.request_user_input_async", "向用户提问并收集选择"],
	["functions.send_message_to_user_async", "向用户发送进度或提醒"],
	["functions.list_agent_models", "列出可供子代理使用的模型"],
	["functions.exec_command", "在终端执行命令"],
	["functions.write_stdin", "向运行中的终端进程发送输入或读取输出"],
	["functions.apply_patch", "按补丁修改文件"],
	["functions.view_image", "查看本地图片"],
	["clock", "管理计时与等待"],
	["clock.sleep", "暂停指定时长"],
	["clock.curr_time", "读取当前时间"],
	["collaboration", "管理子代理并协调任务"],
	["collaboration.spawn_agent", "创建子代理并分派任务"],
	["collaboration.followup_task", "向已有代理追加任务"],
	["collaboration.send_message", "向指定代理发送消息"],
	["collaboration.list_agents", "列出当前任务的代理"],
	["collaboration.wait_agent", "等待代理的消息或完成通知"],
	["collaboration.interrupt_agent", "中断代理当前任务"],
	["mcp__cua_repl", "通过交互式脚本操作应用和浏览器"],
	["mcp__cua_repl.js", "运行界面操作脚本"],
	["mcp__cua_repl.js_reset", "重置界面操作脚本的运行环境"]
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
	return purpose ? { name, purpose } : { name };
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
	return {
		title: dynamic ? "动态工具更新" : "附加工具声明",
		explanation: (dynamic ? "记录后续步骤可用的动态工具清单" : "向模型声明附加工具，不代表已调用或执行") +
			(names ? names.length === count ? "" : "，部分条目未提供可识别的名称" : "，清单缺失或格式未识别，数量未知"),
		preview: names ? [count + " 项", ...names.slice(0, 4)].join(" · ").slice(0, 200) : "数量未知",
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
	const title = sourceType === "turn_context" ? "上下文配置" : sourceType === "thread_settings_applied" ? "线程设置生效" : "配置更新";
	const preview = [model, cwd, approval, sandbox, effort].filter(Boolean).join(" · ");
	return {
		title, preview: preview.slice(0, 200) || "无可见配置字段",
		explanation: "记录" + (sourceType === "turn_context" ? "本轮采用的模型和运行环境" : "当前线程的运行设置") +
			(preview ? "" : "，此条未提供可识别的公开配置"),
		fields: { model, cwd, approval, sandbox, effort }
	};
}
