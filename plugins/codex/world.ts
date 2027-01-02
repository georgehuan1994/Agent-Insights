import { translations, localized } from "./translations.js";
import type { IMessageRef } from "@agent-insights/sdk";
import { visible, type IContext } from "./context.js";

/** 状态对象，键来自日志，只有已识别的路径可用于结构化差异比较 */
type TState = Record<string, unknown>;

/** 保留原生字段名或静态词典键的状态标签 */
type TLabel = string | Pick<IFact, "label" | "labelKey" | "labelArgs">;

/**
 * 固定索引文本和显式词典键共存，工具名等动态值直接使用原文
 * @param key 状态标签在插件词典中的局部键
 */
function field(key: keyof typeof translations) {
	return { label: translations[key].zh, labelKey: key };
}

/**
 * 命令会话编号是原生标识，按字符串传递以保留前导零和长编号
 * @param id 已通过格式核验的会话编号，如 `00101`
 */
function commandSession(id: string) {
	return { label: translations.sessionNumber.zh.replace("{id}", id), labelKey: "sessionNumber", labelArgs: { id } };
}

/** 允许展示和比较的一项状态 */
interface IFact {
	/** 界面显示的字段名 */
	label: string;

	/** 生成的字段标签对应的消息键，原生工具名省略 */
	labelKey?: string;

	/** 字段标签的动态参数，编号不参与本地化的数值格式化 */
	labelArgs?: IMessageRef["args"];

	/** 经过筛选的标量或定长摘要 */
	value: string | number | boolean;

	/** 生成的单位和状态保留原始参数，不根据索引文本反查 */
	valueMessage?: IMessageRef;

	/** 同一摘要可能对应不同正文，仅在内存中核对是否变化 */
	original?: unknown;
}

/** 一条状态记录中的单项变化 */
interface IDelta {
	/** 对应的协议路径，如 `command_sessions.sessions.1234` */
	path: string;

	/** 字段的简短含义 */
	label: string;

	/** 生成的字段标签对应的消息键，原生工具名省略 */
	labelKey?: string;

	/** 变化详情沿用字段标签的原始动态参数 */
	labelArgs?: IMessageRef["args"];

	/** 变更类型，record 表示只有本次记录、没有可靠的前值 */
	action: "add" | "remove" | "change" | "record" | "snapshot";

	/** 变更前的可见值，缺少基线或新增时省略 */
	before?: IFact["value"];

	/** 变更后的可见值，删除时省略 */
	after?: IFact["value"];

	/** 变更前的生成值，原生状态和路径不声明 */
	beforeMessage?: IMessageRef;

	/** 变更后的生成值，原生状态和路径不声明 */
	afterMessage?: IMessageRef;
}

/** 可在旧版平铺状态和嵌套运行配置中直接读取的字段 */
const settings = new Map<string, TLabel>([
	["cwd", field("workingDirectory")], ["shell", "Shell"], ["current_date", field("date")], ["timezone", field("timeZone")],
	["os", field("operatingSystem")], ["platform", field("platform")], ["model", field("model")], ["effort", field("reasoningEffort")],
	["approval_policy", field("approvalPolicy")], ["sandbox_mode", field("sandboxMode")], ["network_access", field("networkAccess")],
	["working_directory", field("workingDirectory")], ["workspace_root", field("workspaceRoots")]
]);

/**
 * 判断字段是否为可继续应用合并补丁的对象
 * @param value 当前层级的状态
 */
function object(value: unknown): value is TState {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 按合并补丁语义复制涉及的对象层级，保留没有提及的同级属性
 * @param previous 同线程此前恢复的字段
 * @param patch 本次状态更新
 * @param depth 当前对象深度，超过展示路径限制的深层内容不展开
 */
function merge(previous: unknown, patch: TState, depth = 0): TState {
	const next: TState = Object.assign(Object.create(null), object(previous) ? previous : {});
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete next[key];
		else if (object(value) && depth < 8) next[key] = merge(next[key], value, depth + 1);
		else next[key] = value;
	}
	return next;
}

/**
 * 只识别工具名和命名空间，禁止把声明摘要、参数定义或伪装成名称的凭据放入路径
 * @param name 声明表中的原始键
 */
function toolName(name: string) {
	return /^[a-z_][\w.-]{0,149}$/i.test(name) && visible(name) === name;
}

/**
 * 取出两种工具表，快照按组计数，更新按工具名对照
 * @param state 快照或补丁
 */
