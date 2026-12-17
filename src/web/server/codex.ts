import { readCatalog } from "../../codex/catalog.js";
import { sessionKey, type TCodexCatalog, type TCodexSession } from "../../shared/catalog.js";
import { ReadFailure } from "../../shared/node/errors.js";
import { isRouteId, providerRoutes } from "../../shared/provider.js";
import type { ICodexDirectory, ILoaded, TCodexRow, TSnapshotResult } from "../protocol.js";
import type { ReplayCache } from "./cache.js";
import { querySnapshot } from "./snapshot.js";

/** Codex 接口返回的线程目录、回放详情或快照查询结果 */
type TCodexResult = ICodexDirectory | ILoaded | TSnapshotResult;

/**
 * 将 Codex 逻辑线程转换为浏览器目录项，保留所有可选的物理分支 ID
 * @param item 线程目录中的主线程或子线程
 */
function codexRow(item: TCodexSession): TCodexRow {
	// 目录只公开物理 ID，文件路径留在服务端用于加载
	const { id, name, updated, cwd, archived, preferred, client } = item;
	const branches = item.branches.map(branch => branch.id);
	const row = { id, name, updated, cwd, archived, preferred, branches, client };

	// 子线程可能只有来源标记，无法确定父线程 ID
	if (item.child) return { ...row, child: true, parent: item.parent };
	return { ...row, child: false };
}

/**
 * 创建在当前服务内复用 Codex 线程目录的请求处理函数
 * @param home Codex 数据根目录，如 `D:\.codex`
 * @param cache 当前服务共享的回放缓存
 * @param createdByUed 查询 UED 新建的线程 ID，未启用宿主目录时省略
 */
export function createCodexApi(home: string, cache: ReplayCache, createdByUed?: (preview: boolean) => Promise<ReadonlySet<string> | undefined>):
	(url: URL, signal: AbortSignal) => Promise<TCodexResult> {
	const directoryPath = "/api" + providerRoutes.codex.path;
	let catalog: TCodexCatalog | undefined;

	/**
	 * 列出逻辑线程、打开指定物理分支或查询已加载的快照
	 * @param url Codex 请求地址，目录路径为 `/api/sessions`
	 * @param signal 客户端断开连接时取消当前请求的等待
	 */
	async function codexApi(url: URL, signal: AbortSignal): Promise<TCodexResult> {
		// 请求列表时刷新目录，直接打开线程时按需读取一次
		const listing = url.pathname === directoryPath;
		if (listing || !catalog) catalog = readCatalog(home);

		// 状态库不可用时返回降级标记，启动终端的线程必须在目录中才能作为当前线程
		if (listing) {
			const { items: threads, degraded } = catalog;
			const items = threads.map(codexRow);
			const current = process.env.CODEX_THREAD_ID;
			const directory: ICodexDirectory = { items, degraded, current: items.find(item => item.id === current)?.id };

			// 原生来源缺失或只标明通用适配器时，可按宿主的新建响应核对，保留已知的其他客户端
			const candidates = items.filter(item => !item.client || item.client === "Codex ACP");
			if (createdByUed && candidates.length) {
				const created = await createdByUed(url.searchParams.get("preview") === "1");
				if (!created) return { ...directory, clientsPending: true };

				// 直属子线程也可通过已核实的父线程确定所属宿主
				for (const row of candidates) {
					if (created.has(row.id) || (row.parent && created.has(row.parent))) row.client = "UED";
				}
			}
			return directory;
		}

		// 路径中的 ID 表示逻辑线程，目录后多出的斜杠会产生无效的空 ID
		const [threadId, ...queryPath] = url.pathname.slice(directoryPath.length + 1).split("/");
		if (!threadId || !isRouteId(threadId)) throw new ReadFailure("not-found");

		// 仅有名称索引的线程可以展示，但没有可供回放的文件
		if (queryPath.length === 0) {
			const item = catalog.items.find(row => row.id === threadId);
			if (!item || !item.branches.length) throw new ReadFailure("not-found");

			// 多个物理文件可能属于同一逻辑线程，未指定分支时只接受目录确认的首选值
			const physicalId = url.searchParams.get("branch") ?? item.preferred;
			if (!physicalId) throw new ReadFailure("choose-branch");

			// 只使用目录中与物理 ID 匹配的文件，快照仍归属于逻辑线程
			const branch = item.branches.find(candidate => candidate.id === physicalId);
			if (!branch) throw new ReadFailure("not-found");
			return cache.load({ provider: "codex", id: threadId, branch }, signal);
		}

		// 后续查询由逻辑线程 ID 和快照令牌共同定位
		return querySnapshot(cache, sessionKey("codex", threadId), queryPath, url.searchParams);
	}

	return codexApi;
}
