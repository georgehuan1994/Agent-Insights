import { localSemantics } from "./semantics.js";
import { localized, localizePreview, phrase, translations } from "./translations.js";
import { fileURLToPath } from "node:url";
import type { IEntity, IEntryPoint, IPluginContext, IResource, ISessionDescriptor } from "@agent-insights/sdk";
import { caption } from "./caption.js";
import { conversation, responseStatus } from "./conversation.js";
import { displayFields, type TTrace } from "./facts.js";
import { edits, resource } from "./edits.js";
import { count, list, record, Replay, type TRecordData } from "./replay.js";
import { visible } from "./sdk-display.js";

/** 同一 VS Code 工作区或空窗口下的本地会话文件 */
interface IWorkspace {
	/** 按会话 ID 选定的正文，同名操作日志优先于旧快照 */
	files: Map<string, IResource>;

	/** 按会话 ID 查找编辑状态，如 `workspaceStorage/demo/chatEditingSessions/chat-1/state.json` */
	edits: Map<string, string>;
}

/**
 * 读取项目目录或多根工作区配置文件的位置，保留远程工作区 URI
 * @param ctx VS Code 用户目录的只读服务
 * @param scope 窗口的相对存储路径，如 `workspaceStorage/demo`
 */
async function workspaceName(ctx: IPluginContext, scope: string): Promise<string> {
	if (scope === "globalStorage") return "空窗口";
	try {
		const data = await ctx.json(scope + "/workspace.json");
		const location = data?.folder ?? data?.workspace;
		if (typeof location === "string" && location.startsWith("file:///")) return fileURLToPath(location);
		return resource(location) ?? scope;
	} catch {
		ctx.signal.throwIfAborted();
		return scope;
	}
}

/**
 * 只读查询工作台的会话索引，兼容 SQLite 文本和字节字段
 * @param ctx VS Code 用户目录的只读服务
 * @param path 当前窗口的数据库，如 `workspaceStorage/demo/state.vscdb`
 * @returns 按会话标识索引的元数据，缺失或损坏时由文件预览补充
 */
async function readIndex(ctx: IPluginContext, path: string): Promise<TRecordData> {
	try {
		const [row] = await ctx.sqlite.openReadonly(path, "SELECT value FROM ItemTable WHERE key = ?", ["chat.ChatSessionStore.index"]);
		if (!row) return {};
		const value = row.value;
		const index = JSON.parse(typeof value === "string" ? value : Buffer.from(value).toString("utf8"));
		if (index?.version === 1) return record(index.entries);
	} catch {
		ctx.signal.throwIfAborted();
	}
	return {};
}

/**
 * 从会话正文枚举 VS Code 本地聊天，排除空白草稿和其他提供方的索引占位
 * @param ctx 当前数据根的只读服务
 */
export async function* discoverLocal(ctx: IPluginContext): AsyncGenerator<ISessionDescriptor> {
	const spaces = new Map<string, IWorkspace>();
	for (const root of ["workspaceStorage/*", "globalStorage"]) {
		const folder = root === "globalStorage" ? "emptyWindowChatSessions" : "chatSessions";
		for await (const file of ctx.files.glob(root + "/" + folder + "/*.json*")) {
			if (!/^.+\.jsonl?$/.test(file.name)) continue;
			const scope = file.key.split("/").slice(0, -2).join("/");
			const space: IWorkspace = spaces.get(scope) ?? { files: new Map(), edits: new Map() };
			spaces.set(scope, space);

			// 同名 JSON 是旧快照，不能与已经包含初始对象的 JSONL 拼接
			const key = file.name.replace(/\.jsonl?$/, "");
			if (!space.files.has(key) || file.name.endsWith(".jsonl")) space.files.set(key, file);
		}

		// 编辑记录仅补充同一窗口的正文，不能独立证明聊天存在
		for await (const file of ctx.files.glob(root + "/chatEditingSessions/*/state.json")) {
			const parts = file.key.split("/");
			spaces.get(parts.slice(0, -3).join("/"))?.edits.set(parts.at(-2)!, file.key);
		}
	}

	for (const [scope, space] of spaces) {
		const workspace = await workspaceName(ctx, scope);
		const database = scope + "/state.vscdb";
		const rows = await readIndex(ctx, database);
		for (const [session, file] of space.files) {
			const row = Object.hasOwn(rows, session) ? record(rows[session]) : undefined;
			if (row?.isExternal === true) continue;

			// 初始对象中的 requests 往往为空，必须先重放后续追加，截断的前缀不能证明是空会话
			const limit = 128 * 1024;
			let preview: Replay;
			try {
				const raw = await ctx.files.text(file.key, limit);
				preview = new Replay(ctx.evidence(file.key), raw);
			} catch {
				ctx.signal.throwIfAborted();
				continue;
			}
			const state = preview.state;
			const requests = list(state?.requests);
			const complete = file.size <= limit && !preview.issue;

			// 索引可能仍把刚发送首条请求的聊天标为空白，正文已有请求时以正文为准
			if (!requests.length && (row?.isEmpty === true || complete && Array.isArray(state?.requests))) continue;
			if (complete && requests.length && requests.every(item => typeof item?.agent?.id === "string"
				&& !/^github\.copilot(?:\.|$)/i.test(item.agent.id))) continue;

			// 文件名只在窗口内唯一，索引或正文身份冲突时禁止关联编辑记录
			const id = scope + "/" + session;
			const notice = row?.sessionId && row.sessionId !== session ? localized("notice", "indexKeyAndSessionIdDiffer")
				: state?.sessionId && state.sessionId !== session ? localized("notice", "sessionIdDiffersFromFileName") : undefined;

			// 沿用工作台标题和最近消息时间，缺失时只用可展示的正文和已知的时间戳
			const first = requests.find(item => item && !item.isSystemInitiated)?.message;
			const indexedTitle = caption(visible(row?.title));
			const title = indexedTitle ?? caption(visible(state?.customTitle)) ?? caption(visible(first?.text ?? first)) ?? session;
			const updatedAt = count(row?.lastMessageDate) ?? count(row?.timing?.lastRequestStarted)
				?? (complete ? count(requests.at(-1)?.timestamp) : undefined) ?? file.mtime;
			yield { id, label: { raw: title }, workspace, client: "VS Code", updatedAt, ...notice,
				entries: notice ? [] : [{ id, resource: file.key, data: displayFields({ session, database: row ? database : undefined, edit: space.edits.get(session) }) }] };
		}
	}
}

