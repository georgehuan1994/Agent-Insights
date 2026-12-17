/** 单个扩展能提供的标准列、轨道和详情面板 */
export interface Contributions {
	/** 可搜索的字段 */
	fields?: Field[];

	/** 度量口径 */
	metrics?: Metric[];

	/** 概览中的轨道 */
	tracks?: Track[];

	/** 事件表列 */
	columns?: Column[];

	/** 检查器分组 */
	inspectors?: Inspector[];
}
/** 可展示属性的定义 */
export interface Field {
	/** 属性名，对应 attributes 的完整键 */
	id: string;

	/** 列标题 */
	title: string;

	/** 字段类型 */
	type: "string" | "number" | "integer" | "boolean";

	/** 是否支持字段检索 */
	searchable?: boolean;

	/** 是否可排序 */
	sortable?: boolean;
}
/** 数值的统计规则 */
export interface Metric {
	/** 指标标识 */
	id: string;

	/** 界面名称 */
	title: string;

	/** 显示单位 */
	unit: string;

	/** 读数口径 */
	mode: Measurement["mode"];

	/** 同一覆盖范围内可用的统计方式 */
	aggregation: "sum" | "last" | "max" | "none";
}
/** 轨道配置 */
export interface Track {
	/** 轨道标识 */
	id: string;

	/** 名称 */
	title: string;

	/** 曲线、点或区间 */
	type: "counter" | "event" | "span";

	/** 数值型轨道绑定的指标 */
	metric?: string;

	/** 活动类别 */
	kind?: string;
}
/** 列配置 */
export interface Column {
	/** 列标识 */
	id: string;

	/** 表头 */
	title: string;

	/** 注册字段 */
	field: string;
}
/** 详情分组 */
export interface Inspector {
	/** 分组标识 */
	id: string;

	/** 分组名称 */
	title: string;

	/** 组件 */
	type: "properties" | "json" | "code" | "markdown" | "diff" | "terminal" | "table";

	/** 可展示的字段 */
	fields: string[];
}
/** 记录的文件位置和安全正文 */
export interface EvidenceRef {
	/** 相对来源根的路径 */
	path: string;

	/** 从 1 开始的物理行 */
	line?: number;

	/** 解压后字节偏移 */
	offset?: number;

	/** 从 0 开始的块 */
	block?: number;

	/** JSON Pointer 或结构化定位 */
	pointer?: string;

	/** 证据名称 */
	label?: string;

	/** 可展示内容，宿主会再次遮盖 */
	raw?: string;

	/** 是否为投影 */
	projected?: boolean;

	/** 是否已遮盖 */
	masked?: boolean;
}
/** 有作用域的跨插件键，完整四元组相等时参与核对 */
export interface CorrelationKey {
	/** 如 claude.tool */
	namespace: string;

	/** 会话或执行流边界 */
	scope: string;

	/** 原生标识 */
	value: string;

	/** 键版本，默认 1 */
	version?: number;
}
/** 执行入口 */
export interface EntryPoint {
	/** 来源内稳定的入口键 */
	id: string;

	/** 分支名称 */
	title?: string;

	/** 私有相对资源名，宿主不向 UI 接受路径 */
	resource?: string;

	/** 解析器私有参数 */
	data?: Record<string, unknown>;
}
/** 目录中的逻辑项 */
export interface SessionDescriptor {
	/** 来源内的会话键 */
	id: string;

	/** 会话标题 */
	title: string;

	/** 可打开的变体，冲突时允许为空 */
	entries: EntryPoint[];

	/** 首选入口键 */
	preferred?: string;

	/** 项目目录或名称 */
	workspace?: string;

	/** 客户端 */
	client?: string;

	/** 最近活跃时间，毫秒 */
	updatedAt?: number;

	/** 是否已归档 */
	archived?: boolean;

	/** 父会话 */
	parent?: string;

	/** 独立诊断类别 */
	diagnostic?: "window" | "session" | "files";

	/** 跨来源发现键 */
	keys?: CorrelationKey[];

	/** 可证实创建来源时标注到匹配的原生会话 */
	origin?: string;

	/** 单独标明已核对创建来源的会话，缺省使用全部会话键 */
	originKeys?: CorrelationKey[];

