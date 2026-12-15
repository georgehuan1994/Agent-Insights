import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import type { ICatalog, ISessionInfo } from "../codex/catalog.js";
import { protectLine } from "../replay/privacy.js";
import { agentMeta, scanClaude, type IClaudeFile } from "./source.js";

interface IPreview {
	/** 首条可识别的工作目录，不反推转义后的 projects 目录名 */
	cwd?: string;
	/** 最近采样到的用户命名 */
	custom?: string;
	/** 最近采样到的自动命名 */
	auto?: string;
	/** 仅无标题时采用首个真实提问的短文本 */
	prompt?: string;
}

/**
 * 与回放共享遮盖机制，标题额外拒绝短口令和方向控制符
 * @param value 标题或提问候选
 */
function caption(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (/(?:api[_-]?key|password|access_token|refresh_token|authorization|cookie)["']?\s*[:=]/i.test(text)
		|| /(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}/i.test(text)
		|| protectLine(JSON.stringify({ text })).masked) return "";
	return text.length > 100 ? text.slice(0, 99) + "…" : text;
}

/**
 * 跳过工具回执、压缩摘要和本地命令生成的伪用户文本
 * @param value 用户事件的 message 字段
 */
function question(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || !("content" in value)) return;
	const parts = typeof value.content === "string" ? [{ type: "text", text: value.content }] : value.content;
	if (!Array.isArray(parts)) return;
	let first: string | undefined;
	for (const part of parts) {
		if (part?.type === "tool_result") return;
		if (part?.type === "text" && typeof part.text === "string" && !/^\s*(?:<|$)/.test(part.text)) first ??= part.text;
	}
	if (first) return caption(first);
}

/**
 * 只采纳同一主流的完整行，目录预览失败不影响独立的完整读取和错误定位
 * @param preview 当前会话的预览
 * @param bytes 一段以完整行开头和结尾的字节
 * @param session 主文件名中的 ID
 * @param head 只允许从文件头提取初始问题
 */
function collect(preview: IPreview, bytes: Buffer, session: string, head: boolean): void {
	for (const line of bytes.toString("utf8").split("\n")) {
		if (!line) continue;
		try {
			const row = JSON.parse(line);
			if (row?.sessionId !== session || row.agentId != null) continue;
			if (!preview.cwd && typeof row.cwd === "string") {
				preview.cwd = row.cwd.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
					.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
			}
			if (row.type === "custom-title") preview.custom = caption(row.customTitle);
			if (row.type === "ai-title") preview.auto = caption(row.aiTitle);
			const human = row.origin?.kind === "human" || (!row.origin?.kind && row.turnOrigin === "human");
			if (head && human && row.type === "user" && !row.isMeta && !row.isSidechain && !row.isCompactSummary
				&& !row.toolUseResult && !row.sourceToolAssistantUUID) preview.prompt ??= question(row.message);
		} catch {
			continue;
		}
	}
}

/**
 * 首条消息含大图时扩大头部窗口到首次命名附近，尾部用于补充重命名
 * @param file 主文件的枚举结果
 * @param size 文件字节数
 */
function sample(file: IClaudeFile, size: number): IPreview {
	const fd = openSync(file.path, "r");
	try {
		const preview: IPreview = {};
		const chunk = 128 * 1024;
		const buffer = Buffer.allocUnsafe(Math.min(5 * chunk, size));
		let position = 0;
		let filled = 0;
		// 跨块保留残行，避免把截断的 UTF-8 或 JSON 当作新事件
		while (filled < buffer.length) {
			const foundWorkspace = !!preview.cwd;
			const read = readSync(fd, buffer, filled, Math.min(chunk, buffer.length - filled), filled);
			if (!read) break;
			filled += read;
			const end = filled === size ? filled : buffer.lastIndexOf(10, filled - 1) + 1;
			collect(preview, buffer.subarray(position, end), file.session, true);
			position = end;
			// 首问与命名之间可能还有较长的工具声明，读到工作目录后至多再取一块
			if (preview.cwd && (foundWorkspace || preview.custom || preview.auto)) break;
		}
		if (position < size) {
			const start = Math.max(position, size - 64 * 1024);
			const block = buffer.subarray(0, readSync(fd, buffer, 0, size - start, start));
			const lf = block.indexOf(10);
			if (start === position) collect(preview, block, file.session, false);
			else if (lf >= 0) collect(preview, block.subarray(lf + 1), file.session, false);
		}
		return preview;
	} finally {
		closeSync(fd);
	}
}

/**
 * 根据实际文件时间排序，时间相同则稳定按逻辑 ID 排列
 * @param left 前一条记录
 * @param right 后一条记录
 */
function byActivity(left: ISessionInfo, right: ISessionInfo): number {
	return right.updated - left.updated || left.id.localeCompare(right.id);
}

/**
 * 枚举 Claude Code 会话，主流采样标题，独立子流仅用元数据和对应主流的工作目录
 * @param home Claude Code 配置根目录
 */
export function readClaudeCatalog(home: string): ICatalog {
	const catalog = new Map<string, ISessionInfo>();
	const projects = new Map<string, string>();
	for (const file of scanClaude(home)) {
		const { id, path, agentId } = file;
		const duplicate = catalog.get(id);
		if (duplicate) {
			// 不允许同一请求 ID 任意选择不同项目下的副本
			duplicate.branches = [];
			duplicate.preferred = undefined;
			duplicate.cwd = "";
			duplicate.name = "Claude Code · " + id.slice(0, 8);
			continue;
		}
		try {
			const stat = lstatSync(path);
			if (!stat.isFile()) continue;
			const preview = agentId ? undefined : sample(file, stat.size);
			const name = agentId
				? (agentMeta(file)?.type ?? "Agent") + " · " + agentId.slice(-6)
				: preview?.custom || preview?.auto || preview?.prompt || "Claude Code · " + id.slice(0, 8);
			projects.set(id, file.project);
			catalog.set(id, {
				id, name, cwd: preview?.cwd ?? "", updated: Math.floor(stat.mtimeMs),
				archived: false, child: !!agentId, parent: agentId ? file.session : undefined,
				branches: [{ id, path }], preferred: id,
			});
		} catch {
			// 文件可能在扫描后被移走，保留其他可读会话
			continue;
		}
	}
	const items = [...catalog.values()];
	for (const item of items) {
		if (item.parent && item.preferred && projects.get(item.id) === projects.get(item.parent)) {
			item.cwd = catalog.get(item.parent)?.cwd ?? "";
		}
	}
	return { items: items.sort(byActivity), degraded: false };
}