function tools(state: TState) {
	return [
		["tools", field("onDemandToolGroups"), state.tools],
		["top_level_tools.tools", field("registeredToolsAndNamespaces"), object(state.top_level_tools) ? state.top_level_tools.tools : undefined]
	] as const;
}

/**
 * 将状态投影为简短字段，长文本只在状态表中记录摘要
 * @param state 快照、局部更新或已恢复的状态
 * @param patch 仅比较本次补丁点名的工具，省略时以快照方式计数
 */
function facts(state: TState, patch?: TState) {
	const result = new Map<string, IFact>();

	/**
	 * 从白名单路径取出值，空补丁保留删除语义
	 * @param path 已核实的字段路径
	 * @param label 用户可读的名称
	 * @param value 候选标量
	 * @param original 用于识别摘要相同但实际内容不同的原值
	 * @param valueMessage 仅生成的计数和状态需要消息引用
	 */
	function put(path: string, label: TLabel, value: unknown, original?: unknown, valueMessage?: IMessageRef) {
		if (typeof value === "string" && value && value.length <= 1024 && !/[\r\n<>]/.test(value)) {
			result.set(path, { ...(typeof label === "string" ? { label } : label), value: visible(value), original, ...(valueMessage && { valueMessage }) });
		} else if (typeof value === "number" || typeof value === "boolean") result.set(path, { ...(typeof label === "string" ? { label } : label), value, original });
	}

	/**
	 * 兼容旧版运行配置，禁止将未知键或环境变量表转成展示字段
	 * @param source 一层运行配置
	 * @param prefix 当前位置的路径前缀，非空时包含末尾的点
	 * @param depth 旧版运行配置的嵌套深度
	 */
	function config(source: TState, prefix = "", depth = 0) {
		for (const [key, value] of Object.entries(source)) {
			const label = settings.get(key);
			if (label) put(prefix + key, label, value);
			else if (depth < 2 && /^(environment_context|execution_environment|workspace|settings|context)$/.test(key) && object(value)) {
				config(value, prefix + key + ".", depth + 1);
			}
		}
	}
	config(state);

	// 启动快照中的模型对象混有指令，模式和模型标识单独取值
	if (object(state.model)) put("model.model", field("model"), state.model.model);
	if (object(state.collaboration_mode)) {
		put("collaboration_mode.mode", field("collaborationMode"), state.collaboration_mode.mode);
		put("collaboration_mode.model", field("collaborationModel"), state.collaboration_mode.model);
	}
	if (object(state.multi_agent_mode)) put("multi_agent_mode.mode", field("multiAgentMode2"), state.multi_agent_mode.mode);
	if (object(state.realtime)) put("realtime.active", field("liveSession"), state.realtime.active);
	if (object(state.permissions) && Array.isArray(state.permissions.approved_command_prefixes)) {
		const count = state.permissions.approved_command_prefixes.length;
		put("permissions.approved_command_prefixes", field("approvedCommandPrefixes"), count + " 条", undefined, { key: "prefixTotal", args: { count } });
	}
	for (const [key, label] of [["host_skills", field("hostSkills2")], ["cloud_skills", field("cloudSkills")], ["skills", field("localSkills")]] as const) {
		const skills = state[key];
		if (object(skills) && object(skills.entries)) {
			const count = Object.keys(skills.entries).length;
			put(key + ".entries", label, count + " 项", undefined, { key: "toolCount", args: { count } });
		}
	}
	for (const [path, label, table] of tools(state)) {
		if (!object(table)) continue;
		const touched = patch && tools(patch).find(([key]) => key === path)?.[2];
		if (!object(touched)) {
			const count = Object.keys(table).length;
			put(path, label, count + (path === "tools" ? " 组" : " 项"), undefined, { key: path === "tools" ? "groupTotal" : "toolCount", args: { count } });
			continue;
		}

		// 补丁中值为 null 的工具表示请求删除，不能误统计为新登记的工具
		for (const name of Object.keys(touched)) {
			if (toolName(name) && typeof table[name] === "string") put(path + "." + name, name, "已登记", table[name], { key: "registered" });
		}
	}

	// 前后值只显示长度，原文用于判断等长变更，避免把旧提示带入本次记录
	const hint = state.multi_agent_usage_hint;
	if (typeof hint === "string" && (!patch || "multi_agent_usage_hint" in patch)) {
		put("multi_agent_usage_hint", field("multiAgentGuidance"), hint.length.toLocaleString("en-US") + " 字符", hint, { key: "characterTotal", args: { count: hint.length } });
	}

	// 变化摘要只列来源和长度，本次写入的项目约定正文可在对应证据中查看
	if (object(state.agents_md)) {
		const { text, directory } = state.agents_md;
		if (typeof text === "string") put("agents_md.text", "AGENTS.md", text.length.toLocaleString("en-US") + " 字符", text, { key: "characterTotal", args: { count: text.length } });
		put("agents_md.directory", field("projectInstructionDirectories"), directory);
	}
	if (object(state.environments)) {
		const { environments, filesystem, subagents } = state.environments;
		if (object(environments) && object(environments.local)) {
			config(environments.local, "environments.environments.local.");
			put("environments.environments.local.status", field("localEnvironment"), environments.local.status);
		}
		if (typeof filesystem === "string") {
			const access = /<file_system\s+type="([a-z_-]{1,40})"/i.exec(filesystem)?.[1];
			const roots = filesystem.match(/<root>/gi)?.length;
			const summary = [access, roots && translations.workspaceRootCount.zh.replace("{count}", String(roots))].filter(Boolean).join(" · ");
			const count = roots ? { key: "workspaceRootCount", args: { count: roots } } : undefined;
			const message = access && count ? { key: "fileSystemSummary", args: { access, roots: count } }
				: count ?? (access ? undefined : { key: "recorded" });
			put("environments.filesystem", field("fileSystem"), summary || translations.recorded.zh, filesystem, message);
		}
		if (typeof subagents === "string") {
			const names = Array.from(subagents.matchAll(/<agent\s+name="(\/[\w/-]{1,120})"/g), m => m[1]!);
			put("environments.subagents", field("subagents"), names.length ? names.slice(0, 6).join(" · ") : translations.recorded.zh,
				subagents, names.length ? undefined : { key: "recorded" });
		}
	}
	if (object(state.additional_context) && "codex_apps_open_page" in state.additional_context) {
		put("additional_context.codex_apps_open_page", field("pageContext"), "已附加页面", state.additional_context.codex_apps_open_page, { key: "attachedPage" });
	}

	// 命令会话局部更新通常仅含 status 或 in_use，未出现的字段不推断默认值
	const commands = state.command_sessions;
	if (object(commands)) {
		if (object(commands.sessions)) for (const [id, session] of Object.entries(commands.sessions)) {
			if (!/^\d{1,18}$/.test(id) || !object(session)) continue;
			const status = typeof session.status === "string" && /^[A-Za-z_]{1,40}$/.test(session.status) ? session.status : undefined;
			const key = typeof session.in_use === "boolean" ? session.in_use ? "busy" : "idle" : undefined;
			const use = key && translations[key].zh;
			const state = key && { key };
			put("command_sessions.sessions." + id, commandSession(id), [status, use].filter(Boolean).join(" · "), undefined,
				status && state ? { key: "sessionStatus", args: { status, use: state } } : state);
		}
		put("command_sessions.omitted", field("omittedCommandSessions"), commands.omitted);
		put("command_sessions.polling_unavailable", field("pollingUnavailable"), commands.polling_unavailable);
	}
	return result;
}

