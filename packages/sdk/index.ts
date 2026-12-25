/** 插件声明的展示文案，未声明的旧插件仍沿用原有字符串 */
export interface ILocalizedMessage {
	/** 插件作用域内稳定的消息标识，如 `readFile` */
	key: string;

	/** 所有语言均缺译时使用的模板，如 `Read {count} files`，省略时沿用原文 */
	defaultMessage?: string;

	/** 由宿主按区域格式化的命名参数 */
	args?: Record<string, string | number>;
}

/** 活动预览中的本地化短语，完整预览沿用声明顺序 */
export interface IPreviewMessage extends ILocalizedMessage {
	/** 是否为操作清单的单行结果，每条回执至多指定一项，未指定时仅展示执行状态 */
	primary?: boolean;
}

/** 按消息键、语言标签依次索引的纯文本模板，如 `{ readFile: { en: "Read file", zh: "读取文件" } }` */
export type TTranslations = Record<string, Record<string, string>>;

/** 插件向工作台注册的展示与统计规则 */
export interface IContributions {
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

/** 活动属性在工作台中的字段定义 */
export interface IField {
	/** 活动属性在 `IEntity.attributes` 中的键名，如 `stage` */
	id: string;

	/** 字段显示名称 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 属性值的数据类型 */
	type: "string" | "number" | "integer" | "boolean";

	/** 是否支持按此字段检索 */
	searchable?: boolean;

	/** 是否支持按此字段排序 */
	sortable?: boolean;
}

/** 一项指标的计量口径与汇总规则 */
export interface IMetric {
	/** 指标标识，如 `tokens.output` */
	id: string;

	/** 指标显示名称 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 计量单位，如 `token` */
	unit: string;

	/** 读数口径，与 `IMeasurement.mode` 一致 */
	mode: IMeasurement["mode"];

	/** 组内读数去重后的汇总方式，仅增量可求和 */
	aggregation: "sum" | "last" | "max" | "none";
}

/** 时间线上展示同类活动或指标变化的轨道 */
export interface ITrack {
	/** 插件内唯一的轨道标识 */
	id: string;

	/** 轨道名称 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 轨道内容，分为指标读数、事件点和持续区间 */
	type: "counter" | "event" | "span";

	/** 已注册的指标 ID，数值轨道必填，如 `tokens.output` */
	metric?: string;

	/** 事件或区间轨道对应的活动类别，如 `command` */
	kind?: string;
}

/** 事件表中与活动属性对应的一列 */
export interface IColumn {
	/** 插件内唯一的列标识 */
	id: string;

	/** 列标题 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 该列对应的字段 ID，如 `stage` */
	field: string;
}

/** 活动详情中的属性分组及展示组件 */
export interface IInspector {
	/** 插件内唯一的分组标识 */
	id: string;

	/** 分组标题 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 分组的展示组件类型 */
	type: "properties" | "json" | "code" | "markdown" | "diff" | "terminal" | "table";

	/** 按展示顺序排列的字段 ID */
	fields: string[];
}

/** 活动、关系或分析结果在原始材料中的出处 */
export interface IEvidenceRef {
	/** 证据文件相对于数据根目录的路径，如 `sessions/demo01.jsonl` */
	path: string;

	/** 物理行号，从 1 开始，含空行 */
	line?: number;

	/** 记录起始字节偏移，从 0 开始，按解压后内容计算 */
	offset?: number;

	/** 记录内的内容块下标，从 0 开始 */
	block?: number;

	/** 记录内的定位表达式，如 JSON Pointer `/message/content/1` */
	pointer?: string;

	/** 证据名称，如 `工具返回` */
	label?: string;

	/** 可展示的原文或片段，省略时仅记录位置 */
	raw?: string;

	/** 是否仅保留原始记录中的部分字段或内容块 */
	projected?: boolean;

	/** 是否已遮盖敏感内容 */
	masked?: boolean;
}

/** 跨插件识别同一会话或活动的关联键 */
export interface ICorrelationKey {
	/** 标识所属的命名空间，如 `claude.tool` */
	namespace: string;

	/** 原生 ID 的有效范围，如工具调用所属的会话 ID `demo01` */
	scope: string;

