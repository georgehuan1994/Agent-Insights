import pluginPackage from "./package.json" with { type: "json" };
import { localized, messages } from "./translations.js";
import { describeObservations } from "./semantics.js";
import { ContractError, definePlugin, redactSecrets, type IEntryPoint, type IPluginContext, type ISessionDescriptor, type ITraceBatch } from "@agent-insights/sdk";
import { indexes, changes } from "./changes.js";
import { observe } from "./observe.js";
import { checkRead, identifier } from "./payload.js";
import { catalogFrames, type TBackend } from "./protocol.js";

/** 只保存历史记录中用于定位和显示的字段 */
interface IHistory {
	/** 相对状态文件 */
	path: string;

	/** 历史数组下标，从零开始 */
	index: number;

	/** 外层会话 ID */
	session: string;

	/** 标准化的后端 */
	backend: TBackend;

	/** 经过过滤的标题 */
	title?: string;

	/** 仅打开会话时提供历史记录中的首轮提示 */
	firstPrompt?: string;

	/** 工作目录 */
	workspace?: string;

	/** 最近使用时间，Unix 毫秒 */
	updatedAt?: number;
}

/** 按宿主会话归并的目录信息 */
interface IHost {
	/** 外层会话 ID */
	session: string;

	/** 执行后端 */
	backend: TBackend;

	/** 是否找到了配对的新建响应 */
	created?: boolean;

	/** 所有已验证的原生会话身份 */
	native: Set<string>;

	/** 包含当前会话的窗口 */
	logs: Set<string>;

	/** 全局与工作区内的目录项 */
	history: IHistory[];

	/** 最近一次日志更新的毫秒时间戳 */
	last?: number;
}

/**
 * 提取可安全展示的历史字段
 * @param value 历史标题或工作目录
 */
function caption(value: unknown): string | undefined {
	if (typeof value !== "string") return;
	return redactSecrets(value).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim() || undefined;
}

/**
 * 提取 UED 历史记录，其他配置和首轮完整提示均不进入目录
 * @param ctx 插件资源服务
 * @param path 状态文件路径
 * @param details 是否为已打开的历史记录保留首轮提示
 */
async function history(ctx: IPluginContext, path: string, details = false): Promise<IHistory[]> {
	const entries = (await ctx.json(path))?.["acp.sessionHistory"]?.entries;
	const rows: IHistory[] = [];
	if (!Array.isArray(entries)) return rows;
	for (const [index, entry] of entries.entries()) {
		const backend = entry?.agentId === "claude-code" ? "claude" : entry?.agentId === "codex" ? "codex" : undefined;
		const session = identifier(entry?.sessionIdOnAgent);
		if (!backend || !session) continue;
		const date = Number(entry.lastUsedAt ?? entry.createdAt);
		const row: IHistory = { path, index, session, backend };
		const workspace = caption(entry.cwd), title = caption(entry.title);
		if (workspace !== undefined) row.workspace = workspace;
		if (title !== undefined) row.title = title;
			if (details && typeof entry.firstPrompt === "string") row.firstPrompt = redactSecrets(entry.firstPrompt);
			if (Number.isFinite(date) && Math.abs(date) <= 8.64e15) row.updatedAt = date;
			rows.push(row);
	}
	return rows;
}

/**
 * 枚举窗口、宿主会话和文件追踪，每个原生键只由宿主会话对外提供
 * @param ctx 当前 UED 用户数据目录的资源服务
 */
async function* discover(ctx: IPluginContext): AsyncGenerator<ISessionDescriptor> {
	const hosts = new Map<string, IHost>();

	/**
	 * 依据后端和完整会话标识取得宿主记录
	 * @param backend 原生后端
	 * @param session 外层会话 ID
	 */
	function host(backend: TBackend, session: string): IHost {
		const key = backend + "~" + session;
		const record = hosts.get(key) ?? { backend, session, native: new Set([session]), logs: new Set<string>(), history: [] };
		hosts.set(key, record);
		return record;
	}

	for (const pattern of ["state.json", "workspaces/*.json"]) {
		for await (const file of ctx.files.glob(pattern)) {
			try {
				for (const row of await history(ctx, file.key)) host(row.backend, row.session).history.push(row);
			} catch (error) {
				checkRead(ctx.signal, error);
			}
		}
	}

	// 先保留独立窗口入口，即使日志损坏也能在打开时诊断
	for await (const file of ctx.files.glob("logs/*/*/acpProtocol.log")) {
		const match = /^logs\/(\d{8}T\d{6})\/(window-\d+)\//.exec(file.key);
		if (!match) continue;
		const id = "window~" + match[1] + "~" + match[2];
		yield { id, label: { raw: match[1] + " · " + match[2] }, updatedAt: file.mtime, diagnostic: "window", client: "UED",
			entries: [{ id, root: "default", resource: file.key }] };
		try {
			for (const frame of catalogFrames(await ctx.files.text(file.key))) {
				if (frame.type === "Gap" || !frame.session) continue;
				const record = host(frame.backend, frame.session);
				record.logs.add(file.key);
				record.last = Math.max(record.last ?? 0, file.mtime);
				if (frame.inner) record.native.add(frame.inner);
				if (frame.method === "session/new" && frame.type === "Response" && frame.direction === "receive"
					&& frame.pair && frame.kind === "result" && frame.data.sessionId === frame.session) record.created = true;
			}
		} catch (error) {
			checkRead(ctx.signal, error);
		}
	}

	const files = await indexes(ctx);
	for (const [id, record] of hosts) {
		const { history, session, logs, backend } = record;
		const first = history.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
		const keys = Array.from(record.native, value => ({ namespace: backend + ".session", scope: "", value }));
		const data = { session, logs: [...logs].sort(), states: [...new Set(history.map(row => row.path))],
			...(files.has(session) && { files: files.get(session)!.map(file => file.key) }) };
		yield { id, label: { raw: first?.title?.slice(0, 100) ?? session },
			...(first?.workspace !== undefined && { workspace: first.workspace }),
			...((first?.updatedAt ?? record.last) !== undefined && { updatedAt: first?.updatedAt ?? record.last }),
			client: "UED · " + (backend === "claude" ? "Claude Code" : "Codex"), diagnostic: "session", keys,
			...(record.created && { origin: "UED", originKeys: keys.filter(key => key.value === session) }),
			entries: [{ id, root: "default", data }] };
	}
	for (const [session, items] of files) {
		const id = "changes~" + session;
		yield { id, diagnostic: "files", client: "UED", updatedAt: Math.max(...items.map(file => file.mtime)),
			label: { message: { key: "trackedSession", args: { session } } },
			entries: [{ id, root: "default", data: { session, files: items.map(file => file.key) } }] };
	}
}