/**
 * 提取本次明确删除的路径，只有白名单字段和已知集合可以向界面披露
 * @param patch 原始合并补丁
 */
function deletions(patch: TState) {
	const removed = new Map<string, TLabel>();
	for (const [key, label] of settings) if (patch[key] === null) removed.set(key, label);
	for (const [key, label] of [["additional_context", field("additionalContext")], ["agents_md", "AGENTS.md"],
		["environments", field("environment")], ["command_sessions", field("commandSessions")], ["multi_agent_usage_hint", field("multiAgentGuidance")]] as const) {
		if (patch[key] === null) removed.set(key, label);
	}
	if (object(patch.command_sessions) && object(patch.command_sessions.sessions)) {
		for (const [id, value] of Object.entries(patch.command_sessions.sessions)) {
			if (/^\d{1,18}$/.test(id) && value === null) removed.set("command_sessions.sessions." + id, commandSession(id));
		}
	}
	for (const [path, label, table] of tools(patch)) {
		if (table === null) removed.set(path, label);
		if (!object(table)) continue;
		for (const [name, value] of Object.entries(table)) {
			if (value === null && toolName(name)) removed.set(path + "." + name, name);
		}
	}
	return removed;
}

/**
 * 比较同一线程相邻状态的安全投影，命令会话只列出确实变化的部分
 * @param prior 上一次已恢复的状态
 * @param current 应用本次补丁后的状态
 */
