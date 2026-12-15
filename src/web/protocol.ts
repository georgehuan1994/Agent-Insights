import type { ISessionInfo } from "../codex/catalog.js";
import type { IReplay } from "../replay/model.js";

/** 物理位置只在已选会话的来源里返回，列表只传分支 ID */
export type TSessionRow = Omit<ISessionInfo, "branches"> & {
	/** 当前逻辑线程可选的物理 rollout ID */
	branches: string[];
};

export interface IDirectory {
	/** 可供选择的本机线程 */
	items: TSessionRow[];
	/** 数据库不可用，列表来自回退索引 */
	degraded: boolean;
	/** 启动终端所在的线程 */
	current?: string;
}

export interface ILoaded {
	/** 与本次解析绑定的原文标识 */
	snapshot: string;
	/** 不含原始行文本的对话与来源 */
	replay: IReplay;
}

export interface ISearchResult {
	/** 条目键对应的第一条命中行 */
	matches: Record<string, number>;
}

export interface IChangeResult {
	/** 所选快照依赖的源文件是否发生变化 */
	changed: boolean;
}
