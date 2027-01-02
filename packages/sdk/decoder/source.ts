import type { IColumn, IField, IInspector, IMetric, ITrack } from "../contribution.js";
import type { ILocalizedMessage, IMessageDefinition } from "../localization.js";
import type { ICorrelationKey } from "../scope.js";
import type { IDecoderContext } from "./context.js";
import type { IDecodedTraceBatch } from "./trace.js";

/** 插件内部使用的记录解码器，由产品语义映射生成插件数据源 */
export interface ISourceDecoder {
	/** 插件唯一标识，以小写英文字母开头，可含小写字母、数字、点和连字符，如 `my-agent` */
	id: string;

	/** 插件显示名称 */
	name: string;

	/** 插件版本号，如 `0.1.0` */
	version: string;

	/** 插件的会话数据源 */
	source: IDecoderSource;

	/** 工作台展示与统计规则 */
	contributes?: IDecodedContributions;

	/** 随插件版本发布的语言资源，消息标识仅在当前插件内生效 */
	messages: Record<string, IMessageDefinition>;

	/** 插件提供的关联键命名空间，如 `["claude.tool"]` */
	provides?: string[];

	/** 插件引用的外部关联键命名空间 */
	consumes?: string[];

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}

/** 负责发现会话和还原执行过程的插件数据源 */
export interface IDecoderSource {
	/**
	 * 枚举会话目录项及其可用入口
	 * @param ctx 会话发现阶段的上下文
	 */
	discover(ctx: IDecoderContext): AsyncIterable<IDecodedSessionDescriptor>;

	/**
	 * 分批还原所选入口的追踪记录
	 * @param ctx 本次还原的执行上下文
	 * @param entry 从会话目录中选定的入口
	 */
	open(ctx: IDecoderContext, entry: IDecodedEntryPoint): AsyncIterable<IDecodedTraceBatch>;
}

/** 会话目录中可单独打开的分支或诊断入口 */
export interface IDecodedEntryPoint {
	/** 会话内唯一的入口标识，Codex 物理日志 ID 如 `123e4567-e89b-42d3-a456-426614174001` */
	id: string;

	/** 入口名称，如 `历史分支` */
	title?: string;

	/** 可翻译的入口名称，缺省时沿用插件提供的标题 */
	titleMessage?: ILocalizedMessage;

	/** 单文件入口相对于数据根目录的路径，如 `sessions/demo01.jsonl` */
	resource?: string;

	/** 从 `discover` 传给 `open` 的可序列化参数 */
	data?: Record<string, unknown>;
}

/** 会话或宿主诊断项的目录信息 */
export interface IDecodedSessionDescriptor {
	/** 来源内唯一的目录项标识，Codex 逻辑线程 ID 如 `123e4567-e89b-42d3-a456-426614174000` */
	id: string;

	/** 目录项标题 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 可打开的入口列表，无可用入口时为空数组 */
	entries: IDecodedEntryPoint[];

	/** 首选入口 ID，省略时工作台默认选取首个入口 */
	preferred?: string;

	/** 工作区目录或项目名，如 `D:\demo` */
	workspace?: string;

	/** 原始记录中的客户端名称 */
	client?: string;

	/** 最近活跃时间，Unix 毫秒时间戳 */
	updatedAt?: number;

	/** 是否已归档 */
	archived?: boolean;

	/** 父会话 ID */
	parent?: string;

	/** 宿主诊断类别，普通会话省略 */
	diagnostic?: "window" | "session" | "files";

	/** 跨插件关联同一会话的键 */
	keys?: ICorrelationKey[];

	/** 创建会话的客户端名称，如 `UED` */
	origin?: string;

	/** 已核实创建来源为 `origin` 的会话键，默认取 `keys` */
	originKeys?: ICorrelationKey[];

	/** 入口状态或分支选择提示 */
	notice?: string;

	/** 由插件生成的入口状态或分支选择提示 */
	noticeMessage?: ILocalizedMessage;
}

/** 插件向工作台注册的展示与统计规则 */
export interface IDecodedContributions {
	/** 可检索或展示的活动属性 */
	fields?: IField[];

	/** 指标定义与汇总规则 */
	metrics?: IMetric[];

	/** 时间线轨道 */
	tracks?: ITrack[];

	/** 事件表的扩展列 */
	columns?: IColumn[];

	/** 活动详情中的属性分组 */
	inspectors?: IInspector[];
}