	/** 来源中的原生 ID，如 `toolu_checkout_01` */
	value: string;

	/** 键格式版本，取正整数，默认为 1 */
	version?: number;
}

/** 会话目录中可单独打开的分支或诊断入口 */
export interface IEntryPoint {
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
export interface ISessionDescriptor {
	/** 来源内唯一的目录项标识，Codex 逻辑线程 ID 如 `123e4567-e89b-42d3-a456-426614174000` */
	id: string;

	/** 目录项标题 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 可打开的入口列表，无可用入口时为空数组 */
	entries: IEntryPoint[];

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
}

/** 会话参与者，如用户、主代理或子代理 */
export interface IActor {
	/** 入口内唯一的参与者 ID，如 `review` */
	id: string;

	/** 参与者名称 */
	name: string;

	/** 参与者角色，如 `subagent` */
	role?: string;
}

/** 会话中的一条活动记录，如用户消息或工具调用 */
export interface IEntity {
	/** 入口内稳定且唯一的活动标识，如 `tool-7` */
	id: string;

	/** 记录形式，分为离散事件、持续区间和观察记录 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如 `message.user` 或 `tool` */
	kind: string;

	/** 活动标题 */
	title: string;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 追加在原文预览后的可翻译短语，如读取范围和文件总行数，不参与原始证据和定位 */
	previewMessages?: IPreviewMessage[];

	/** 入口内的展示序号，取安全整数，不表示因果关系 */
	sequence: number;

	/** 活动所属的参与者 ID，如 `review` */
	actor?: string;

	/** 事件发生或区间开始的时刻，单位为毫秒 */
	start?: number;

	/** 区间结束时刻，单位为毫秒 */
	end?: number;

	/** 起止时刻所属的时钟域，默认为 `unix` */
	clock?: string;

	/** 来源记录的非负耗时，单位为毫秒 */
	duration?: number;

	/** 活动的执行结果或当前状态 */
	outcome?: "success" | "failed" | "cancelled" | "denied" | "pending" | "unknown";

	/** 宿主记录此次观察的阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 活动正文，如消息内容或命令输出 */
	text?: string;

	/** 活动的结构化属性，如 `input`、`output` 或 `exitCode` */
	attributes?: Record<string, unknown>;

	/** 同一活动在不同插件间的关联键 */
	keys?: ICorrelationKey[];

	/** 活动的来源证据，可为空数组 */
	evidence: IEvidenceRef[];
}

/** 活动或文件之间的有向关系 */
export interface IRelation {
	/** 起点的活动或文件 ID，如 `tool-7` */
	from: string;

	/** 终点的活动或文件 ID，如 `src/cart.ts` */
	to: string;

	/** 关系类别，如 `writes` 表示写入文件，`contains` 表示包含 */
	kind: string;

	/** 关系的确定程度，分为已确认和推断 */
	confidence: "confirmed" | "inferred";

	/** 关系本身的证据 */
	evidence?: IEvidenceRef[];
}

/** 会话中跟踪的工作区文件 */
export interface IArtifact {
	/** 入口内唯一的文件标识，如 `src/cart.ts` */
	id: string;

	/** 文件在工作区中的路径，如 `src/cart.ts` */
	path: string;
}

/** 与一次活动关联的文件版本或变更记录 */
export interface IRevision {
	/** 入口内唯一的修订标识，如 `tool-7:src/cart.ts` */
	id: string;

	/** 所属文件 ID，如 `src/cart.ts` */
	artifact: string;

	/** 关联的活动 ID，如 `tool-7` */
	entity: string;

	/** 修改前的文件内容，空字符串表示空文件，省略表示未知 */
	before?: string;

	/** 修改后的文件内容，空字符串表示空文件，省略表示未知 */
	after?: string;

	/** 此次修改的局部差异 */
	patch?: string;

	/** 文件版本在编辑历史中的位置 */
	epoch?: number;

	/** 关联的编辑检查点 ID，如 `cp-2` */
	checkpoint?: string;

	/** 是否仍然生效，省略表示未知 */
	active?: boolean;

	/** 文件修订的来源证据 */
	evidence?: IEvidenceRef[];
}

/** 一次活动的指标读数，如模型响应的输出 Token 数 */
export interface IMeasurement {
	/** 指标标识，如 `tokens.output` */
	metric: string;

