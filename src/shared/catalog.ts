import type { TBackend, TProvider } from "./provider.js";

/** 可通过本机文件打开的原生会话分支 */
export interface IFileBranch {
	/** 分支来源类别 */
	kind: "file";

	/** 文件分支标识，Codex 物理 ID 如 `123e4567-e89b-12d3-a456-426614174001` */
	id: string;

	/** 经目录核验的本机文件绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;
}

/** 通过宿主目录键打开的会话或窗口 */
export interface IHostBranch {
	/** 分支来源类别 */
	kind: "host";

	/** 宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3` */
	id: string;
}

/** 会话目录中可单独打开的分支 */
export type TBranch = IFileBranch | IHostBranch;

/** 目录中所有产品共用的展示信息 */
interface ISession {
	/** 产品内的目录标识，可直接用作会话路由中的最后一段 */
	id: string;

	/** 会话列表的显示标题 */
	name: string;

	/** 最近活动时间戳，单位为毫秒 */
	updated: number;
}

/** 原生会话记录中可识别的客户端或适配器名称，避免在列表中公开未经核验的原始字段 */
export type TSessionClient = "UED" | "Claude CLI" | "Claude Desktop" | "Claude SDK"
	| "Codex Desktop" | "Codex CLI" | "Codex ACP" | "Codex SDK" | "Codex Exec" | "VS Code";

/** 两种原生会话都可以按工作目录分组 */
interface ILocalSession extends ISession {
	/** 会话工作目录，如 `D:\Projects\demo`，缺失时为空字符串 */
	cwd: string;

	/** 原生会话记录的来源，如 `Codex Desktop`，无法辨认时省略 */
	client?: TSessionClient;
}

/** 没有可安全打开的文件时保留目录项，禁止设置首选分支 */
interface IUnavailable {
	/** 来源缺失或冲突，候选为空 */
	branches: [];

	/** 无可选文件 */
	preferred?: never;
}

/** 原生主会话或主线程的身份 */
interface IMainSession {
	/** 是否为子会话或子线程 */
	child: false;

	/** 主会话或主线程没有父项 */
	parent?: never;
}

/** Codex 逻辑线程的公共字段 */
interface ICodexSessionBase extends ILocalSession {
	/** 目录中以逻辑线程 ID 索引的产品 */
	provider: "codex";

	/** 是否已归档 */
	archived: boolean;
}

/** Codex 子线程的身份 */
interface ICodexChild {
	/** 是否为子线程 */
	child: true;

	/** 直属父线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`，仅有来源标记时可能未知 */
	parent?: string;
}

/** Codex 线程可打开的文件及首选分支 */
interface ICodexAvailable {
	/** 排除物理 ID 冲突后可打开的文件 */
	branches: [IFileBranch, ...IFileBranch[]];

	/** 唯一候选或状态库指向的物理 ID，无法确定时省略 */
	preferred?: string;
}

/** Codex 逻辑线程，归档与子线程身份相互独立 */
export type TCodexSession = ICodexSessionBase
	& (IMainSession | ICodexChild)
	& (IUnavailable | ICodexAvailable);

/** Claude Code 主会话和子代理的公共字段 */
interface IClaudeSessionBase extends ILocalSession {
	/** 目录标识为主会话 ID 或带代理后缀的组合 ID */
	provider: "claude";

	/** Claude Code 目录不区分归档状态 */
	archived: false;
}

/** Claude Code 子代理的身份，目录标识如 `123e4567-e89b-12d3-a456-426614174000~demo01` */
interface IClaudeChild {
	/** 是否为子代理 */
	child: true;

	/** 所属主会话的 ID */
	parent: string;
}

/** Claude Code 会话或子代理可打开的文件及首选分支 */
interface IClaudeAvailable {
	/** 没有冲突时只允许一个会话文件 */
	branches: [IFileBranch];