	/** 来源不可用的解释 */
	notice?: string;
}
/** 参与工作的实例 */
export interface Actor {
	/** 执行者键 */
	id: string;

	/** 名称 */
	name: string;

	/** 角色 */
	role?: string;
}
/** 时钟以及顺序通过 clock 和 sequence 分别记录，时间统一采用毫秒 */
export interface Entity {
	/** 入口内稳定的对象键 */
	id: string;

	/** 事实类型 */
	type: "event" | "span" | "observation";

	/** 标准语义或命名空间类别 */
	kind: string;

	/** 显示名称 */
	title: string;

	/** 流内展示顺序，不表示因果 */
	sequence: number;

	/** 执行者标识 */
	actor?: string;

	/** 事件时刻或起始时间，毫秒 */
	start?: number;

	/** 结束时间，毫秒 */
	end?: number;

	/** 时钟域，有时间戳时默认 unix */
	clock?: string;

	/** 显式耗时，毫秒 */
	duration?: number;

	/** 结果 */
	outcome?: "success" | "failed" | "cancelled" | "denied" | "pending" | "unknown";

	/** 观察阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 正文 */
	text?: string;

	/** 输入、输出、命令等类型化属性 */
	attributes?: Record<string, unknown>;

	/** 关联键 */
	keys?: CorrelationKey[];

	/** 出处 */
	evidence: EvidenceRef[];
}
/** 对象关系 */
export interface Relation {
	/** 起始实体 */
	from: string;

	/** 目标实体 */
	to: string;

	/** 关系类型，contains 表示明确归属 */
	kind: string;

	/** 判定 */
	confidence: "confirmed" | "inferred";

	/** 依据，缺省使用两端证据 */
	evidence?: EvidenceRef[];
}
/** 工作区资源 */
export interface Artifact {
	/** 文件身份 */
	id: string;

	/** 路径 */
	path: string;
}
/** 文件版本 */
export interface Revision {
	/** 版本键 */
	id: string;

	/** 文件身份 */
	artifact: string;

	/** 引起变更的活动 */
	entity: string;

	/** 修改前内容 */
	before?: string;

	/** 修改后内容 */
	after?: string;

	/** 局部差异 */
	patch?: string;

	/** 时间线位置 */
	epoch?: number;

	/** 检查点标识 */
	checkpoint?: string;

	/** 当前是否生效 */
	active?: boolean;

	/** 关联来源 */
	evidence?: EvidenceRef[];
}
/** 计量 */
export interface Measurement {
	/** 如 tokens.output */
	metric: string;

	/** 所属实体 */
	subject: string;

	/** 数值 */
	value: number;

	/** 单位 */
	unit: string;

	/** 增量、累计、读数或估计 */
	mode: "delta" | "cumulative" | "gauge" | "estimate";

	/** 统计覆盖范围 */
	scope: string;

	/** 去重键 */
	deduplicationKey?: string;

	/** 来源 */
	evidence?: EvidenceRef[];
}
/** 数据质量提示 */
export interface Diagnostic {
	/** 说明 */
	message: string;

	/** 关联活动 */
	entity?: string;

	/** 级别 */
	severity?: "info" | "warning" | "error";

	/** 候选 */
	candidates?: string[];

	/** 来源 */
	evidence?: EvidenceRef[];
}
/** 分批构造的追踪数据 */
export interface TraceBatch {
	/** 参与者 */
	actors?: Actor[];

	/** 事件、区间及观察 */
	entities?: Entity[];

	/** 关系 */
	relations?: Relation[];

	/** 资源 */
	artifacts?: Artifact[];

	/** 版本 */
	revisions?: Revision[];

	/** 计量 */
	measurements?: Measurement[];

	/** 诊断 */
	diagnostics?: Diagnostic[];
}
/** 只读资源摘要 */
export interface Resource {
	/** 使用正斜线的相对路径 */
	key: string;

	/** 文件名 */
	name: string;

	/** 字节数 */
	size: number;

	/** 修改时间，毫秒 */
	mtime: number;
}
/** 逐行材料 */
export interface SourceLine {
	/** 解压后含换行的排他结束字节边界 */
	endOffset: number;

	/** 解析后的内容 */
	value: any;

