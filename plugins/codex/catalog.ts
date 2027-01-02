import { redactSecrets, type IEntryPoint, type IPluginContext, type IResource, type ISessionDescriptor, type ISourceLine } from "@agent-insights/sdk";

const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const rollout = new RegExp("^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(" + uuid + ")(?:_(" + uuid + "))?\\.jsonl(?:\\.zst)?$", "i");

/** 由文件名拆分出的线程和物理文件 */
export interface ISegment extends IResource {
	/** 逻辑线程 ID */
	thread: string;

	/** 文件名中的第二个 UUID，省略时与线程 ID 相同 */
	physical: string;
}

/** 已排除物理身份冲突的索引 */
export interface ICatalog {
	/** 按物理 ID 索引的日志，空值表示同名冲突 */
	files: Map<string, ISegment | null>;

	/** 各逻辑线程的可用入口 */
	sessions: Map<string, ISessionDescriptor>;
}

/**
 * 将可选字段收窄为非空字符串
 * @param value 原始字段值
 */
export function string(value: unknown): string | undefined {
	return typeof value === "string" && value.length ? value : undefined;
}

/**
 * 先遮盖标题中实际的凭据值，再整理空白并截取目录预览
 * @param value 用户名称、自动标题或索引名称
 */
function caption(value: unknown): string | undefined {
	const raw = string(value);
	if (!raw) return;
	const title = redactSecrets(raw).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!title) return;
	return title.length > 100 ? title.slice(0, 99) + "…" : title;
}

/**
 * 识别发起客户端，vscode 来源同时被 Desktop、扩展和 ACP 使用
 * @param originator 首行或状态库中的客户端名称
 * @param source 来源类别，仅供无发起方时回退
 */
function client(originator: unknown, source: unknown): string | undefined {
	switch (string(originator)?.trim().toLowerCase()) {
		case "codex desktop": case "codex_desktop": case "codex_work_desktop": return "Codex Desktop";
		case "codex_cli_rs": case "codex-cli": case "codex-tui": return "Codex CLI";
		case "codex_vscode": return "VS Code";
		case "codex_exec": return "Codex Exec";
		case "codex_sdk_ts": case "codex-app-server-sdk": return "Codex SDK";
		case "@agentclientprotocol/codex-acp": case "codex-acp": return "Codex ACP";
		case "universe-editor": return "UED";
		case undefined: return source === "cli" ? "Codex CLI" : source === "exec" ? "Codex Exec" : undefined;
		default: return undefined;
	}
}

/**
 * 采样首条元数据，避免把子代理复制的父级信息当作当前线程
 * @param ctx 插件资源服务
 * @param file 预览的物理文件
 */
async function preview(ctx: IPluginContext, file: ISegment) {
	try {
		const text = await ctx.files.text(file.key, 128 * 1024);
		const header = JSON.parse(text.split("\n", 1)[0]!);
		if (header?.type === "session_meta" && header.payload?.id === file.thread) return header.payload;
	} catch {
		// 目录允许采样不完整，打开入口时完整校验
		ctx.signal.throwIfAborted();
	}
}

/**
 * 提取可与枚举结果对照的日志名称，兼容压缩归档
 * @param path 状态库中的日志路径或枚举得到的文件名
 */
function logName(path: unknown) {
	return string(path)?.split(/[\\/]/).pop()?.replace(/\.zst$/i, "");
}

/**
 * 汇总物理日志，发现目录时补全状态库及可选名称索引
 * @param ctx 来源根为 Codex 主目录的资源服务
 * @param discover 是否需要为列表采样标题和客户端
 */
