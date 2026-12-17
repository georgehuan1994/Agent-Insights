import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { byActivity, type TClaudeCatalog, type TClaudeSession, type TSessionClient } from "../shared/catalog.js";
import { protectLine } from "../shared/privacy.js";
import { agentMeta, scanClaude, type IMainFile } from "./source.js";

/** Claude Code 主会话的目录预览信息 */
interface IPreview {
	/** 会话的工作目录，如 `D:\demo`，已去除 Windows 扩展路径前缀 */
	cwd?: string;

	/** 主会话头部首次声明的客户端入口，如 `universe-editor`，仅用于查表 */
	entrypoint?: string;

	/** 用户自定义的会话标题 */
	custom?: string;

	/** 系统自动生成的会话标题 */
	auto?: string;

	/** 用户首次提问的文本摘要 */
	prompt?: string;
}

// 入口可由调用方自定义，目录只展示已识别的名称，避免透传任意文本
const clients = new Map<string, TSessionClient>([
	["universe-editor", "UED"],
	["cli", "Claude CLI"],
	["sdk-cli", "Claude CLI"],
	["sdk-ts", "Claude SDK"],
	["sdk-py", "Claude SDK"],
	["claude-desktop", "Claude Desktop"],
	["claude-desktop-3p", "Claude Desktop"],
	["claude-vscode", "VS Code"],
]);

/**
 * 将候选文本转换为可供会话列表展示的简短标题
 * @param value 候选标题或用户提问
 * @returns 处理后的标题，内容不可用时返回空字符串
 */
function caption(value: unknown): string {
	// 非字符串内容无法作为会话标题
	if (typeof value !== "string") return "";

	// 将控制字符、方向控制符和连续空白替换为单个空格，并去除首尾空白
	const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();

	// 过滤疑似凭据以及命中回放遮盖规则的文本
	if (/(?:api[_-]?key|password|access_token|refresh_token|authorization|cookie)["']?\s*[:=]/i.test(text)
		|| /(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}/i.test(text)
		|| protectLine(JSON.stringify({ text })).masked) return "";

	// 超出长度限制时截取前 99 个 UTF-16 码元，并在末尾添加省略号
	return text.length > 100 ? text.slice(0, 99) + "…" : text;
}

/**
 * 从用户消息中提取可作标题的首段提问
 * @param value 用户事件的 message 字段
 * @returns 清理后的提问，未找到合适的文本块时返回 undefined
 */
function question(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || !("content" in value)) return;

	// 将纯文本和分块消息统一为内容块列表
	const parts = typeof value.content === "string" ? [{ type: "text", text: value.content }] : value.content;
	if (!Array.isArray(parts)) return;
	let first: string | undefined;

	// 跳过空白文本和以标记开头的内容，整条消息中只要含有工具回执就放弃提取
	for (const part of parts) {
		if (part?.type === "tool_result") return;
		if (part?.type === "text" && typeof part.text === "string" && !/^\s*(?:<|$)/.test(part.text)) first ??= part.text;
	}
	if (first) return caption(first);
}

/**
 * 从采样到的会话记录中补充目录预览信息
 * @param preview 当前会话的预览
 * @param bytes 一段以完整行开头和结尾的字节
 * @param session 主文件名中去掉扩展名的会话 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @param head 是否正在读取文件头部
 */