	/** 证据 */
	ref: EvidenceRef;
}
/** 开发者可访问的资源服务 */
export interface Files {
	/**
	 * 枚举相对路径匹配的文件
	 * @param pattern 以正斜线分段的通配路径，如 `sessions/*.jsonl`
	 */
	glob(pattern: string): AsyncIterable<Resource>;

	/**
	 * 读取 UTF-8 文本，自动解压 zst
	 * @param path 根目录下的相对路径
	 * @param maxBytes 可选的解压后字节上限
	 */
	text(path: string, maxBytes?: number): Promise<string>;

	/**
	 * 读取原始字节
	 * @param path 根目录下的相对路径
	 * @param maxBytes 可选的前缀长度，单位为字节
	 */
	bytes(path: string, maxBytes?: number): Promise<Uint8Array>;

	/**
	 * 解析单文件入口
	 * @param entry 当前选择的文件分支
	 */
	resolve(entry: EntryPoint): Promise<string>;
}
/** 受控数据库访问 */
export interface SQLite {
	/**
	 * 在只读环境中返回查询结果行
	 * @param path SQLite 文件的相对路径
	 * @param sql 参数化的 SELECT 或 WITH 查询
	 * @param params 按位置绑定的参数
	 */
	openReadonly(path: string, sql: string, params?: (string | number)[]): Promise<Record<string, any>[]>;
}
/** 入口和加载时使用的服务 */
export interface PluginContext {
	/** 文件服务 */
	files: Files;

	/** 数据库 */
	sqlite: SQLite;

	/** 取消信号 */
	signal: AbortSignal;

	/**
	 * 逐行读取 JSONL 并生成证据位置
	 * @param path 日志的相对路径
	 */
	jsonl(path: string): AsyncIterable<SourceLine>;

	/**
	 * 读取完整 JSON
	 * @param path 文档的相对路径
	 */
	json(path: string): Promise<any>;

	/** 目录辅助 */
	session: SessionHelpers;

	/** 消息辅助 */
	events: EventHelpers;
}
/** 会话构造器 */
export interface SessionHelpers {
	/**
	 * 构造具有单个文件入口的会话
	 * @param file 枚举得到的文件摘要
	 */
	fromFile(file: Resource): SessionDescriptor;
}
/** 消息参数 */
export interface Message {
	/** 消息角色 */
	role: string;

	/** 正文 */
	text: string;

	/** 时刻 */
	time?: number;

	/** 证据 */
	evidence: EvidenceRef;
}
/** 快速构造基本事件 */
export interface EventHelpers {
	/**
	 * 生成包含一条消息事件的批次
	 * @param message 带有来源证据的消息
	 */
	message(message: Message): TraceBatch;
}
/** 数据提供者 */
export interface SourceProvider {
	/**
	 * 枚举可供选择的会话及分支
	 * @param ctx 目录发现使用的只读服务
	 */
	discover(ctx: PluginContext): AsyncIterable<SessionDescriptor>;

	/**
	 * 分批还原选定入口
	 * @param ctx 当前快照的资源和取消服务
	 * @param entry 从插件目录选择的入口
	 */
	open(ctx: PluginContext, entry: EntryPoint): AsyncIterable<TraceBatch>;
}
/** 插件清单和能力 */
export interface Plugin {
	/** 唯一标识 */
	id: string;

	/** 用户可见名称 */
	name: string;

	/** 语义版本 */
	version: string;

	/** 契约版本 */
	apiVersion: 1;

	/** 数据提供者 */
	source?: SourceProvider;

	/** 根据本次还原的事实生成只读计量与诊断 */
	analyze?: (trace: Readonly<TraceBatch>) => Pick<TraceBatch, "diagnostics" | "measurements"> | Promise<Pick<TraceBatch, "diagnostics" | "measurements">>;

	/** 展示声明 */
	contributes?: Contributions;

	/** 提供的关联键命名空间 */
	provides?: string[];

	/** 接受的命名空间 */
	consumes?: string[];

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}
/**
 * 校验契约版本并保持插件的静态类型
 * @param plugin 插件清单和实现
 */
export function definePlugin(plugin: Plugin): Plugin {
	if (plugin.apiVersion !== 1 || !/^[a-z][a-z0-9.-]*$/.test(plugin.id)) throw new Error("插件声明无效");
	return plugin;
}