export async function catalog(ctx: IPluginContext, discover: boolean): Promise<ICatalog> {
	const files = new Map<string, ISegment | null>();
	const groups = new Map<string, ISegment[]>();
	for (const pattern of ["sessions/**/*", "archived_sessions/**/*"]) {
		for await (const file of ctx.files.glob(pattern)) {
			const match = rollout.exec(file.name);
			if (!match) continue;

			// 始终使用文件服务枚举的路径，数据库中的绝对路径只用于核对当前入口
			const thread = match[1]!;
			const physical = match[2] ?? thread;
			const segment = { ...file, thread, physical };
			files.set(physical, files.has(physical) ? null : segment);
			const list = groups.get(thread) ?? [];
			list.push(segment);
			groups.set(thread, list);
		}
	}

	// 打开已选日志时不读取全局状态库，避免其他线程写入触发当前会话的反复核对
	const state = new Map<string, Record<string, any>>();
	const parents = new Map<string, string>();
	const names = new Map<string, string>();
	if (discover) {
		try {
			const schema = await ctx.sqlite.openReadonly("state_5.sqlite", "SELECT name FROM pragma_table_info('threads')");
			const columns = ["id", "name", "title", "cwd", "rollout_path", "archived", "originator", "source",
				"recency_at_ms", "updated_at_ms", "updated_at"].filter(key => schema.some(row => row.name === key));
			if (columns.includes("id")) {
				const rows = await ctx.sqlite.openReadonly("state_5.sqlite", "SELECT " + columns.join(",") + " FROM threads");
				for (const row of rows) state.set(row.id, row);
			}
			for (const row of await ctx.sqlite.openReadonly("state_5.sqlite", "SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges")) {
				parents.set(row.child_thread_id, row.parent_thread_id);
			}
		} catch {
			ctx.signal.throwIfAborted();
		}

		// 名称索引独立于状态库，任一索引缺失时仍能列出日志
		try {
			for await (const { value } of ctx.jsonl("session_index.jsonl")) {
				const name = caption(value?.thread_name);
				if (name) names.set(value.id, name);
			}
		} catch {
			ctx.signal.throwIfAborted();
		}
	}

	// 只在物理身份唯一且库中路径匹配，或文件本身唯一时提供默认入口
	const sessions = new Map<string, ISessionDescriptor>();
	for (const [id, group] of groups) {
		const row = state.get(id) ?? {};
		const current = logName(row.rollout_path);
		const available = group.filter(file => files.get(file.physical));
		const preferred = group.length === 1 ? available[0] : available.find(file => logName(file.name) === current);
		const entries: IEntryPoint[] = available.map(file => {
			const original = file.physical === id;
			const suffix = file.name.slice(8, 27) + " · " + file.physical.slice(-8);
			return { id: file.physical, root: "default", resource: file.key,
				label: { message: { key: original ? "originalEntry" : "historyEntry", args: { suffix } } } };
		});
		const meta = discover && preferred && (!row.originator || !row.cwd) ? await preview(ctx, preferred) : undefined;
		const workspace = string(row.cwd ?? meta?.cwd)?.replace(/^\\\\\?\\/, "");
		const fallback = workspace?.split(/[\\/]/).pop();
		const parent = string(meta?.parent_thread_id) ?? parents.get(id);
		const source = client(row.originator ?? meta?.originator, row.source ?? meta?.source);
		sessions.set(id, {
			id, entries, ...(preferred && { preferred: preferred.physical }), ...(workspace !== undefined && { workspace }),
			label: { raw: names.get(id) ?? caption(row.name) ?? caption(row.title) ?? (fallback || "Codex") + " · " + id.slice(-8) },
			updatedAt: row.recency_at_ms ?? row.updated_at_ms ?? (row.updated_at ? row.updated_at * 1000 : Math.max(...group.map(file => file.mtime))),
			...(source !== undefined && { client: source }),
			...(parent !== undefined && { parent }),
			archived: !!row.archived || group.every(file => file.key.startsWith("archived_sessions/")),
			keys: [{ namespace: "codex.session", scope: "", value: id }],
			...(group.length !== available.length ? localized("notice", "conflictingPhysicalLogIdsDuplicateEntries")
				: !preferred ? localized("notice", "selectAHistoricalBranchToAnalyze") : {})
		});
	}
	return { files, sessions };
}

/**
 * 选择已派发子代理的活动日志，只有多分支歧义才查询对应线程的路径
 * @param ctx 当前入口的只读服务
 * @param index 打开主会话时枚举的物理日志
 * @param thread 派发记录中声明的子线程 ID
 */
export async function activeChild(ctx: IPluginContext, index: ICatalog, thread: string) {
	const session = index.sessions.get(thread);
	if (!session?.entries.length) return;
	if (session.preferred) return index.files.get(session.preferred);

	// 数据库只消歧已枚举且物理身份唯一的候选，不能引入新的文件路径
	const [row] = await ctx.sqlite.openReadonly("state_5.sqlite", "SELECT rollout_path FROM threads WHERE id = ?", [thread]);
	const current = logName(row?.rollout_path);
	const entry = session.entries.find(item => logName(item.resource) === current);
	return entry && index.files.get(entry.id);
}

/** 日志自身声明的线程或历史边界不可用，与读取、暂存和解码失败分开处理 */
export class HistoryError extends SyntaxError {}

/** 一段历史的读取计划，只保留物理位置与边界，不缓存解析行 */
interface IHistoryPart {
	/** 已完成物理身份核验的片段 */
	file: ISegment;

	/** 物理段首行及其原始身份，旧版日志可缺省序号 */
	header: Awaited<ReturnType<typeof metadata>>;

	/** 下一段引用的排他序号，当前段读取至文件末尾 */
	until?: number;

	/** 排他序号对应的解压后字节偏移，从 0 开始 */
	offset?: number;
}

/**
 * 只读首行以规划历史链，立即关闭相应的资源流
 * @param ctx 插件资源服务
 * @param file 依赖链中的物理日志
 */
async function metadata(ctx: IPluginContext, file: ISegment) {
	for await (const line of ctx.jsonl(file.key)) {
		const { value, ref } = line;
		if (value?.type !== "session_meta" || value.payload?.id !== file.thread) throw new HistoryError("日志首行与线程身份不符");
		const { agent_path, agent_role, parent_thread_id, forked_from_id, history_base, subagent_history_start_ordinal,
			cwd, cli_version, originator } = value.payload;

		// 基础指令、工具声明和原始首行可能比普通记录大数千倍，入口摘要只引用来源位置与身份
		const { raw: _raw, ...location } = ref;
		return { ref: location, ordinal: value.ordinal as number | undefined, payload: {
			agent_path, agent_role, parent_thread_id, forked_from_id, history_base, subagent_history_start_ordinal, cwd, cli_version, originator,
		} };
	}
	throw new HistoryError("日志为空");
}