	/** 与该文件分支相同的目录标识 */
	preferred: string;
}

/** Claude Code 目录条目，主会话与子代理各自可能出现文件冲突 */
export type TClaudeSession = IClaudeSessionBase
	& (IMainSession | IClaudeChild)
	& (IUnavailable | IClaudeAvailable);

/** 所有宿主目录入口的公共字段 */
interface IHostSessionBase extends ISession {
	/** 通过宿主索引定位的产品 */
	provider: "ued";

	/** 宿主不区分归档状态 */
	archived: false;

	/** 唯一可打开的宿主目录项 */
	branches: [IHostBranch];

	/** 默认打开的目录键，与分支 ID 一致，如 `claude~demo01` */
	preferred: string;
}

/** 宿主目录中的后端会话 */
interface IHostBackendSession extends IHostSessionBase {
	/** 后端会话 */
	kind: "session";

	/** 是否单独列入窗口分组 */
	child: false;

	/** 历史索引中的工作目录，未记录时为空字符串 */
	cwd: string;
}

/** 宿主目录中的独立窗口 */
interface IHostWindow extends IHostSessionBase {
	/** 宿主启动期间的独立窗口 */
	kind: "window";

	/** 是否单独列入窗口分组 */
	child: true;

	/** 宿主启动时间，如 `20260102T030405` */
	run: string;
}

/** 宿主目录中仅含文件追踪的入口 */
interface IHostChanges extends IHostSessionBase {
	/** 仅有文件追踪的入口，如 `changes~demo01` */
	kind: "changes";

	/** 是否单独列入窗口分组 */
	child: false;
}

/** 按入口类别区分的宿主目录条目 */
export type THostSession = IHostBackendSession | IHostWindow | IHostChanges;

/** 同一时刻按目录 ID 排序的原生会话 */
type TNativeSession = TCodexSession | TClaudeSession;

/** 通过产品标识区分候选来源和列表分组的会话目录项 */
export type TSessionInfo = TNativeSession | THostSession;

/** Codex 会话目录，状态库不可用时允许退回文件扫描 */
export type TCodexCatalog = {
	/** 目录所属产品 */
	provider: "codex";

	/** 逻辑线程及其物理分支 */
	items: TCodexSession[];

	/** 是否缺少状态库中的会话元数据 */
	degraded: boolean;
};

/** Claude Code 主会话与子代理目录 */
export type TClaudeCatalog = {
	/** 目录所属产品 */
	provider: "claude";

	/** 主会话和子代理 */
	items: TClaudeSession[];

	/** 文件枚举不依赖状态库 */
	degraded: false;
};

/** 宿主历史、窗口与文件追踪入口组成的目录 */
export type THostCatalog = {
	/** 目录所属产品 */
	provider: "ued";

	/** 当前已发现的宿主入口 */
	items: THostSession[];

	/** 后台索引进度独立于目录降级标识 */
	degraded: false;
};

/** 每份目录只包含同一产品的会话 */
export type TCatalog = TCodexCatalog | TClaudeCatalog | THostCatalog;

/** 已核准的加载目标 */
export type TSelectedTarget = {
	/** 文件所属的原生产品 */
	provider: TBackend;

	/** 目录中的逻辑线程或 Claude 会话标识 */
	id: string;

	/** 已匹配的文件分支 */
	branch: IFileBranch;
} | {
	/** 目标所属的宿主产品 */
	provider: "ued";

	/** 已匹配的宿主目录项 */
	branch: IHostBranch;
};

/**
 * 按最近活动时间降序比较原生会话，时间相同时按目录 ID 升序比较
 * @param left 第一条 Codex 或 Claude Code 会话
 * @param right 同一目录中的第二条会话
 */
export function byActivity(left: TNativeSession, right: TNativeSession): number {
	return right.updated - left.updated || left.id.localeCompare(right.id);
}

/**
 * 生成服务端按产品隔离的会话键，快照查询仍需另外核验令牌
 * @param provider 请求路由所属产品
 * @param id 逻辑线程、Claude 会话或宿主目录标识
 * @returns Codex 沿用线程 ID，其他产品加前缀，如 `ued:claude~demo01`
 */
export function sessionKey(provider: TProvider, id: string): string {
	return provider === "codex" ? id : provider + ":" + id;
}