	/** 所属活动 ID，如 `model-2` */
	subject: string;

	/** 指标读数，必须为有限数 */
	value: number;

	/** 计量单位，如 `token` */
	unit: string;

	/** 读数口径，分为增量、累计值、当前值和估算值 */
	mode: "delta" | "cumulative" | "gauge" | "estimate";

	/** 读数覆盖的统计范围，如会话 `demo01` */
	scope: string;

	/** 组内去重键，如 `model-2/tokens.output`，同键保留末次读数 */
	deduplicationKey?: string;

	/** 读数的来源证据 */
	evidence?: IEvidenceRef[];
}

/** 会话还原或分析中发现的数据缺失、歧义等问题 */
export interface IDiagnostic {
	/** 问题描述 */
	message: string;

	/** 可翻译的诊断文案，缺省时显示原始描述 */
	messageRef?: ILocalizedMessage;

	/** 问题涉及的活动 ID */
	entity?: string;

	/** 问题的严重程度 */
	severity?: "info" | "warning" | "error";

	/** 关联对象不确定时的候选 ID 列表 */
	candidates?: string[];

	/** 诊断依据在原始记录中的位置 */
	evidence?: IEvidenceRef[];
}

/** 数据源从选定入口还原的一批追踪记录 */
export interface ITraceBatch {
	/** 会话参与者 */
	actors?: IActor[];

	/** 会话活动记录 */
	entities?: IEntity[];

	/** 活动或文件间的有向关系 */
	relations?: IRelation[];

	/** 涉及的工作区文件 */
	artifacts?: IArtifact[];

	/** 文件版本与变更记录 */
	revisions?: IRevision[];

	/** 各项活动的指标读数 */
	measurements?: IMeasurement[];

	/** 数据缺失或关联歧义等诊断信息 */
	diagnostics?: IDiagnostic[];
}

/** 插件数据根目录下的源文件信息 */
export interface IResource {
	/** 以正斜线分隔的相对路径，如 `sessions/demo01.jsonl` */
	key: string;

	/** 不含目录的文件名，如 `demo01.jsonl` */
	name: string;

	/** 磁盘上的文件大小，单位为字节 */
	size: number;

	/** 最后修改时间，Unix 毫秒时间戳 */
	mtime: number;
}

/** 一条 JSONL 记录的解析结果及原文位置 */
export interface ISourceLine {
	/** 本行（含换行符）之后的首个字节偏移，从 0 开始，按解压后内容计算 */
	endOffset: number;

	/** 该行解析出的 JSON 值 */
	value: any;

	/** 本行的路径、行号、起始偏移和原文 */
	ref: IEvidenceRef;
}

/** 数据根目录内的只读文件服务 */
export interface IFiles {
	/**
	 * 枚举匹配的文件，跳过符号链接
	 * @param pattern 相对路径通配模式，如 `sessions/*.jsonl`
	 */
	glob(pattern: string): AsyncIterable<IResource>;

	/**
	 * 读取 UTF-8 文本，自动解压 `.zst` 文件
	 * @param path 文件相对路径，如 `sessions/demo01.jsonl.zst`
	 * @param maxBytes 解压后的读取上限，单位为字节，默认读取全文
	 */
	text(path: string, maxBytes?: number): Promise<string>;

	/**
	 * 读取文件的原始字节，不解压
	 * @param path 文件相对路径
	 * @param maxBytes 从文件开头读取的字节上限，默认读取整个文件
	 */
	bytes(path: string, maxBytes?: number): Promise<Uint8Array>;

	/**
	 * 核验单文件入口的资源路径
	 * @param entry 目录中选定的文件入口
	 * @returns 文件相对于数据根目录的路径，如 `sessions/demo01.jsonl`
	 */
	resolve(entry: IEntryPoint): Promise<string>;
}

/** 数据源的 SQLite 只读查询服务 */
export interface ISQLite {
	/**
	 * 执行只读查询，返回以列名为键的结果行
	 * @param path 数据库相对路径，如 `state_5.sqlite`
	 * @param sql 以 `SELECT` 或 `WITH` 开头的查询语句
	 * @param params 按占位符顺序绑定的参数值
	 */
	openReadonly(path: string, sql: string, params?: (string | number)[]): Promise<Record<string, any>[]>;
}

/** 数据源发现会话和还原活动时的执行上下文 */
export interface IPluginContext {
	/** 源文件的只读访问服务 */
	files: IFiles;

