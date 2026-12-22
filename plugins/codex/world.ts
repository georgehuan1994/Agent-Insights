import { visible, type IContext } from "./context.js";

/** 状态对象，键来自日志，只有通过白名单的路径可进入投影 */
type TState = Record<string, unknown>;

/** 允许展示和比较的一项状态 */
interface IFact {
	/** 界面显示的字段名 */
	label: string;

	/** 经过筛选的标量或定长摘要 */
	value: string | number | boolean;

	/** 同一摘要可能对应不同正文，仅在内存中核对是否变化 */
	original?: unknown;
}

/** 一条状态记录中的单项变化 */
interface IDelta {
	/** 对应的协议路径，如 `command_sessions.sessions.1234` */
	path: string;

	/** 字段的简短含义 */
	label: string;

	/** 变更类型，record 表示只有本次记录、没有可靠的前值 */
	action: "add" | "remove" | "change" | "record" | "snapshot";

	/** 变更前的可见值，缺少基线或新增时省略 */
	before?: IFact["value"];

	/** 变更后的可见值，删除时省略 */
	after?: IFact["value"];
}

/** 可在旧版平铺状态和嵌套运行配置中直接读取的字段 */
const settings = new Map([
	["cwd", "工作目录"], ["shell", "Shell"], ["current_date", "日期"], ["timezone", "时区"],
	["os", "操作系统"], ["platform", "平台"], ["model", "模型"], ["effort", "推理强度"],
	["approval_policy", "审批策略"], ["sandbox_mode", "沙箱模式"], ["network_access", "网络访问"],
	["working_directory", "工作目录"], ["workspace_root", "工作区根目录"]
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
		["tools", "按需工具组", state.tools],
		["top_level_tools.tools", "已注册的工具及命名空间", object(state.top_level_tools) ? state.top_level_tools.tools : undefined]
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
	 */
	function put(path: string, label: string, value: unknown, original?: unknown) {
		if (typeof value === "string" && value && value.length <= 1024 && !/[\r\n<>]/.test(value)) {
			result.set(path, { label, value: visible(value), original });
		} else if (typeof value === "number" || typeof value === "boolean") result.set(path, { label, value, original });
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
	if (object(state.model)) put("model.model", "模型", state.model.model);
	if (object(state.collaboration_mode)) {
		put("collaboration_mode.mode", "协作模式", state.collaboration_mode.mode);
		put("collaboration_mode.model", "协作模型", state.collaboration_mode.model);
	}
	if (object(state.multi_agent_mode)) put("multi_agent_mode.mode", "多代理模式", state.multi_agent_mode.mode);
	if (object(state.realtime)) put("realtime.active", "实时会话", state.realtime.active);
	if (object(state.permissions) && Array.isArray(state.permissions.approved_command_prefixes)) {
		put("permissions.approved_command_prefixes", "已批准的命令前缀", state.permissions.approved_command_prefixes.length + " 条");
	}
	for (const [key, label] of [["host_skills", "宿主技能"], ["cloud_skills", "云端技能"], ["skills", "本地技能"]] as const) {
		const skills = state[key];
		if (object(skills) && object(skills.entries)) put(key + ".entries", label, Object.keys(skills.entries).length + " 项");
	}
	for (const [path, label, table] of tools(state)) {
		if (!object(table)) continue;
		const touched = patch && tools(patch).find(([key]) => key === path)?.[2];
		if (!object(touched)) {
			put(path, label, Object.keys(table).length + (path === "tools" ? " 组" : " 项"));
			continue;
		}

		// 补丁中值为 null 的工具表示请求删除，不能误统计为新登记的工具
		for (const name of Object.keys(touched)) {
			if (toolName(name) && typeof table[name] === "string") put(path + "." + name, name, "已登记", table[name]);
		}
	}

	// 前后值只显示长度，原文用于判断等长变更，避免把旧提示带入本次记录
	const hint = state.multi_agent_usage_hint;
	if (typeof hint === "string" && (!patch || "multi_agent_usage_hint" in patch)) {
		put("multi_agent_usage_hint", "多代理使用提示", hint.length.toLocaleString("en-US") + " 字符", hint);
	}

	// 项目约定只展示来源和长度，实际可见正文通过同轮消息的独立证据查看
	if (object(state.agents_md)) {
		const { text, directory } = state.agents_md;
		if (typeof text === "string") put("agents_md.text", "AGENTS.md", text.length.toLocaleString("en-US") + " 字符", text);
		put("agents_md.directory", "项目指令目录", directory);
	}
	if (object(state.environments)) {
		const { environments, filesystem, subagents } = state.environments;
		if (object(environments) && object(environments.local)) {
			config(environments.local, "environments.environments.local.");
			put("environments.environments.local.status", "本机环境", environments.local.status);
		}
		if (typeof filesystem === "string") {
			const access = /<file_system\s+type="([a-z_-]{1,40})"/i.exec(filesystem)?.[1];
			const roots = filesystem.match(/<root>/gi)?.length;
			const summary = [access, roots && roots + " 个工作区根目录"].filter(Boolean).join(" · ");
			put("environments.filesystem", "文件系统", summary || "已记录", filesystem);
		}
		if (typeof subagents === "string") {
			const names = Array.from(subagents.matchAll(/<agent\s+name="(\/[\w/-]{1,120})"/g), m => m[1]!);
			put("environments.subagents", "子代理列表", names.length ? names.slice(0, 6).join("、") : "已记录", subagents);
		}
	}
	if (object(state.additional_context) && "codex_apps_open_page" in state.additional_context) {
		put("additional_context.codex_apps_open_page", "页面上下文", "已附加页面", state.additional_context.codex_apps_open_page);
	}

	// 命令会话局部更新通常仅含 status 或 in_use，未出现的字段不推断默认值
	const commands = state.command_sessions;
	if (object(commands)) {
		if (object(commands.sessions)) for (const [id, session] of Object.entries(commands.sessions)) {
			if (!/^\d{1,18}$/.test(id) || !object(session)) continue;
			const status = typeof session.status === "string" && /^[A-Za-z_]{1,40}$/.test(session.status) ? session.status : undefined;
			const use = typeof session.in_use === "boolean" ? session.in_use ? "占用中" : "未占用" : undefined;
			put("command_sessions.sessions." + id, "命令会话 #" + id, [status, use].filter(Boolean).join(" · "));
		}
		put("command_sessions.omitted", "省略的命令会话数", commands.omitted);
		put("command_sessions.polling_unavailable", "轮询不可用", commands.polling_unavailable);
	}
	return result;
}

/**
 * 提取本次明确删除的路径，只有白名单字段和已知集合可以向界面披露
 * @param patch 原始合并补丁
 */
function deletions(patch: TState) {
	const removed = new Map<string, string>();
	for (const [key, label] of settings) if (patch[key] === null) removed.set(key, label);
	for (const [key, label] of [["additional_context", "附加上下文"], ["agents_md", "AGENTS.md"],
		["environments", "运行环境"], ["command_sessions", "命令会话"], ["multi_agent_usage_hint", "多代理使用提示"]] as const) {
		if (patch[key] === null) removed.set(key, label);
	}
	if (object(patch.command_sessions) && object(patch.command_sessions.sessions)) {
		for (const [id, value] of Object.entries(patch.command_sessions.sessions)) {
			if (/^\d{1,18}$/.test(id) && value === null) removed.set("command_sessions.sessions." + id, "命令会话 #" + id);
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
		if (old && next && before === after) after += "（内容已变更）";
		if (old && next && path.startsWith("command_sessions.sessions.")) {
			const [from, used] = String(before).split(" · ");
			const [to, now] = String(after).split(" · ");
			if (used && now && from === to) {
				before = used;
				after = now;
			} else if (used === now) {
				before = from;
				after = to;
			}
		}
		changes.push({ path, label: (next ?? old)!.label, action: !old ? "add" : !next ? "remove" : "change", before, after });
	}
	return changes;
}

/**
 * 给事件行生成可扫读的变化摘要，批量命令会话共享同一状态说明
 * @param rows 本条记录的有序变化
 * @param full 是否为替换基线的快照
 */
function summary(rows: IDelta[], full: boolean): string {
	if (!rows.length) return full ? "没有可展示的快照字段" : "没有可确认的公开字段变化";
	const sessions = new Map<string, string[]>();
	const rest: string[] = [];
	for (const row of rows) {
		const { path, label, before, after, action } = row;
		if (path.startsWith("command_sessions.sessions.")) {
			const key = action === "change" ? before + " → " + after : action === "remove" ? "移除" :
				action === "add" ? "新增 " + after : after === undefined ? "请求删除" : String(after);
			if (!sessions.has(key)) sessions.set(key, []);
			sessions.get(key)!.push("#" + path.split(".").at(-1));
		} else if (rest.length < 4) {
			// 同一模型或项目路径出现两次时，摘要为其他变更留出位置，详情仍列全字段
			if (path === "collaboration_mode.model" && rows.some(v => v.path === "model.model" && v.after === after)) continue;
			if (path === "agents_md.directory" && rows.some(v => v.path.endsWith(".cwd") && v.after === after)) continue;
			if (action === "remove") rest.push("移除 " + label);
			else if (action === "change") rest.push(label + " " + before + " → " + after);
			else if (after === undefined) rest.push("请求删除 " + label);
			else rest.push(label + " " + (path === "agents_md.directory" || path.endsWith(".cwd") ?
				String(after).split(/[\\/]/).filter(Boolean).at(-1) : after));
		}
	}
	const messages = Array.from(sessions, ([what, ids]) => {
		const name = ids.length > 1 ? ids.length + " 个命令会话" : "命令会话 " + ids[0];
		if (what === "移除" || what === "请求删除") return what + " " + name;
		return what.startsWith("新增 ") ? "新增 " + name + " " + what.slice(3) : name + " " + what;
	});
	const parts = [...messages, ...rest];
	const prefix = full ? rows.length + " 项 · " : !sessions.size && rows.every(row => row.action === "add") ? "新增 " : "";
	return (prefix + parts.slice(0, 3).join("，") + (parts.length > 3 ? " 等" : "")).slice(0, 200);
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
		const title = full === true ? "环境状态快照" : full === false ? "环境状态更新" : "环境状态";
		if (full === undefined || !object(patch)) {
			this.current = undefined;
			return {
				title, masked: true, fields: { full }, preview: "状态格式未识别",
				explanation: "完整性标记或状态对象无效，后续更新需等待新的完整快照才能核对前值"
			};
		}

		// 只保存本行可核对的投影，推导出的前后值另存，不能当作原始证据
		const direct = facts(patch, full ? undefined : patch);
		const state: TState = Object.fromEntries(Array.from(direct, ([path, fact]) => [path, fact.value]));
		const removed = full ? new Map<string, string>() : deletions(patch);
		for (const path of removed.keys()) state[path] = null;

		let stateDelta: IDelta[];
		let explanation: string;
		if (full || !this.current) {
			stateDelta = Array.from(direct, ([path, fact]) => ({
				path, label: fact.label, action: full ? "snapshot" : "record", after: fact.value
			}));
			for (const [path, label] of removed) stateDelta.push({ path, label, action: "record" });
			if (full) this.current = patch;
			explanation = full ? "完整快照，后续更新从这里开始对照" : "缺少完整基线，只展示本次写入或请求删除的字段，更新前的值未知";
		} else {
			const next = merge(this.current, patch);
			stateDelta = compare(facts(this.current, patch), facts(next, patch));
			this.current = next;
			explanation = stateDelta.length ? "与该线程更新前的状态对比，列出本次变化" : "本次没有可核实的公开字段变化";
		}

		// 只取本条记录明确写入的提示，摘要使用长度不代表正文被遮盖
		const text = typeof patch.multi_agent_usage_hint === "string" ? visible(patch.multi_agent_usage_hint) : undefined;
		if (text !== undefined) explanation += "，正文为本条记录中的多代理使用提示";
		return {
			title, explanation, text, preview: summary(stateDelta, full), fields: { full, state, stateDelta },
			masked: Object.keys(patch).some(key => !Object.keys(state).some(path => path === key || path.startsWith(key + ".")))
				|| [...direct].some(([path, fact]) => path === "multi_agent_usage_hint" ? text !== fact.original :
					fact.original !== undefined || fact.value === "〔内容已遮盖〕")
		};
	}
}