/**
 * 打开单独窗口或按外层会话过滤窗口，再关联变更批次
 * @param ctx 插件资源服务
 * @param entry 经过发现的入口
 */
async function* open(ctx: IPluginContext, entry: IEntryPoint): AsyncGenerator<ITraceBatch> {
	const trace: Required<ITraceBatch> = { actors: [], entities: [], references: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const data = entry.data;

	/**
	 * 读取尚未完成时宿主不会签发证据，诊断仍应保留
	 * @param path 当前入口的资料路径
	 */
	function location(path: string) {
		try {
			return [ctx.evidence(path)];
		} catch (error) {
			if (error instanceof ContractError && error.code === "evidence.unread") return [];
			throw error;
		}
	}

	for (const path of Array.isArray(data?.states) ? data.states : []) {
		try {
			for (const row of await history(ctx, path, true)) {
				if (row.backend + "~" + row.session !== entry.id) continue;
				trace.entities.push({ scope: { stream: entry.id, segment: JSON.stringify([path, null, null]), history: "current" }, id: path + "#" + row.index, type: "observation", kind: "ued.history", label: { raw: row.title ?? row.session },
					sequence: trace.entities.length, attributes: { ...row }, evidence: [{ ...ctx.evidence(path), pointer: "/acp.sessionHistory/entries/" + row.index,
						projected: true, raw: JSON.stringify(row) }] });
			}
		} catch (error) {
			checkRead(ctx.signal, error);
			trace.diagnostics.push({ ...localized("message", "unableToReadSessionHistory"), evidence: location(path) });
		}
	}
	for (const path of entry.resource ? [entry.resource] : Array.isArray(data?.logs) ? data.logs : []) {
		try {
			const text = await ctx.files.text(path);
			observe(trace, ctx.evidence(path), text, entry.resource ? undefined : entry.id, ctx.image);
		} catch (error) {
			checkRead(ctx.signal, error);
			trace.diagnostics.push({ ...localized("message", "unableToReadWindowLog"), evidence: location(path) });
		}
	}
	for (const path of Array.isArray(data?.files) ? data.files : []) {
		try {
			await changes(trace, ctx, path, String(data?.session), entry.id);
		} catch (error) {
			checkRead(ctx.signal, error);
			trace.diagnostics.push({ ...localized("message", "unableToVerifyChangeIndex"), evidence: location(path) });
		}
	}

	// 同一工具的后续帧可能补齐观察结果，读完全部窗口再确定事实
	describeObservations(trace);
	yield trace;
}

export default definePlugin({
	apiVersion: 2, roots: [],
	id: "ued", name: "UED", version: pluginPackage.version, diagnostic: true, source: { discover, open },
	consumes: ["claude.session", "claude.tool", "claude.message", "codex.session", "codex.tool", "codex.message", "codex.item"],
	messages,
	contributes: {
		fields: (["method", "channel", "session", "inner", "toolCallId", "messageId", "origin"] as const)
			.map(id => ({ id, label: { key: id }, type: "string", searchable: true })),
		metrics: [{ id: "context.tokens", label: { key: "hostContext" }, mode: "gauge", unit: "token", aggregation: "last" }],
		tracks: [{ id: "permission", label: { key: "permission" }, kind: "permission", type: "event" },
			{ id: "usage", label: { key: "context" }, type: "counter", metric: "context.tokens" }],
		columns: [{ id: "method", label: { key: "acpMethod" }, field: "method" }],
		inspectors: [{ id: "acp", label: { key: "hostRelations" }, type: "properties", fields: ["channel", "session", "inner", "toolCallId", "messageId", "origin"] }],
	},
});