function collect(preview: IPreview, bytes: Buffer, session: string, head: boolean): void {
	for (const line of bytes.toString("utf8").split("\n")) {
		if (!line) continue;
		try {
			const row = JSON.parse(line);

			// 仅采纳属于当前主会话的记录，排除其他会话和子代理
			if (row?.sessionId !== session || row.agentId != null) continue;

			// 只取主线头部的首次入口，避免将中途接续或尾部重命名的客户端误作来源
			if (head && !row.isSidechain && typeof row.entrypoint === "string" && row.entrypoint.trim()) {
				preview.entrypoint ??= row.entrypoint;
			}

			// 从记录中读取首个可用工作目录，去掉 Windows 扩展路径前缀
			if (!preview.cwd && typeof row.cwd === "string") {
				preview.cwd = row.cwd.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
					.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
			}

			// 分别保留采样范围内最后一次自定义命名和自动命名
			if (row.type === "custom-title") preview.custom = caption(row.customTitle);
			if (row.type === "ai-title") preview.auto = caption(row.aiTitle);

			// 仅在文件头查找真人首问，排除摘要、旁支和工具回执
			const human = row.origin?.kind === "human" || (!row.origin?.kind && row.turnOrigin === "human");
			if (head && human && row.type === "user" && !row.isMeta && !row.isSidechain && !row.isCompactSummary
				&& !row.toolUseResult && !row.sourceToolAssistantUUID) preview.prompt ??= question(row.message);
		} catch {
			// 预览时跳过损坏的行，打开完整会话时再报告读取错误
			continue;
		}
	}
}

/**
 * 采样主会话文件的首尾记录，生成目录预览信息
 * @param file 主文件的枚举结果
 * @param size 文件字节数
 */
function sample(file: IMainFile, size: number): IPreview {
	const fd = openSync(file.path, "r");
	try {
		const preview: IPreview = {};

		// 首条消息可能含有大图，允许分块读取最多 640 KiB 的文件头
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

		// 从未处理的尾部最多取 64 KiB 补充最近的重命名，跳过开头可能截断的行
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
 * 构建按最近活动时间排列的 Claude Code 会话目录
 * @param home Claude Code 配置根目录，如 `D:\.claude`
 */
export function readClaudeCatalog(home: string): TClaudeCatalog {
	const catalog = new Map<string, TClaudeSession>();
	const projects = new Map<string, string>();
	for (const file of scanClaude(home)) {
		const { id, path } = file;
		const relation = file.kind === "agent" ? { child: true, parent: file.session } as const : { child: false } as const;
		const duplicate = catalog.get(id);
		if (duplicate) {
			// 同一标识对应多个副本时清空分支和预览，避免打开错误的项目
			catalog.set(id, { provider: "claude", id, name: "Claude Code · " + id.slice(0, 8),
				cwd: "", updated: duplicate.updated, archived: false, ...relation, branches: [] });
			continue;
		}
		try {
			const stat = lstatSync(path);
			if (!stat.isFile()) continue;

			// 仅采样主会话正文，子代理名称取自元数据
			const preview = file.kind === "main" ? sample(file, stat.size) : undefined;
			const client = preview?.entrypoint && clients.get(preview.entrypoint);

			// 主会话依次使用自定义标题、自动标题、首问和会话 ID 缩写
			const name = file.kind === "agent"
				? (agentMeta(file)?.type ?? "Agent") + " · " + file.agentId.slice(-6)
				: preview?.custom || preview?.auto || preview?.prompt || "Claude Code · " + id.slice(0, 8);
			projects.set(id, file.project);
			catalog.set(id, {
				provider: "claude", id, name, cwd: preview?.cwd ?? "", updated: Math.floor(stat.mtimeMs),
				...(client ? { client } : {}),
				archived: false, ...relation, branches: [{ kind: "file", id, path }], preferred: id,
			});
		} catch {
			// 文件可能在扫描后被移走，保留其他可读会话
			continue;
		}
	}

	// 子代理沿用同一项目中主会话的目录和来源，孤立或存在冲突的文件不继承
	const items = [...catalog.values()];
	for (const item of items) {
		if (!item.child || !item.preferred || projects.get(item.id) !== projects.get(item.parent)) continue;
		const parent = catalog.get(item.parent);
		if (!parent?.preferred) continue;
		item.cwd = parent.cwd;
		if (parent.client) item.client = parent.client;
	}
	return { provider: "claude", items: items.sort(byActivity), degraded: false };
}
