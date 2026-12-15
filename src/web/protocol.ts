import type { TProvider } from "../shared/provider.js";
import type { TSessionInfo, THostSession } from "../shared/catalog.js";
import type { TDisplayReplay } from "../shared/replay.js";

/** 按目录项的具体分支投影，隐藏产品标记、文件路径和宿主内部分类 */
type TPublicRow<S extends TSessionInfo> = S extends TSessionInfo ? Pick<S, "id" | "name" | "updated" | "child" | "archived" | "preferred"> & {
	/** 工作目录或窗口启动时间，如 `20260102T030405`，缺失时为空字符串 */
	cwd: string;

	/** 仅保留可选择的分支 ID，如 `claude~demo01` */
	branches: S extends THostSession ? [string] : S["provider"] extends "claude"
		? S["branches"] extends [] ? [] : [string]
		: string[];
} & (S extends THostSession ? {
	/** 宿主窗口虽单独分组，但没有父线程 */
	parent?: never;
} : Pick<S, "parent" & keyof S>) : never;

/** 按当前请求路由选择浏览器可见的会话信息 */
export type TSessionRow<P extends TProvider = TProvider> = TPublicRow<Extract<TSessionInfo, {
	/** 当前目录所属产品 */
	provider: P;
}>>;

/** 按请求路由区分目录，产品标识不重复写入响应 */
export type TDirectory<P extends TProvider = TProvider> = P extends "codex" ? {
	/** 当前产品可供浏览的本机会话和子项 */
	items: TSessionRow<"codex">[];

	/** 是否因状态库不可用而退回文件扫描 */
	degraded: boolean;

	/** 启动服务的终端所在的逻辑线程 ID，未在目录中匹配时省略 */
	current?: string;
} : P extends "claude" | "ued" ? {
	/** 本产品已枚举的会话或窗口 */
	items: TSessionRow<P>[];

	/** 仅 Codex 目录可能降级 */
	degraded: false;

	/** 没有启动终端的线程标记 */
	current?: never;
} : never;

/** 会话详情接口返回的回放快照 */
export interface ILoaded {
	/** 查询记录和检查更新时使用的快照 ID，如 `123e4567-e89b-42d3-a456-426614174003` */
	snapshot: string;

	/** 省去原始行正文的时间线和来源信息 */
	replay: TDisplayReplay;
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