function compare(prior: Map<string, IFact>, current: Map<string, IFact>): IDelta[] {
	const changes: IDelta[] = [];
	for (const path of new Set([...current.keys(), ...prior.keys()])) {
		const old = prior.get(path), next = current.get(path);
		if (old?.value === next?.value && old?.original === next?.original) continue;

		// 私密文本只比较变化，不将原值放到属性、证据、搜索或剪贴板
		let before = old?.value, after = next?.value;
		let beforeMessage = old?.valueMessage, afterMessage = next?.valueMessage;
		if (old && next && before === after) {
			afterMessage = { key: "changedValue", args: { value: afterMessage ?? { key: "verbatim", args: { text: String(after) } } } };
			after += "（内容已变更）";
		}
		if (old && next && path.startsWith("command_sessions.sessions.")) {
			const [from, used] = String(before).split(" · ");
			const [to, now] = String(after).split(" · ");
			if (used && now && from === to) {
				before = used;
				after = now;
				beforeMessage = beforeMessage?.args?.use as IMessageRef;
				afterMessage = afterMessage?.args?.use as IMessageRef;
			} else if (used && used === now) {
				before = from;
				after = to;
				beforeMessage = afterMessage = undefined;
			}
		}
		const { label, labelKey, labelArgs } = (next ?? old)!;
		changes.push({ path, label, ...(labelKey && { labelKey }), ...(labelArgs && { labelArgs }), action: !old ? "add" : !next ? "remove" : "change",
			...(before !== undefined && { before }), ...(after !== undefined && { after }),
			...(beforeMessage && { beforeMessage }), ...(afterMessage && { afterMessage }) });
	}
	return changes;
}

/**
 * 给事件行生成可扫读的变化摘要，批量命令会话共享同一状态说明
 * @param rows 本条记录的有序变化
 * @param full 是否为替换基线的快照
 */
function summary(rows: IDelta[], full: boolean) {
	const sessions = new Map<string, {
		/** 仅合并具有相同前后值和操作类型的命令会话 */
		row: IDelta;

		/** 保留的状态值或变化区间 */
		text: string;

		/** 发生相同变化的命令会话编号，如 `#101` */
		ids: string[];
	}>();
	const rest: string[] = [];
	const descriptions: IMessageRef[] = [];

	/**
	 * 预览只复用可公开的标量和说明，禁止传入用于比较的原始私密正文
	 * @param row 已筛选的状态变化
	 * @param label 单项或合并后的命令会话标题
	 */
	function describe(row: IDelta, label: IMessageRef | string): IMessageRef {
		if (typeof label === "string") label = { key: "verbatim", args: { text: label } };
		const { before, after, action, path } = row;
		if (action === "remove" || after === undefined) return { key: action === "remove" ? "worldRemove" : "worldDelete", args: { label } };
		if (action === "change") return { key: "worldChange", args: {
			label, before: row.beforeMessage ?? { key: "verbatim", args: { text: String(before) } },
			after: row.afterMessage ?? { key: "verbatim", args: { text: String(after) } }
		} };
		const value = path === "agents_md.directory" || path.endsWith(".cwd") ? String(after).split(/[\\/]/).filter(Boolean).at(-1) ?? "" : String(after);
		return { key: action === "add" ? "worldAdd" : "worldValue", args: { label, value: row.afterMessage ?? { key: "verbatim", args: { text: value } } } };
	}
	for (const row of rows) {
		const { path, label, before, after, action } = row;
		if (path.startsWith("command_sessions.sessions.")) {
			const text = action === "change" ? before + " → " + after : after === undefined ? "" : String(after);
			const key = JSON.stringify([action, before, after]);
			if (!sessions.has(key)) sessions.set(key, { row, text, ids: [] });
			sessions.get(key)!.ids.push("#" + path.split(".").at(-1));
		} else if (rest.length < 4) {
			// 同一模型或项目路径出现两次时，摘要为其他变更留出位置，详情仍列全字段
			if (path === "collaboration_mode.model" && rows.some(v => v.path === "model.model" && v.after === after)) continue;
			if (path === "agents_md.directory" && rows.some(v => v.path.endsWith(".cwd") && v.after === after)) continue;
			descriptions.push(describe(row, row.labelKey ? { key: row.labelKey } : label));
			if (action === "remove") rest.push("移除 " + label);
			else if (action === "change") rest.push(label + " " + before + " → " + after);
			else if (after === undefined) rest.push("请求删除 " + label);
			else rest.push(label + " " + (path === "agents_md.directory" || path.endsWith(".cwd") ?
				String(after).split(/[\\/]/).filter(Boolean).at(-1) : after));
		}
	}
	const grouped: IMessageRef[] = [];
	const messages = Array.from(sessions.values(), ({ row, text, ids }) => {
		const { action } = row;
		if (grouped.length < 3) grouped.push(describe(row, ids.length > 1 ? { key: "sessionTotal", args: { count: ids.length } }
			: { key: "sessionNumber", args: { id: ids[0]!.slice(1) } }));
		const name = ids.length > 1 ? ids.length + " 个命令会话" : "命令会话 " + ids[0];
		if (action === "remove") return "移除 " + name;
		if (action === "record" && !text) return "请求删除 " + name;
		return (action === "add" ? "新增 " : "") + name + " " + text;
	});
	const parts = [...messages, ...rest];
	const prefix = full ? rows.length + " 项 · " : !sessions.size && rows.every(row => row.action === "add") ? "新增 " : "";
	const previewMessages = [...grouped, ...descriptions].slice(0, 3);
	if (full) previewMessages.unshift({ key: "toolCount", args: { count: rows.length } });
	if (parts.length > 3) previewMessages.push({ key: "andMore" });
	return { preview: (prefix + parts.slice(0, 3).join("，") + (parts.length > 3 ? " 等" : "")).slice(0, 200), previewMessages };
}

