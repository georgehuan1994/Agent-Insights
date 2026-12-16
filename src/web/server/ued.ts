import { sessionKey, type THostCatalog, type THostSession } from "../../shared/catalog.js";
import { ReadFailure } from "../../shared/node/errors.js";
import { isRouteId, providerRoutes } from "../../shared/provider.js";
import type { HostDirectory } from "../../ued/catalog.js";
import type { ILoaded, IUedDirectory, TSnapshotResult, TUedRow } from "../protocol.js";
import type { ReplayCache } from "./cache.js";
import { querySnapshot } from "./snapshot.js";

/** UED 接口返回的宿主目录、回放详情或快照查询结果 */
type TUedResult = IUedDirectory | ILoaded | TSnapshotResult;

/**
 * 将宿主会话、窗口或文件追踪入口转换为浏览器目录项
 * @param item 从宿主索引中取得的目录项
 */
function uedRow(item: THostSession): TUedRow {
	// 每个入口只有一个宿主分支，浏览器用它的目录键打开回放
	const { id, name, updated, archived, child, preferred } = item;
	const branches: [string] = [item.branches[0].id];
	const row = { id, name, updated, archived, child, preferred, branches };

	// 侧栏按 cwd 分组，窗口使用启动时间，仅有文件追踪的入口没有工作目录
	switch (item.kind) {
		case "session":
			return { ...row, cwd: item.cwd };
		case "window":
			return { ...row, cwd: item.run };
		case "changes":
			return { ...row, cwd: "" };
	}
}

/**
 * 创建通过宿主索引查询 UED 会话和窗口的请求处理函数
 * @param host 与回放缓存共用的宿主索引，缺省时禁用此来源
 * @param cache 当前服务共享的回放缓存
 */
export function createUedApi(host: HostDirectory | undefined, cache: ReplayCache): (url: URL, signal: AbortSignal) => Promise<TUedResult> {
	const directoryPath = "/api" + providerRoutes.ued.path;
	let catalog: THostCatalog | undefined;

	/**
	 * 列出宿主入口、按目录键打开回放或查询已加载的快照
	 * @param url UED 请求地址，目录路径为 `/api/ued/sessions`
	 * @param signal 客户端断开连接时取消当前请求的等待
	 */
	async function uedApi(url: URL, signal: AbortSignal): Promise<TUedResult> {
		// 未配置宿主索引时关闭 UED 的全部接口
		if (!host) throw new ReadFailure("not-found");

		// 列表立即展示已发现的入口，后台索引继续补充只在窗口日志中出现的会话
		if (url.pathname === directoryPath) {
			catalog = host.catalog();
			return { items: catalog.items.map(uedRow), degraded: false };
		}

		// 尚无目录或打开详情时先等索引就绪，确保直达链接能找到仅见于日志的会话
		const [key, ...queryPath] = url.pathname.slice(directoryPath.length + 1).split("/");
		if (!catalog || queryPath.length === 0) {
			await host.ready();
			catalog = host.catalog();
		}
		if (!key || !isRouteId(key)) throw new ReadFailure("not-found");

		// 宿主目录键可能表示会话或窗口，如 `claude~demo01`、`window~20260102T030405~window-3`
		if (queryPath.length === 0) {
			const item = catalog.items.find(row => row.id === key);
			if (!item) throw new ReadFailure("not-found");

			// 只接受当前入口的唯一分支，加载时将目录键交给宿主索引解析
			const branchId = url.searchParams.get("branch") ?? item.preferred;
			if (!branchId) throw new ReadFailure("choose-branch");
			const branch = item.branches[0];
			if (branch.id !== branchId) throw new ReadFailure("not-found");
			return cache.load({ provider: "ued", branch }, signal);
		}

		// 保留完整的宿主目录键，区分宿主会话与它关联的原生会话
		return querySnapshot(cache, sessionKey("ued", key), queryPath, url.searchParams);
	}

	return uedApi;
}
