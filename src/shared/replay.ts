/** 单行记录在快照中的位置与可展示内容 */
interface ILine {
	/** 来源短名，如 `W1`，省略时沿用当前分组的来源 */
	source?: string;

	/** 从 1 开始的物理行号或来源内记录序号 */
	line: number;

	/** 切换记录时显示的页签名称，如 `调用`、`返回` */
	label: string;

	/** 单行原文或遮盖后的 JSON，按需读取时初始为空字符串 */
	raw: string;

	/** 是否有内容已被遮盖 */
	masked: boolean;
}

/** 原生记录保留解压后字节流中的位置 */
interface IPhysicalLine extends ILine {
	/** 行首的字节偏移量 */
	offset: number;

	/** 原生行不经过宿主结构化投影 */
	projected?: never;

	/** 物理行不使用字段路径 */
	location?: never;
}

/** Codex 物理行 */
interface ICodexLine extends IPhysicalLine {
	/** 解析记录的来源类别 */
	sourceKind: "codex";

	/** 来源记录自带的序号，旧版记录可以缺失 */
	ordinal?: number;

	/** Codex 不使用消息块下标 */
	block?: never;
}

/** Claude Code 消息的一行或其中一个内容块 */
export interface IClaudeLine extends IPhysicalLine {
	/** 解析记录的来源类别 */
	sourceKind: "claude";

	/** `message.content` 的块下标，从 0 开始，如 `A:12[1]` 指向第 12 行的第二个块 */
	block?: number;

	/** Claude Code 不使用 Codex 序号 */
	ordinal?: never;
}

/** 经过宿主过滤和投影的日志行或结构化记录 */
interface IProjectedLine extends ILine {
	/** 只能展示投影后的内容 */
	projected: true;

	/** 宿主记录不使用消息块下标 */
	block?: never;

	/** 宿主记录不使用 Codex 序号 */
	ordinal?: never;
}

/** 回放条目引用的原生记录、窗口日志或结构化记录 */
export type TRecordLine = ICodexLine | IClaudeLine | (IProjectedLine & ({
	/** ACP 窗口日志中的物理行 */
	sourceKind: "window";

	/** 日志行首的字节偏移量 */
	offset: number;

	/** 日志行不使用字段路径 */
	location?: never;
} | {
	/** 历史或文件追踪索引中的记录 */
	sourceKind: "structured";

	/** 结构化数据不按字节定位 */
	offset: 0;

	/** 来源中的记录位置，如 `data.files[2].batches[0]` */
	location: string;
}));

/** 事件的显示内容及跨来源关联依据 */
interface IEvent {
	/** 关联依据、冲突或证据缺口 */
	note?: string;

	/** 指向其他证据视图的应用内链接 */
	links?: {
		/** 链接的显示文字 */
		label: string;

		/** 应用内的会话或窗口路由，如 `#/ued/sessions/claude~demo01` */
		href: string;
	}[];

	/** 当前回放内唯一的条目定位键，整行如 `A-12`，内容块如 `A-12-1` */
	key: string;

	/** 回放使用的事件分类，原生工具调用如 `function_call`，宿主工具观察如 `ued_tool` */
	kind: string;

	/** 列表中的动作或角色 */
	title: string;

	/** 可见消息全文或执行摘要 */
	text: string;

	/** 执行状态、工具返回的可用性或文件基线说明，如 `exit 0`、`未见返回` */
	status?: string;
}

/** 原生事件可指向关联代理并记录执行时间 */
interface INativeEvent {
	/** 事件由原生记录重建 */
	origin: "native";

	/** 主记录的时间戳，单位为毫秒 */
	time?: number;

	/** 事件的执行时长，单位为毫秒 */
	duration?: number;

	/** 关联的线程或代理标识，Claude Code 如 `demo01` */
	peer?: string;

	/** 原生记录不使用窗口时钟 */
	clock?: never;
}

/** 宿主日志中的请求、通知或缺口 */
interface IWindowEvent {
	/** 来自窗口日志 */
	origin: "window";

	/** 不含日期的观察时间，如 `03:04:05` */
	clock?: string;

	/** 配对成功的请求耗时，单位为毫秒 */
	duration?: number;

	/** 窗口时钟不能视为绝对时间戳 */
	time?: never;

	/** 宿主不推断原生子代理 */
	peer?: never;
}

/** 历史索引、文件批次或没有窗口记录的提示 */
type TIndexedEvent = {
	/** 不含窗口时钟 */
	clock?: never;

	/** 不记录请求耗时 */
	duration?: never;

	/** 不表示子代理调用 */
	peer?: never;
} & ({
	/** 宿主工作区历史 */
	origin: "history";

	/** 历史索引的最近活动时间戳，单位为毫秒 */
	time?: number;
} | {
	/** 文件批次或独立的空窗口提示 */
	origin: "files" | "gap";

	/** 无可展示的活动时间 */
	time?: never;
});

/** 时间线中的事件及按展示顺序排列的记录 */
interface IEntryData<Line> extends IEvent {
	/** 一个事件可以同时引用多个来源的证据 */
	lines: Line[];
}

/** 原生产品生成的回放条目 */
export type TNativeEntry = IEntryData<TRecordLine> & INativeEvent;

/** 回放条目的来源独立于可因身份冲突而改变的事件分类 */
export type TEntry = IEntryData<TRecordLine> & (INativeEvent | IWindowEvent | TIndexedEvent);

/** 对话轮次或宿主事件分组中的共同内容 */
interface IGroup<Entry> {
	/**
	 * 轮次或事件分组的定位标识
	 * Codex 取轮次 ID，如 `turn_demo01`，Claude Code 取首个条目的键，如 `A-12-1`
	 * UED 窗口内的请求分组用来源短名和起始行号标识，如 `W1-12`
	 */
	id: string;