/** 已核对物理片段身份和逻辑序号的一条日志 */
export interface IHistoryLine extends ISourceLine {
	/** 记录所在的原始物理段，不随打开的派生分支变化 */
	segment: ISegment;
}

/**
 * 按历史顺序流式核验序号与解压后的字节偏移，旧分支仅需核验继承的前缀
 * @param ctx 插件资源服务
 * @param parts 从最早的历史前缀到所选物理日志的读取计划
 */
async function* records(ctx: IPluginContext, parts: IHistoryPart[]): AsyncGenerator<IHistoryLine> {
	for (const { file, header, until, offset } of parts) {
		let ordinal = header.ordinal;
		let end: number | undefined;
		for await (const line of ctx.jsonl(file.key)) {
			ctx.signal.throwIfAborted();
			const { value } = line;
			if (end === undefined && (value?.type !== "session_meta" || value.payload?.id !== file.thread)) throw new HistoryError("日志首行与线程身份不符");
			if (value?.ordinal !== ordinal || (ordinal !== undefined && (!Number.isSafeInteger(ordinal) || ordinal < 0))) throw new HistoryError("日志序号不连续");
			end = line.endOffset;
			yield { ...line, segment: file };
			if (ordinal !== undefined) ordinal++;
			if (until !== undefined && ordinal === until) break;
		}
		if (end === undefined) throw new HistoryError("日志为空");
		if (until !== undefined && (ordinal !== until || end !== offset)) throw new HistoryError("历史前缀的序号或字节边界不匹配");
	}
}

/**
 * 重新核验旧段的边界后只交付被替换的尾部，不复制有效前缀
 * @param ctx 读取当前入口的只读服务与取消信号
 * @param part 已核实与所选分支同线程的祖段
 */
async function* replaced(ctx: IPluginContext, part: IHistoryPart) {
	const { file, header, until, offset } = part;
	let crossed = false;
	try {
		for await (const row of records(ctx, [{ file, header }])) {
			if (!crossed) {
				if (row.value.ordinal + 1 !== until) continue;
				if (row.endOffset !== offset) throw new HistoryError("历史前缀的序号或字节边界不匹配");
				crossed = true;
				continue;
			}

			// 子代理从父线程复制的记录没有在本线程执行，不应计为本线程的回退
			if (row.value.ordinal >= (header.payload.subagent_history_start_ordinal ?? 0)) yield row;
		}
		if (!crossed) throw new HistoryError("历史前缀的序号或字节边界不匹配");
	} catch (error) {
		// 旧尾的内容损坏不影响已核实的有效前缀，取消、读取与暂存错误仍由宿主处理
		ctx.signal.throwIfAborted();
		if (error && typeof error === "object" && "code" in error && error.code === "source.format") throw new HistoryError("历史边界无效");
		throw error;
	}
}

/**
 * 逆向规划物理历史链，按原始顺序独立提供身份核验和活动解析所需的流
 * @param ctx 插件资源服务
 * @param files 完整的物理日志索引
 * @param segment 要打开的物理日志
 */
export async function history(ctx: IPluginContext, files: ICatalog["files"], segment: ISegment) {
	const parts: IHistoryPart[] = [];
	const visited = new Set<string>();
	let current: ISegment | null | undefined = segment;
	let header: Awaited<ReturnType<typeof metadata>> | undefined;
	let until: number | undefined;
	let offset: number | undefined;
	while (current && !visited.has(current.physical)) {
		ctx.signal.throwIfAborted();
		visited.add(current.physical);
		const first = await metadata(ctx, current);
		header ??= first;
		parts.push({ file: current, header: first, ...(until !== undefined && { until }), ...(offset !== undefined && { offset }) });
		const base = first.payload.history_base;
		if (base == null) {
			if ((first.ordinal ?? 0) !== 0) throw new HistoryError("日志起始序号缺少对应前缀");
			// 只收集当前逻辑线程连续的物理祖段，首次跨线程后不再访问任何其他旧尾
			const tails = [];
			for (const part of parts.slice(1)) {
				if (part.file.thread !== segment.thread) break;
				if (!part.file.name.endsWith(".zst") && part.offset === part.file.size) continue;
				tails.push({ file: part.file, header: part.header, rows: () => replaced(ctx, part) });
			}
			parts.reverse();
			return { header, rows: () => records(ctx, parts), tails };
		}

		// history_base.thread_id 指向物理 ID，可跨文件、日期和归档目录
		until = base.end_ordinal_exclusive;
		offset = base.end_byte_offset;
		if (!Number.isSafeInteger(until) || !Number.isSafeInteger(offset) || first.ordinal !== until) throw new HistoryError("历史边界无效");
		current = files.get(base.thread_id);
	}
	throw new HistoryError(current ? "历史前缀存在循环" : "历史前缀缺失或有多个候选");
}
import { localized } from "./translations.js";
