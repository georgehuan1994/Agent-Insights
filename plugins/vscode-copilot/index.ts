import { definePlugin, type EntryPoint, type PluginContext, type Resource, type SessionDescriptor, type TraceBatch } from "@agent-insights/sdk";
import { conversation, type Trace } from "./conversation.js";
import { edits, resource } from "./edits.js";
import { count, record, Replay, type RecordData } from "./replay.js";

/** 同一个窗口存储范围内的物理文件与工作台索引 */
interface Workspace {
	/** 目录或工作区配置地址 */
	name?: string;

	/** 工作台索引项，以存储键定位 */
	rows: Map<string, RecordData>;

	/** 已枚举的会话正文，以文件主名定位 */
	files: Map<string, Resource>;

	/** 实际存在的编辑状态路径 */
	edits: Map<string, string>;

	/** 数据库损坏或无法识别时的降级提示 */
	notice?: string;
}

/**
 * 识别外部会话来源，禁止把提供方 URI 当成本地资源名
 * @param key 索引键
 * @param external 工作台的外部会话标志
 */
function boundary(key: string, external: boolean): string | undefined {
	const scheme = /^([\w+.-]+):/.exec(key)?.[1];
	const provider = scheme === "vscode-chat-session" ? /^vscode-chat-session:\/\/([^/]+)/.exec(key)?.[1] : scheme;
	if (provider === "copilotcli") return "Copilot CLI";
	if (provider?.startsWith("agent-host-")) return "Agent Host · " + provider.slice(11);
	if (provider === "copilot-cloud-agent" || provider === "cloud-sandbox") return "Copilot 云端 · " + provider;
	if (provider === "openai-codex") return "Codex 扩展";
	if (provider && provider !== "local" && provider !== "vscode-chat-editor") return provider;
	return external ? "外部会话" : undefined;
}

/**
 * 加载工作台索引并兼容 SQLite 文本和字节字段
 * @param ctx 只读资源服务
 * @param key 当前窗口的数据库路径
 * @param space 待补充的工作区
 */
async function readIndex(ctx: PluginContext, key: string, space: Workspace): Promise<void> {
	try {
		const rows = await ctx.sqlite.openReadonly(key, "SELECT value FROM ItemTable WHERE key = ?", ["chat.ChatSessionStore.index"]);
		if (!rows.length) return;
		const value = rows[0]!.value;
		const index = JSON.parse(typeof value === "string" ? value : Buffer.from(value).toString("utf8"));
		if (index.version !== 1 || index.entries !== record(index.entries)) throw new Error();
		for (const [id, row] of Object.entries(index.entries)) {
			if (id && row === record(row)) space.rows.set(id, row);
		}
	} catch {
		ctx.signal.throwIfAborted();
		space.notice = "工作台索引不可用，已按实际文件列出";
	}
}

/**
 * 在 Code/User 下按工作区配对索引、会话及编辑状态，保留空窗口和外部条目
 * @param ctx VS Code 用户目录服务
 */
async function* discover(ctx: PluginContext): AsyncGenerator<SessionDescriptor> {
	const spaces = new Map<string, Workspace>();
	for (const root of ["workspaceStorage/*", "globalStorage"]) {
		const empty = root === "globalStorage";
		const directory = empty ? "emptyWindowChatSessions" : "chatSessions";
		for (const suffix of ["workspace.json", "state.vscdb", directory + "/*.json*", "chatEditingSessions/*/state.json"]) {
			for await (const file of ctx.files.glob(root + "/" + suffix)) {
				const parts = file.key.split("/");
				const scope = empty ? root : parts.slice(0, 2).join("/");
				const space: Workspace = spaces.get(scope) ?? { rows: new Map(), files: new Map(), edits: new Map(),
					name: empty ? "空窗口" : undefined };
				spaces.set(scope, space);
				if (suffix === "workspace.json") {
					try {
						const data = await ctx.json(file.key);
						space.name = resource(data?.folder ?? data?.workspace);
					} catch {
						ctx.signal.throwIfAborted();
					}
				} else if (suffix === "state.vscdb") {
					await readIndex(ctx, file.key, space);
				} else if (suffix.startsWith("chatEditingSessions/")) {
					space.edits.set(parts.at(-2)!, file.key);
				} else if (/^.+\.jsonl?$/.test(file.name)) {
					// 并存时工作台优先使用操作日志，不能把旧快照和新快照拼接
					const stem = file.name.replace(/\.jsonl?$/, "");
					if (!space.files.has(stem) || file.name.endsWith(".jsonl")) space.files.set(stem, file);
				}
			}
		}
	}
	for (const [scope, space] of spaces) {
		for (const key of new Set([...space.files.keys(), ...space.rows.keys(), ...space.edits.keys()])) {
			const row = space.rows.get(key);
			const file = space.files.get(key);
			const edit = space.edits.get(key);
			const provider = boundary(key, row?.isExternal === true);
			const conflict = row?.sessionId && row.sessionId !== key;
			const id = scope + "/" + key;
			const notice = provider ? provider + " 由外部提供方管理，只显示索引"
				: conflict ? "索引键与会话标识不一致" : !file ? row?.isEmpty ? "工作台空会话" : "缺少会话正文" : space.notice;
			const entries: EntryPoint[] = [];
			if (!provider && !conflict && (file || edit)) {
				const index = row && { title: row.title, sessionId: key, timing: row.timing, initialLocation: row.initialLocation,
					hasPendingEdits: row.hasPendingEdits, permissionLevel: row.permissionLevel, lastResponseState: row.lastResponseState };
				entries.push({ id, resource: file?.key, data: { index, database: scope + "/state.vscdb", session: key, edit, notice } });
			}
			yield { id, title: typeof row?.title === "string" && row.title.trim() ? row.title : key,
				workspace: space.name ?? scope, client: provider ?? "VS Code", entries, notice,
				updatedAt: count(row?.timing?.lastRequestEnded) ?? count(row?.lastMessageDate) ?? count(row?.timing?.created) ?? file?.mtime };
		}
	}
}

