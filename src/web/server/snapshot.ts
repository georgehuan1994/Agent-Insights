import { ReadFailure } from "../../shared/node/errors.js";
import type { TSnapshotResult } from "../protocol.js";
import type { ReplayCache } from "./cache.js";

/**
 * 在指定会话的快照中检查变更、搜索条目或读取单行记录
 * @param cache 当前服务共享的回放缓存
 * @param id 按产品隔离的会话缓存键，如 `ued:claude~demo01`
 * @param path 会话标识之后的路径段，如 `["records", "A", "12"]`
 * @param args 包含快照令牌和可选搜索词的查询参数
 */
export async function querySnapshot(cache: ReplayCache, id: string, path: string[], args: URLSearchParams): Promise<TSnapshotResult> {
	// 所有查询都绑定到已加载的版本，不能用旧行号读取新快照
	const snapshot = args.get("snapshot");
	if (!snapshot) throw new ReadFailure("bad-request");

	// 每种操作只接受约定数量的路径段，末尾多出的斜杠也算一段
	const [action, file, line] = path;
	if (path.length === 1 && action === "changes") {
		return { changed: await cache.changes(id, snapshot) };
	}

	// 拒绝空白和过长的查询，统一按小写文本检索
	if (path.length === 1 && action === "search") {
		const term = args.get("q")?.trim();
		if (!term || term.length > 1024) throw new ReadFailure("bad-request");
		return { matches: await cache.search(id, snapshot, term.toLowerCase()) };
	}

	// 原始记录只能通过快照内的文件短名和从 1 开始的行号定位
	if (path.length === 3 && action === "records" && file && /^[A-Z]+[0-9]*$/.test(file)
		&& line && /^[1-9]\d*$/.test(line) && Number.isSafeInteger(Number(line))) {
		return cache.record(id, snapshot, file, Number(line));
	}
	throw new ReadFailure("not-found");
}