/** 在单个线程的读取周期内恢复 world_state，只向工作台发送允许展示的变化 */
export class WorldState {
	/** 最近一次有效快照及随后合并的补丁，遇到无法确定语义的记录时清空 */
	private current?: TState;

	/**
	 * 读取一条完整快照或局部更新并生成可核对的展示数据
	 * @param payload 原始记录的 payload，full 为 true 时替换基线，为 false 时合并
	 */
	read(payload: TState): IContext {
		const full = typeof payload.full === "boolean" ? payload.full : undefined;
		const patch = payload.state;
		const title = localized("label", full === true ? "environmentSnapshot" : full === false ? "environmentUpdate" : "environment2");
		if (full === undefined || !object(patch)) {
			delete this.current;
			return {
				...title, fields: { full }, ...localized("preview", "unknownStateFormat"),
				...localized("explanation", "invalidCompletenessFlagOrStateWait")
			};
		}

		// 只保存本行可核对的投影，推导出的前后值另存，不能当作原始证据
		const direct = facts(patch, full ? undefined : patch);
		const state: TState = Object.fromEntries(Array.from(direct, ([path, fact]) => [path, fact.value]));
		const removed = full ? new Map<string, TLabel>() : deletions(patch);
		for (const path of removed.keys()) state[path] = null;

		let stateDelta: IDelta[];
		let explanation: keyof typeof translations;
		if (full || !this.current) {
			stateDelta = Array.from(direct, ([path, fact]) => ({
				path, label: fact.label, ...(fact.labelKey && { labelKey: fact.labelKey }), ...(fact.labelArgs && { labelArgs: fact.labelArgs }),
				action: full ? "snapshot" : "record", ...(fact.value !== undefined && { after: fact.value }),
				...(fact.valueMessage && { afterMessage: fact.valueMessage })
			}));
			for (const [path, label] of removed) stateDelta.push({ path, ...(typeof label === "string" ? { label } : label), action: "record" });
			if (full) this.current = patch;
			explanation = full ? "fullSnapshotSubsequentUpdatesUseThis" : "noCompleteBaselineAvailableOnlyWrites";
		} else {
			const next = merge(this.current, patch);
			stateDelta = compare(facts(this.current, patch), facts(next, patch));
			this.current = next;
			explanation = stateDelta.length ? "changesSinceThePreviousStateOf" : "noVerifiedPublicFieldChanges";
		}

		// 只取本条记录明确写入的提示，摘要使用长度不代表正文被遮盖
		const text = typeof patch.multi_agent_usage_hint === "string" ? visible(patch.multi_agent_usage_hint) : undefined;
		const description = localized("explanation", explanation);
		return {
			...title, ...description, ...(text !== undefined && { text }),
			...(text !== undefined && { explanation: description.explanation + "，正文为本条记录中的多代理使用提示",
				explanationKey: "worldWithHint", explanationArgs: { summary: { key: explanation } } }),
			...(stateDelta.length ? summary(stateDelta, full) : localized("preview", full ? "noSnapshotFieldsToShow" : "noVerifiedChangesToPublicFields")), fields: { full, state, stateDelta },
			masked: !!text?.includes("〔内容已遮盖〕") || [...direct.values()].some(fact =>
				typeof fact.value === "string" && fact.value.includes("〔内容已遮盖〕"))
		};
	}
}