	/** 来源数据库的只读查询服务 */
	sqlite: ISQLite;

	/** 当前任务的取消信号 */
	signal: AbortSignal;

	/**
	 * 逐行解析 JSONL，跳过空白行并保留原始位置
	 * @param path 日志相对路径，如 `sessions/demo01.jsonl`
	 */
	jsonl(path: string): AsyncIterable<ISourceLine>;

	/**
	 * 将整个文件解析为一个 JSON 值
	 * @param path 文档相对路径，如 `state.json`
	 */
	json(path: string): Promise<any>;

	/** 会话目录项的构造工具 */
	session: ISessionHelpers;

	/** 活动记录的构造工具 */
	events: IEventHelpers;
}

/** 单文件会话的目录项构造工具 */
export interface ISessionHelpers {
	/**
	 * 以文件相对路径为会话 ID 和入口 ID，生成单入口会话
	 * @param file `ctx.files.glob` 返回的文件信息
	 */
	fromFile(file: IResource): ISessionDescriptor;
}

/** 从来源记录中提取的一条对话消息 */
export interface IMessage {
	/** 发送者角色，如 `user` 或 `assistant` */
	role: string;

	/** 消息正文 */
	text: string;

	/** 消息发送时间，Unix 毫秒时间戳 */
	time?: number;

	/** 消息在原始记录中的位置 */
	evidence: IEvidenceRef;
}

/** 将对话消息封装为追踪事件的工具 */
export interface IEventHelpers {
	/**
	 * 将对话消息转换为单个事件
	 * @param message 带来源证据的对话消息
	 * @returns 仅含该事件的批次，事件序号在当前上下文中从 0 递增
	 */
	message(message: IMessage): ITraceBatch;
}

/** 负责发现会话和还原执行过程的插件数据源 */
export interface ISourceProvider {
	/**
	 * 枚举会话目录项及其可用入口
	 * @param ctx 会话发现阶段的上下文
	 */
	discover(ctx: IPluginContext): AsyncIterable<ISessionDescriptor>;

	/**
	 * 分批还原所选入口的追踪记录
	 * @param ctx 本次还原的执行上下文
	 * @param entry 从会话目录中选定的入口
	 */
	open(ctx: IPluginContext, entry: IEntryPoint): AsyncIterable<ITraceBatch>;
}

/** 插件清单及能力声明，`source` 和 `analyze` 至少提供一项 */
export interface IPlugin {
	/** 插件唯一标识，以小写英文字母开头，可含小写字母、数字、点和连字符，如 `my-agent` */
	id: string;

	/** 插件显示名称 */
	name: string;

	/** 插件版本号，如 `0.1.0` */
	version: string;

	/** 插件实现的宿主接口版本 */
	apiVersion: 1;

	/** 插件的会话数据源 */
	source?: ISourceProvider;

	/**
	 * 分析会话追踪，返回新增的指标读数和诊断信息
	 * @param trace 待分析的只读追踪数据
	 */
	analyze?: (trace: Readonly<ITraceBatch>) => Pick<ITraceBatch, "diagnostics" | "measurements"> | Promise<Pick<ITraceBatch, "diagnostics" | "measurements">>;

	/** 工作台展示与统计规则 */
	contributes?: IContributions;

	/** 随插件版本发布的语言资源，消息标识仅在当前插件内生效 */
	translations?: TTranslations;

	/** 插件提供的关联键命名空间，如 `["claude.tool"]` */
	provides?: string[];

	/** 插件引用的外部关联键命名空间 */
	consumes?: string[];

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}

/**
 * 校验插件标识和接口版本，校验失败时抛出错误
 * @param plugin 插件清单与实现
 * @returns 传入的插件对象
 */
export function definePlugin(plugin: IPlugin): IPlugin {
	if (plugin.apiVersion !== 1 || !/^[a-z][a-z0-9.-]*$/.test(plugin.id)) throw new Error("插件声明无效");
	return plugin;
}
