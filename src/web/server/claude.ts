import { readClaudeCatalog } from "../../claude/catalog.js";
import { sessionKey, type TClaudeCatalog, type TClaudeSession } from "../../shared/catalog.js";
import { ReadFailure } from "../../shared/node/errors.js";
import { isRouteId, providerRoutes } from "../../shared/provider.js";
import type { IClaudeDirectory, ILoaded, TClaudeRow, TSnapshotResult } from "../protocol.js";
import type { ReplayCache } from "./cache.js";
import { querySnapshot } from "./snapshot.js";

/** Claude Code 接口返回的会话目录、回放详情或快照查询结果 */
type TClaudeResult = IClaudeDirectory | ILoaded | TSnapshotResult;

/**
 * 将 Claude Code 主会话或子代理转换为浏览器目录项
 * @param item 从项目目录枚举出的会话或子代理
 */
function claudeRow(item: TClaudeSession): TClaudeRow {
	// 子代理的组合 ID 用于单独打开回放，父会话 ID 用于展示归属
	const { id, name, updated, cwd, archived, client } = item;
	const relation = item.child ? { child: true, parent: item.parent } as const : { child: false } as const;
	const row = { id, name, updated, cwd, archived, client, ...relation };

	// 同一 ID 出现多个副本时保留目录项，只有唯一文件可以作为首选分支
	if (item.preferred === undefined) return { ...row, branches: [] };
	return { ...row, preferred: item.preferred, branches: [item.branches[0].id] };
}

/**
 * 创建在当前服务内复用 Claude Code 会话目录的请求处理函数
 * @param home Claude Code 配置根目录，如 `D:\.claude`，缺省时禁用此来源
 * @param cache 当前服务共享的回放缓存
 */
export function createClaudeApi(home: string | undefined, cache: ReplayCache): (url: URL, signal: AbortSignal) => Promise<TClaudeResult> {
	const directoryPath = "/api" + providerRoutes.claude.path;
	let catalog: TClaudeCatalog | undefined;

	/**
	 * 列出主会话和子代理、打开唯一文件或查询已加载的快照
	 * @param url Claude Code 请求地址，目录路径为 `/api/claude/sessions`
	 * @param signal 客户端断开连接时取消当前请求的等待
	 */
	async function claudeApi(url: URL, signal: AbortSignal): Promise<TClaudeResult> {
		// 未配置 Claude Code 时关闭该产品的全部接口
		if (!home) throw new ReadFailure("not-found");

		// 请求列表时重新扫描项目目录，直接打开会话时按需读取一次
		const listing = url.pathname === directoryPath;
		if (listing || !catalog) catalog = readClaudeCatalog(home);
		if (listing) return { items: catalog.items.map(claudeRow), degraded: false };

		// 子代理使用完整的组合 ID，如 `123e4567-e89b-12d3-a456-426614174000~demo01`
		const [sessionId, ...queryPath] = url.pathname.slice(directoryPath.length + 1).split("/");
		if (!sessionId || !isRouteId(sessionId)) throw new ReadFailure("not-found");

		// 主会话和子代理各有自己的文件，ID 冲突时目录不会提供候选
		if (queryPath.length === 0) {
			const item = catalog.items.find(row => row.id === sessionId);
			if (!item || item.preferred === undefined) throw new ReadFailure("not-found");

			// 省略参数时打开唯一文件，显式传入的分支也必须属于当前目录项
			const branchId = url.searchParams.get("branch") ?? item.preferred;
			if (!branchId) throw new ReadFailure("choose-branch");
			const branch = item.branches[0];
			if (branch.id !== branchId) throw new ReadFailure("not-found");
			return cache.load({ provider: "claude", id: sessionId, branch }, signal);
		}

		// 缓存键带有 claude 前缀，避免与相同 UUID 的 Codex 线程共享快照
		return querySnapshot(cache, sessionKey("claude", sessionId), queryPath, url.searchParams);
	}

	return claudeApi;
}