	/** 分组的默认来源短名，主分支如 `A`，窗口日志如 `W1` */
	source: string;

	/** 按展示顺序排列的事件条目 */
	entries: Entry[];
}

/** 原生对话轮次使用首条消息作为标题 */
interface INativeGroup {
	/** 原生视角 */
	role: "native";

	/** 原生轮次没有宿主分组标题 */
	title?: never;

	/** 原生轮次没有宿主分组类别 */
	kind?: never;
}

/** 宿主按请求区间或文件分组 */
interface IHostGroup {
	/** 宿主视角 */
	role: "host";

	/** 分组显示标题 */
	title: string;

	/** 分组对应的宿主活动 */
	kind: "load" | "resume" | "prompt" | "session" | "files" | "window";
}

/** 原生产品重建的一轮对话 */
export type TNativeRound = IGroup<TEntry> & INativeGroup;

/** 一次对话轮次或一组宿主事件 */
export type TRound = IGroup<TEntry> & (INativeGroup | IHostGroup);

/** 所有来源共用的定位及可见范围 */
interface ISource {
	/**
	 * 当前页面内的来源文件短名
	 * 原生主分支如 `A`，附属子代理如 `S1`
	 * UED 窗口日志如 `W1`，结构化文件如 `F1`，宿主回放附加的原生文件如 `N2`
	 */
	label: string;

	/** 来源文件的绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;

	/** 本次回放采纳的首行行号 */
	first: number;

	/** 本次回放采纳的末行行号 */
	last: number;
}

/** 原生主链、独立子代理或附属子代理 */
export type TNativeOrigin = ISource & {
	/** 线程 ID 或子代理 ID，Claude Code 子代理如 `demo01` */
	thread: string;
} & ({
	/** 主链或单独打开的子代理 */
	role: "main" | "standalone";

	/** 单独查看时不加入附属子代理列表 */
	agent?: never;
} | {
	/** 随主会话加载的子代理 */
	role: "agent";

	/** 子代理的显示名称或代理路径，如 `Explore · demo01` */
	agent: string;
});

/** 回放来源，宿主关联的原生证据单独分配短名 */
export type TOrigin = TNativeOrigin | (ISource & {
	/** 宿主证据不参与原生子代理导航 */
	agent?: never;
} & ({
	/** 宿主回放附加的原生证据 */
	role: "evidence";

	/** 原生线程或代理 ID */
	thread: string;
} | {
	/** 窗口日志 */
	role: "window";

	/** 窗口目录键，如 `window~20260102T030405~window-3` */
	window: string;
} | {
	/** 工作区历史或文件追踪来源 */
	role: "structured";

	/** 所属目录键或外层会话标识，如 `claude~demo01`、`demo01` */
	key: string;
}));

/** 构造和展示阶段共用的回放容器 */
interface IReplayData<Source, Round> {
	/** 本次回放涉及的来源文件列表 */
	files: Source[];

	/** 按展示顺序排列的对话轮次或宿主事件分组 */
	rounds: Round[];

	/** 快照生成时间戳，单位为毫秒 */
	created: number;

	/** 来源客户端的版本号或协议标识，Claude Code 如 `2.1.287` */
	version: string;
}

/** Codex 原生快照，输出时省略产品标识 */
export type TCodexReplay = IReplayData<TOrigin, TRound> & {
	/** 重建快照的产品 */
	provider: "codex";

	/** Codex 不使用独立子代理标志 */
	standaloneAgent?: never;
};

/** Claude Code 主会话或单独打开的子代理 */
export type TClaudeReplay = IReplayData<TOrigin, TRound> & {
	/** 重建快照的产品 */
	provider: "claude";

	/** 是否单独打开了子代理会话 */
	standaloneAgent: boolean;
};

/** 供宿主核验和补充关联的原生回放 */
export type TNativeReplay = TCodexReplay | TClaudeReplay;

/** 宿主按 ACP 观察重建的回放 */
export type THostReplay = IReplayData<TOrigin, TRound> & {
	/** 重建快照的产品 */
	provider: "ued";

	/** 宿主协议标记 */
	version: "ACP";

	/** 宿主不使用独立子代理标志 */
	standaloneAgent?: never;
};

/** 线程与缓存内部使用的回放快照 */
export type TReplay = TNativeReplay | THostReplay;

/** 逐分支删除内部判别字段，保留各分支独有的数据 */
type TVisible<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** 浏览器用投影标记和字段位置识别记录，缺少块号及序号时只按物理行展示 */
export type TDisplayLine = TVisible<TRecordLine, "sourceKind">;

/** 线上与离线共用的可见事件 */
export type TDisplayEntry = IEntryData<TDisplayLine> & TVisible<INativeEvent | IWindowEvent | TIndexedEvent, "origin">;

/** 原生轮次和带有标题的宿主分组 */
export type TDisplayRound = IGroup<TDisplayEntry> & TVisible<INativeGroup | IHostGroup, "role">;

/** 公开来源沿用 thread 存放各类来源标识 */
export type TDisplayOrigin = ISource & {
	/** 线程、代理、窗口或结构化来源的标识 */
	thread: string;

	/** 仅附属子代理提供显示名称 */
	agent?: string;
};

/** 现有 HTTP 与离线 JSON 的产品字段，Codex 允许省略产品标识 */
export type TDisplayReplay = IReplayData<TDisplayOrigin, TDisplayRound> & ({
	/** 未显式标明产品的旧快照按 Codex 展示 */
	provider?: "codex";

	/** Codex 不使用独立子代理标志 */
	standaloneAgent?: never;
} | Pick<TClaudeReplay, "provider" | "standaloneAgent"> | Pick<THostReplay, "provider" | "version" | "standaloneAgent">);
