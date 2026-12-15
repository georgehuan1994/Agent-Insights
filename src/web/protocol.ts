import type { ISessionInfo } from "../codex/catalog.js";
import type { IReplay } from "../replay/model.js";

/** 浏览器会话列表中的单条会话信息 */
export type TSessionRow = Omit<ISessionInfo, "branches"> & {
	/**
	 * 当前会话可选的分支 ID 列表
	 * Codex 使用物理 ID，如 `123e4567-e89b-12d3-a456-426614174001`，UED 使用目录键，如 `claude~demo01`
	 */
	branches: string[];
};

/** 会话目录接口返回的列表及索引状态 */
export interface IDirectory {
	/** 当前产品可供浏览的本机会话和子项 */
	items: TSessionRow[];

	/** 是否因部分来源不可用而使用了备用索引或不完整的目录 */
	degraded: boolean;

	/** 启动服务的终端所在的 Codex 逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`，未在目录中匹配时省略 */
	current?: string;
}

/** 会话详情接口返回的回放快照 */
export interface ILoaded {
	/** 查询记录和检查更新时使用的快照 ID，如 `123e4567-e89b-42d3-a456-426614174003` */
	snapshot: string;

	/** 省去原始行正文的时间线和来源信息 */
	replay: IReplay;
}

/** 当前快照的搜索结果 */
export interface ISearchResult {
	/** 条目定位键到首个匹配行号的映射，如 `{"A-12-1":12}` */
	matches: Record<string, number>;
}

/** 快照来源的变更检查结果 */
export interface IChangeResult {
	/** 快照依赖的文件或宿主记录范围是否发生变化 */
	changed: boolean;
}
