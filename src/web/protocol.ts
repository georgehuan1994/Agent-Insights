import type { ISessionInfo } from "../codex/catalog.js";
import type { IReplay } from "../replay/model.js";

/** 浏览器会话列表中的单条会话信息 */
export type TSessionRow = Omit<ISessionInfo, "branches"> & {
	/** 当前会话可选的分支 ID 列表，宿主条目使用目录键 */
	branches: string[];
};

/** 会话目录接口返回的列表及索引状态 */
export interface IDirectory {
	/** 当前产品可供浏览的本机会话和子项 */
	items: TSessionRow[];

	/** 是否因部分来源不可用而使用了备用索引或不完整的目录 */
	degraded: boolean;

	/** 启动服务的终端所在的 Codex 线程 ID */
	current?: string;
}

/** 会话详情接口返回的回放快照 */
export interface ILoaded {
	/** 查询原始记录和检查更新时使用的快照 ID */
	snapshot: string;

	/** 省去原始行正文的时间线和来源信息 */
	replay: IReplay;
}

/** 当前快照的搜索结果 */
export interface ISearchResult {
	/** 每个命中条目的定位键及其首个匹配行号 */
	matches: Record<string, number>;
}

/** 快照来源的变更检查结果 */
export interface IChangeResult {
	/** 快照依赖的文件或宿主记录范围是否发生变化 */
	changed: boolean;
}
