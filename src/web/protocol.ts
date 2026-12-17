import type { TSessionClient } from "../shared/catalog.js";
import type { TProvider } from "../shared/provider.js";
import type { TDisplayLine, TDisplayReplay } from "../shared/replay.js";

/** Codex 目录中的一个逻辑线程，可对应多个物理文件 */
export type TCodexRow = {
	/** 逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	id: string;

	/** 线程的显示标题 */
	name: string;

	/** 线程的来源，如 `Codex Desktop`，无法辨认时省略 */
	client?: TSessionClient;

	/** 最近活动时间戳，单位为毫秒，未知时为 0 */
	updated: number;

	/** 线程的工作目录，如 `D:\demo`，未知时为空字符串 */
	cwd: string;

	/** 是否已归档，主线程和子线程均可归档 */
	archived: boolean;

	/** 可选的物理文件 ID，如 `123e4567-e89b-12d3-a456-426614174001`，没有可打开的文件时为空数组 */
	branches: string[];

	/** 唯一候选或状态库指定的物理文件 ID，无法确定时省略 */
	preferred?: string;
} & ({
	/** 是否为子线程 */
	child: false;

	/** 主线程没有父线程 */
	parent?: never;
} | {
	/** 是否为子线程 */
	child: true;

	/** 直属父线程的逻辑 ID，仅有子线程来源标记时可能未知 */
	parent?: string;
});

/** Codex 目录接口 `/api/sessions` 返回的线程列表 */
export interface ICodexDirectory {
	/** 主线程和子线程，按最近活动时间降序排列 */
	items: TCodexRow[];

	/** 是否因状态库不可用而缺少其中的线程元数据 */
	degraded: boolean;

	/** 是否仍需等待宿主索引核对会话来源，仅首次预览时可能出现 */
	clientsPending?: boolean;

	/** 启动服务的终端所在的逻辑线程 ID，未在目录中匹配时省略 */
	current?: string;
}

/** Claude Code 目录中的主会话或子代理，同一标识最多可打开一个文件 */
export type TClaudeRow = {
	/**
	 * 主会话或子代理的目录标识
	 * 主会话使用会话 ID，如 `123e4567-e89b-12d3-a456-426614174000`
	 * 子代理用 `~` 连接主会话 ID 和代理 ID，如 `123e4567-e89b-12d3-a456-426614174000~demo01`
	 */
	id: string;

	/** 主会话标题或子代理名称 */
	name: string;

	/** 记录会话的客户端，如 `Claude CLI`，无法辨认时省略 */
	client?: TSessionClient;

	/** 会话文件的修改时间戳，单位为毫秒 */
	updated: number;

	/** 主会话的工作目录，如 `D:\demo`，同一项目中的子代理沿用该目录，未知时为空字符串 */
	cwd: string;

	/** 是否已归档，Claude Code 目录固定为未归档 */
	archived: false;
} & ({
	/** 是否为子代理 */
	child: false;

	/** 主会话没有父会话 */
	parent?: never;
} | {
	/** 是否为子代理 */
	child: true;

	/** 所属主会话 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	parent: string;
}) & ({
	/** 多个文件的标识冲突时没有可选分支 */
	branches: [];

	/** 冲突项没有首选分支 */
	preferred?: never;
} | {
	/** 唯一文件的分支 ID，与主会话或子代理的目录标识一致 */
	branches: [string];

	/** 默认打开的唯一分支 ID */
	preferred: string;
});

/** Claude Code 目录接口 `/api/claude/sessions` 返回的会话列表 */
export interface IClaudeDirectory {
	/** 主会话和子代理，按最近活动时间降序排列 */
	items: TClaudeRow[];

	/** 是否因状态库不可用而降级，文件枚举无需状态库 */
	degraded: false;

	/** 没有启动终端的线程标记 */
	current?: never;
}

/** UED 目录中的宿主会话、窗口或文件追踪入口，通过目录键打开 */
export type TUedRow = {
	/** 宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3`，文件追踪如 `changes~demo01` */
	id: string;

	/** 宿主入口的显示标题 */
	name: string;

	/** 最近活动时间戳，单位为毫秒 */
	updated: number;

	/** 是否已归档，UED 目录固定为未归档 */
	archived: false;

	/** 所有宿主入口都没有父线程 */
	parent?: never;

	/** 唯一分支的 ID 与宿主目录键一致 */
	branches: [string];

	/** 默认打开的宿主目录键 */
	preferred: string;
} & ({
	/** 是否单独列入窗口分组 */
	child: true;

	/** 用于窗口分组的宿主启动时间，如 `20260102T030405` */
	cwd: string;
} | {
	/** 是否单独列入窗口分组 */
	child: false;

	/** 宿主会话的工作目录，如 `D:\demo`，未知或仅含文件追踪时为空字符串 */
	cwd: string;
});

/** UED 目录接口 `/api/ued/sessions` 返回的宿主入口列表 */
export interface IUedDirectory {
	/** 已发现的宿主入口，后台索引完成后可能增加仅见于窗口日志的会话 */
	items: TUedRow[];

	/** 是否因状态库不可用而降级，窗口索引进度不影响此值 */
	degraded: false;

	/** 没有启动终端的线程标记 */
	current?: never;
}

/** 按请求路由选择目录响应类型，响应中省略产品标识 */
export type TDirectory<P extends TProvider = TProvider> = {
	/** Codex 逻辑线程目录 */
	codex: ICodexDirectory;

	/** Claude Code 主会话与子代理目录 */
	claude: IClaudeDirectory;

	/** UED 宿主入口目录 */
	ued: IUedDirectory;
}[P];

/** 指定产品目录中单个条目的类型，省略产品时接受三种目录项 */
export type TSessionRow<P extends TProvider = TProvider> = TDirectory<P>["items"][number];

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

/** 已加载快照的变更检查结果、搜索结果或单行记录 */
export type TSnapshotResult = IChangeResult | ISearchResult | TDisplayLine;