/**
 * 按选定窗口入口还原会话与编辑状态，正文身份冲突时隔离对应编辑记录
 * @param ctx VS Code 用户目录服务
 * @param entry 经枚举取得的本地入口
 */
async function* open(ctx: PluginContext, entry: EntryPoint): AsyncGenerator<TraceBatch> {
	const trace: Trace = { actors: [], entities: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	const { index, database, session, edit, notice } = record(entry.data);
	if (notice) trace.diagnostics.push({ message: notice, severity: "info" });
	if (index) {
		trace.entities.push({ id: "index", type: "observation", kind: "copilot.index", title: "工作台索引", attributes: index, sequence: 0,
			evidence: [{ path: database, pointer: "ItemTable/chat.ChatSessionStore.index/entries/" + session, projected: true, raw: JSON.stringify(index) }] });
	}
	if (entry.resource) {
		const log = new Replay(entry.resource, await ctx.files.text(entry.resource));
		if (log.issue) trace.diagnostics.push(log.issue);
		if (log.state?.sessionId && log.state.sessionId !== session) {
			trace.diagnostics.push({ message: "正文会话标识与文件名不符，已停止关联", severity: "error", evidence: log.evidence(["sessionId"]) });
			yield trace;
			return;
		}
		if (log.state) {
			if (!Array.isArray(log.state.requests)) trace.diagnostics.push({ message: "工作台快照缺少请求列表" });
			if (log.state.version !== 3) trace.diagnostics.push({ message: "工作台快照版本与已验证格式不同，仅解释已知字段" });
			conversation(trace, log);
		}
	}
	if (edit) {
		try {
			await edits(trace, ctx, edit);
		} catch {
			ctx.signal.throwIfAborted();
			trace.diagnostics.push({ message: "无法还原编辑状态", evidence: [{ path: edit }] });
		}
	}
	yield trace;
}

export default definePlugin({
	id: "vscode-copilot", name: "VS Code Copilot", apiVersion: 1, version: "1.0.0", source: { discover, open },
	contributes: {
		fields: ["toolId", "toolCallId", "model", "roundId", "requestId", "responseKind", "subAgentInvocationId", "mode"]
			.map(id => ({ id, title: id, type: "string", searchable: true })),
		columns: [{ id: "tool", title: "工具", field: "toolId" }],
		inspectors: [{ id: "source", title: "工作台记录", type: "properties", fields: ["requestId", "responseKind", "roundId", "subAgentInvocationId"] }],
		metrics: [
			{ id: "tokens.input", title: "输入", unit: "token", mode: "gauge", aggregation: "last" },
			{ id: "tokens.output", title: "累计输出", unit: "token", mode: "cumulative", aggregation: "last" },
			{ id: "tokens.cached", title: "缓存输入", unit: "token", mode: "gauge", aggregation: "last" },
			{ id: "copilot.lastOutput", title: "末次输出", unit: "token", mode: "gauge", aggregation: "last" },
		],
		tracks: [{ id: "model", title: "模型轮次", type: "span", kind: "model" },
			{ id: "output", title: "累计输出", type: "counter", metric: "tokens.output" }],
	},
});