/**
 * 重放已选工作台会话，核对正文身份后再关联同一窗口的编辑状态
 * @param ctx 会话所在的 VS Code 用户目录服务
 * @param entry 目录发现时登记的工作台入口
 */
export async function openLocal(ctx: IPluginContext, entry: IEntryPoint): Promise<TTrace> {
	const path = await ctx.files.resolve(entry);
	const { session, database, edit } = record(entry.data);
	const raw = await ctx.files.text(path);
	const log = new Replay(ctx.evidence(path), raw);
	const trace: TTrace = { actors: [], entities: [], references: [], relations: [], artifacts: [], revisions: [], measurements: [], diagnostics: [] };
	if (log.issue) trace.diagnostics.push(log.issue);
	if (log.state?.sessionId && log.state.sessionId !== session) {
		trace.diagnostics.push({ ...localized("message", "sessionIdDiffersFromFileName2"), severity: "error", evidence: log.evidence(["sessionId"]) });
		return trace;
	}
	if (!Array.isArray(log.state?.requests)) {
		trace.diagnostics.push({ ...localized("message", "workbenchSnapshotLacksRequests"), evidence: [ctx.evidence(path)] });
		return trace;
	}

	// 打开时重新只读核验索引，避免把目录发现时的旧读数签入本次快照
	const rows = database ? await readIndex(ctx, database) : {};
	const row = Object.hasOwn(rows, session) ? record(rows[session]) : undefined;
	if (row && !row.isExternal && (!row.sessionId || row.sessionId === session)) {
		const index = { sessionId: session, title: caption(visible(row.title)), timing: row.timing,
			lastMessageDate: row.lastMessageDate, hasPendingEdits: row.hasPendingEdits, lastResponseState: row.lastResponseState };
		const status = responseStatus(index.lastResponseState);
		const preview = [status && "索引记录的响应状态为" + translations[status].zh,
			index.hasPendingEdits === true ? "有待处理编辑" : index.hasPendingEdits === false ? "无待处理编辑" : undefined];
		const attributes = { ...index, sourceType: "chat.ChatSessionStore.index", ...(status && localized("responseStatus", status)),
			preview: preview.filter(Boolean).join(" · ") || index.title,
			...localized("explanation", "vsCodeUsesThisIndexSnapshot") };
		const entity: IEntity = { scope: { stream: entry.id, segment: entry.id, history: "current" }, id: "index", type: "observation" as const, kind: "copilot.index", ...localized("title", "workbenchIndex"), attributes, sequence: 0,
			evidence: [{ ...ctx.evidence(database), logicalPointer: "ItemTable/chat.ChatSessionStore.index/entries/" + session, projected: true, raw: JSON.stringify(index) }] };
		localizePreview(entity, undefined, status ? phrase("indexResponse", { status: { key: status } }) : undefined,
			typeof index.hasPendingEdits === "boolean" ? phrase(index.hasPendingEdits ? "pendingEdits" : "noPendingEdits2") : undefined);
		displayFields(attributes);
		trace.entities.push(entity);
	}
	if (log.state?.version !== 3) trace.diagnostics.push({ evidence: [], ...localized("message", "unexpectedWorkbenchSnapshotVersionOnlyKnown") });
	conversation(trace, log, ctx.image);

	// 编辑状态损坏时仍保留对话和工具证据
	if (edit) {
		try {
			await edits(trace, ctx, edit, log);
		} catch {
			ctx.signal.throwIfAborted();
			trace.diagnostics.push({ ...localized("message", "cannotRestoreEditState"), evidence: [ctx.evidence(edit)] });
		}
	}
	ctx.signal.throwIfAborted();
	localSemantics(trace, entry);
	return trace;
}
