/** 时间轴请求额外的用量序列、光标精确读数或密集压缩候选 */
export interface ITokenQuery {
	/** 请求类型，省略时沿用原始活动层 */
	tokenView?: "series" | "probe" | "members";

	/** 是否跳过通常的活动代表行，小会话已有全部行时使用 */
	tokensOnly?: boolean;

	/** 图表可用列数，超过上限时自动收窄 */
	columns?: number;

	/** 对照的执行流，不改变全局参与者筛选 */
	contextStream?: string;

	/** 光标所在的绝对毫秒时点或顺序轴序号 */
	at?: number;

	/** 密集标记中首条候选的零基偏移 */
	offset?: number;

	/** 左侧被视窗裁切时，只保留结束位置不早于该点的区间 */
	overlapAt?: number;
}

/** 有效用量或可核实的分项，缺字段表示该项未上报 */
export interface ITokenTotal {
	/** 总消耗，已含输入、输出和能确认的初始累计 */
	total?: number;

	/** 输入量，已含来源定义的缓存部分 */
	input?: number;

	/** 输出量 */
	output?: number;

	/** 输入中的缓存命中量 */
	cached?: number;

	/** 输入中的缓存创建量 */
	created?: number;

	/** 能确认属于主助手的消耗 */
	main?: number;

	/** 能确认属于子代理的消耗 */
	child?: number;
}

/** 对齐到全域刻度的非空用量桶，数值为本桶增量 */
export interface ITokenBucket extends ITokenTotal {
	/** 桶内最早的用量位置 */
	start: number;

	/** 桶内最晚的用量位置 */
	end: number;

	/** 仅有一个时点时的精确位置 */
	at?: number;

	/** 独立用量的条数 */
	count: number;

	/** 子代理贡献的输入量 */
	childInput?: number;

	/** 子代理贡献的输出量 */
	childOutput?: number;

	/** 遇到可靠的累计起点或重置时，使用该桶末尾的绝对读数重新起段 */
	restart?: ITokenTotal;
}

/** 可供局部切换的独立上下文 */
export interface ITokenStream {
	/** 快照中的执行流标识 */
	stream: string;

	/** 归属的参与者标识，空值表示未能确定 */
	actor?: string;

	/** 是否由子代理持有 */
	child: boolean;
}

/** 具备明确依据的上下文读数口径 */
export type TContextQuality = "measured" | "estimated";

/** 单个窗口的上下文占用采样点 */
export interface IContextPoint extends ITokenStream {
	/** 关联活动 ID */
	entity: string;

	/** 采样位置，真实时钟为毫秒，顺序轴为原序号 */
	at: number;

	/** 当前占用的 Token 数 */
	value: number;

	/** 实测或估算 */
	quality: TContextQuality;

	/** 由同次请求的输入量推算占用时标为 input，来源直接上报时省略 */
	basis?: "input";

	/** 已知窗口容量，单位为 Token */
	limit?: number;

	/** 是否与前一采样点分段 */
	breakBefore?: boolean;
}

/** 同一压缩活动的真实端点、检查点或仅有顺序的记录 */
export interface ICompactionMark extends ITokenStream {
	/** 单个可定位的压缩活动 ID，密集时指向首条 */
	entity: string;

	/** 标记起点，单点时为唯一的记录位置 */
	start: number;

	/** 标记终点，单点时等于起点 */
	end: number;

	/** 位置代表的生命周期阶段 */
	stage: "started" | "completed" | "checkpoint" | "duration" | "interval";

	/** 来源记录的耗时或同钟区间长度，单位为毫秒 */
	duration?: number;

	/** 已核实的压缩前占用 */
	before?: number;

	/** 压缩前读数口径 */
	beforeQuality?: TContextQuality;

	/** 已核实的压缩后占用 */
	after?: number;

	/** 压缩后读数口径 */
	afterQuality?: TContextQuality;

	/** 密集时合并的标记数 */
	count?: number;

	/** 首个候选的真实起点 */
	firstStart?: number;

	/** 最后一个候选的真实起点 */
	lastStart?: number;

	/** 复查裁切后候选时使用的视窗左端 */
	overlapAt?: number;
}

/** 缺失值和统计覆盖情况，避免把缺数据误报成零用量 */
export interface ITokenCoverage {
	/** 是否有冲突或不完整的计量 */
	partial: boolean;

	/** 是否存在无法拆分到单个代理的计量 */
	unattributed: boolean;

	/** 是否含无可靠测量时点的读数 */
	untimed: boolean;
}

/** 与代表行独立的用量曲线和压缩标记 */
export interface ITokenSeries {
	/** 是否在所选时钟任意位置存在可用的消耗记录 */
	hasUsage?: boolean;

	/** 是否在所选时钟任意位置存在上下文占用 */
	hasContext?: boolean;

	/** 是否在所选时钟任意位置存在压缩活动 */
	hasCompaction?: boolean;

	/** 严格早于视窗左端的累计值 */
	base: ITokenTotal;

	/** 视窗内按时间递增的用量桶 */
	buckets: ITokenBucket[];

	/** 同一时钟下主助手与对照流的窗口读数 */
	contexts: IContextPoint[];

	/** 可见压缩事件或候选列表 */
	compactions: ICompactionMark[];

	/** 本次筛选内可查询的上下文流，主助手排在前面 */
	streams: ITokenStream[];

	/** 用量数据的完整程度 */
	coverage: ITokenCoverage;

	/** 包含光标同刻全部增量的精确累计，仅光标查询提供 */
	probe?: ITokenTotal;

	/** 下一页压缩候选的零基偏移，省略表示没有下一页 */
	nextOffset?: number;
}
