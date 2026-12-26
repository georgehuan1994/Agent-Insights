export { defineProduct } from "./product.js";
export { analyzeCommand, type ICommandAnalysis, type IStaticStep } from "./commands.js";
export { redactSecrets, redactValues } from "./redaction.js";

/** 宿主向工作台传递的展示消息引用，模板仅存放在所属插件的消息目录 */
export interface ILocalizedMessage extends IMessageRef {
	/** 由宿主为附加诊断绑定的词典所属插件，其他消息沿用当前入口 */
	plugin?: string;
}

/** 活动预览中的本地化短语，完整预览沿用声明顺序 */
export interface IPreviewMessage extends ILocalizedMessage {
	/** 是否为操作清单的单行结果，每条回执至多指定一项，未指定时仅展示执行状态 */
	primary?: boolean;
}

/** 按消息键、语言标签依次索引的纯文本模板，如 `{ readFile: { en: "Read file", zh: "读取文件" } }` */
export type TTranslations = Record<string, Record<string, string>>;

/**
 * 将插件独立维护的语言文件按消息键合并，供索引和展示共用
 * @param en 定义可用键和默认模板的英语词典
 * @param locales 其他语言的完整译文，如 `{ zh, ja, ko }`
 */
export function pluginTranslations<K extends string, L extends string>(en: Record<K, string>,
	locales: Record<L, Record<NoInfer<K>, string>>) {
	// 将语言文件转置一次，避免解析每条活动时重建同一份消息目录
	const tags = Object.keys(locales) as L[];
	const result = Object.create(null) as Record<K, Record<L | "en", string>>;
	for (const key of Object.keys(en) as K[]) {
		const entry = Object.create(null) as Record<L | "en", string>;
		for (const tag of tags) entry[tag] = locales[tag][key];
		entry.en = en[key];
		result[key] = entry;
	}
	return result;
}

/** 产品解码时使用的固定索引字符串与显示时使用的局部消息标识，属性摘要仅保留标量 */
type TLabel<F extends string> = Record<F, string> & (F extends "message"
	? Record<"messageRef", ILocalizedMessage>
	: F extends "title" | "notice" | "name" | "label"
		? Record<`${F}Message`, ILocalizedMessage>
		: Record<`${F}Key`, string>);

/**
 * 将解码器中的静态标签绑定到词典键，索引文本固定使用声明的语言，展示语言由宿主选择
 * @param translations 随插件发布的词典，每项应提供英文默认模板
 * @param indexLocale 与浏览器无关的固定索引语言
 */
export function pluginLabels<T extends TTranslations>(translations: T, indexLocale = "en") {
	/**
	 * 生成可展开到活动或属性中的静态标签，动态原文不应调用此函数
	 * @param field 需要本地化的展示字段
	 * @param key 插件词典中未插值的静态消息键
	 */
	return function label<F extends string>(field: F, key: keyof T & string): TLabel<F> {
		const entry = translations[key]!;
		const value = entry[indexLocale] ?? entry.en ?? key;
		const message = field === "message" ? "messageRef" : ["title", "notice", "name", "label"].includes(field) ? field + "Message" : undefined;
		return { [field]: value, [message ?? field + "Key"]: message ? { key } : key } as TLabel<F>;
	};
}

/**
 * 把解码器提供的可翻译短语与原文预览分开，固定索引文本不重复拼进展示结果
 * @param item 已建立属性的活动
 * @param original 不进入翻译模板的原生名称、命令或用户输入
 * @param parts 来自已核对的枚举和读数，保留缺失值与零值的差别
 */
export function localizePreview(item: IDecodedEntity, original: unknown, ...parts: (IPreviewMessage | undefined)[]) {
	const messages = parts.filter(p => p !== undefined);
	if (!messages.length || !item.attributes) return;
	item.previewMessages = messages;
	item.attributes.previewGenerated = true;
	if (typeof original === "string" && original) item.attributes.previewOriginal = original;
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

/** 活动属性在工作台中的字段定义 */
export interface IField {
	/** 活动属性在 `IDecodedEntity.attributes` 中的键名，如 `stage` */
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

	/** 读数口径，与 `IDecodedMeasurement.mode` 一致 */
	mode: IDecodedMeasurement["mode"];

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
export interface IDecodedEvidenceRef {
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

	/** 重放后文档或查询行内的逻辑位置，不用于定位物理文件 */
	logicalPointer?: string;

	/** 证据名称，如 `工具返回` */
	label?: string;

	/** 插件生成的证据名称，未声明时保留原始标签 */
	labelMessage?: ILocalizedMessage;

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

/** 会话参与者，如用户、主代理或子代理 */
export interface IActor {
	/** 入口内唯一的参与者 ID，如 `review` */
	id: string;

	/** 参与者名称 */
	name: string;

	/** 由插件生成的参与者名称，真实用户名不提供此项 */
	nameMessage?: ILocalizedMessage;

	/** 参与者角色，如 `subagent` */
	role?: string;
}

/** 会话中的一条活动记录，如用户消息或工具调用 */
export interface IDecodedEntity {
	/** 入口内稳定且唯一的活动标识，如 `tool-7` */
	id: string;

	/** 记录形式，分为离散事件、持续区间和观察记录 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如 `message.user` 或 `tool` */
	kind: string;

	/** 活动标题 */
	title: string;

	/** 来源确认的发言角色与阶段，标题不参与业务判断 */
	message?: IMessageRole;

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
	evidence: IDecodedEvidenceRef[];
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
	evidence?: IDecodedEvidenceRef[];
}

/** 会话中跟踪的工作区文件 */
export interface IArtifact {
	/** 入口内唯一的文件标识，如 `src/cart.ts` */
	id: string;

	/** 文件在工作区中的路径，如 `src/cart.ts` */
	path: string;
}

/** 与一次活动关联的文件版本或变更记录 */
export interface IDecodedRevision {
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
	evidence?: IDecodedEvidenceRef[];
}

/** 一次活动的指标读数，如模型响应的输出 Token 数 */
export interface IDecodedMeasurement {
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

	/** 来源确认的测量时点，缺省时仅有记录顺序，不能借用所属活动的起点 */
	at?: ITime;

	/** 读数的来源证据 */
	evidence?: IDecodedEvidenceRef[];
}

/** 会话还原或分析中发现的数据缺失、歧义等问题 */
export interface IDecodedDiagnostic {
	/** 诊断原因码，宿主生成的部分读取提示使用 `source.partial` */
	code?: string;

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
	evidence?: IDecodedEvidenceRef[];
}

/** 数据源从选定入口还原的一批追踪记录 */
export interface IDecodedTraceBatch {
	/** 会话参与者 */
	actors?: IActor[];

	/** 会话活动记录 */
	entities?: IDecodedEntity[];

	/** 活动或文件间的有向关系 */
	relations?: IRelation[];

	/** 涉及的工作区文件 */
	artifacts?: IArtifact[];

	/** 文件版本与变更记录 */
	revisions?: IDecodedRevision[];

	/** 各项活动的指标读数 */
	measurements?: IDecodedMeasurement[];

	/** 数据缺失或关联歧义等诊断信息 */
	diagnostics?: IDecodedDiagnostic[];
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
export interface IDecodedSourceLine {
	/** 本行（含换行符）之后的首个字节偏移，从 0 开始，按解压后内容计算 */
	endOffset: number;

	/** 该行解析出的 JSON 值 */
	value: any;

	/** 本行的路径、行号、起始偏移和原文 */
	ref: IDecodedEvidenceRef;
}

/** 数据根目录内的只读文件服务 */
export interface IDecoderFiles {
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
	 * 从头分段读取，自动解压 `.zst`，块边界与 UTF-8 字符或物理行无关
	 * @param path 文件相对路径
	 * @param maxBytes 解压后最多交付的字节数，省略时读至文件结束
	 */
	chunks(path: string, maxBytes?: number): AsyncIterable<Uint8Array>;

	/**
	 * 核验单文件入口的资源路径
	 * @param entry 目录中选定的文件入口
	 * @returns 文件相对于数据根目录的路径，如 `sessions/demo01.jsonl`
	 */
	resolve(entry: IDecodedEntryPoint): Promise<string>;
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
export interface IDecoderContext {
	/**
	 * 按显示顺序登记活动中的图片，宿主只保存已读取记录中的定位信息
	 * @param entity 图片所属的消息、工具回执或其他活动标识
	 * @param ref 图片所在原始记录的证据，JSONL 需提供从 1 开始的物理行号
	 * @param value 图片字段原值，支持图片数据 URL、Base64 和本机附件绝对路径，缺省表示只剩图片标记
	 * @param source 仅当协议明确声明为本机附件时传入 `file`，缺省按内嵌数据处理
	 */
	image?: (entity: string, ref: IDecodedEvidenceRef, value?: string, source?: "file") => void;

	/**
	 * 将仍需补充关联的可变活动交给宿主暂存，长正文可延迟读取，后续赋值仍有效
	 * @param entity 当前任务内正在构造的活动，调用本方法不会向引擎提交批次
	 */
	stage?: (entity: IDecodedEntity) => void;

	/** 源文件的只读访问服务 */
	files: IDecoderFiles;

	/** 来源数据库的只读查询服务 */
	sqlite: ISQLite;

	/** 当前任务的取消信号 */
	signal: AbortSignal;

	/**
	 * 逐行解析 JSONL，跳过空白行并保留原始位置
	 * @param path 日志相对路径，如 `sessions/demo01.jsonl`
	 */
	jsonl(path: string): AsyncIterable<IDecodedSourceLine>;

	/**
	 * 将整个文件解析为一个 JSON 值
	 * @param path 文档相对路径，如 `state.json`
	 */
	json(path: string): Promise<any>;

	/** 会话目录项的构造工具 */
	session: IDecoderSessionHelpers;

	/** 活动记录的构造工具 */
	events: IDecoderEventHelpers;
}

/** 单文件会话的目录项构造工具 */
export interface IDecoderSessionHelpers {
	/**
	 * 以文件相对路径为会话 ID 和入口 ID，生成单入口会话
	 * @param file `ctx.files.glob` 返回的文件信息
	 */
	fromFile(file: IResource): IDecodedSessionDescriptor;
}

/** 从来源记录中提取的一条对话消息 */
export interface IDecodedMessage {
	/** 发送者角色，如 `user` 或 `assistant` */
	role: string;

	/** 消息正文 */
	text: string;

	/** 消息发送时间，Unix 毫秒时间戳 */
	time?: number;

	/** 消息在原始记录中的位置 */
	evidence: IDecodedEvidenceRef;
}

/** 将对话消息封装为追踪事件的工具 */
export interface IDecoderEventHelpers {
	/**
	 * 将对话消息转换为单个事件
	 * @param message 带来源证据的对话消息
	 * @returns 仅含该事件的批次，事件序号在当前上下文中从 0 递增
	 */
	message(message: IDecodedMessage): IDecodedTraceBatch;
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

/** 模板参数的语义类型，时间与时长以毫秒计 */
export type TArgKind = "raw" | "number" | "integer" | "durationMs" | "instantMs" | "bytes" | "list" | "message";

/** 地区复数规则的类别 */
export type TPlural = "zero" | "one" | "two" | "few" | "many" | "other";

/** 由组件声明、可供独立语言包补译的消息定义 */
export interface IMessageDefinition {
	/** 未填值的英文默认模板，如 `Read {path}` */
	defaultMessage: string;

	/** 模板中每个命名参数的类型，无参数时为空对象 */
	args: Record<string, TArgKind>;

	/** 选择复数分支的数值参数名 */
	pluralBy?: string;

	/** 供译者参考的使用场景 */
	context: string;

	/** 以地区为键的内置译文，可按地区定义不同复数分支 */
	translations?: Record<string, string | Partial<Record<TPlural, string>>>;
}

/** 对插件自身消息目录的引用，不携带已拼接的展示标题 */
export interface IMessageRef {
	/** 插件内唯一的局部键，如 `readFile` */
	key: string;

	/** 未格式化的命名参数，嵌入的消息引用沿用相同插件作用域 */
	args?: Record<string, string | number | string[] | IMessageRef>;
}

/** 明确区分产品原文和应用生成文案 */
export type TDisplayText = {
	/** 需原样保留的用户输入、产品标题或技术名称 */
	raw: string;
} | {
	/** 需按当前语言渲染的消息 */
	message: IMessageRef;
};

/** 标注读取来源和资源版本的证据，位置沿用解压后的字节与物理行 */
export interface IEvidenceRef extends Omit<IDecodedEvidenceRef, "label" | "labelMessage"> {
	/** 已授权的逻辑根，如 `default` */
	root: string;

	/** 读取时由宿主提供的不透明版本标记 */
	resourceVersion: string;

	/** 原生证据名或本地化名称 */
	label?: TDisplayText;
}

/** 记录的原始执行流与历史范围 */
export interface IScope {
	/** 执行流的局部身份，如 `thread-1` */
	stream: string;

	/** 物理分段或回放代际，如 `part-3` */
	segment: string;

	/** 当前有效历史、继承副本、已失效尾段或归属未明 */
	history: "current" | "inherited" | "superseded" | "unknown";

	/** 核实过的原始归属键 */
	origin?: ICorrelationKey;

	/** 在执行流中已消歧的轮次实例 */
	turn?: string;
}

/** 发言者与发言阶段，独立于实体的观察方式 */
export interface IMessageRole {
	/** 提供原始消息的角色 */
	speaker: "user" | "assistant" | "system" | "other";

	/** 由来源证明的阶段，结束轮次与显式最终回复分开 */
	stage: "input" | "followUp" | "delegatedInput" | "progress" | "turnEnd" | "final" | "unknown";
}

/** 时间基准与时钟域内的时点 */
export interface ITime {
	/** 具备相同时间基准及代际的时钟域 */
	clock: string;

	/** 域内时间坐标，单位为毫秒 */
	ms: number;
}

/** 可以跨产品查询的动作与插件专用扩展动作 */
export type TAction = "file.read" | "file.write" | "file.edit" | "file.delete" | "file.move" | "file.list" | "file.search"
	| "text.search" | "command.run" | "agent.delegate" | "web.search" | "web.fetch" | "tool.call" | `plugin.${string}.${string}`;

/** 动作引用的资源，区分目标线索与观察到的访问 */
export interface IResourceTarget {
	/** 资源类别 */
	kind: "file" | "directory" | "uri" | "pattern" | "other";

	/** 日志原始值，不按查看者机器解析相对路径 */
	value: string;

	/** 来源确认的相对路径基准 */
	base?: string;

	/** 目标来自参数、静态解析、提示或实际观察 */
	basis: "argument" | "static" | "hint" | "observed";

	/** 已确认关联的资源 ID */
	artifact?: string;

	/** 请求或返回的范围，具体含义由所属事实决定 */
	range?: {
		/** 起始行号，从 1 开始 */
		firstLine: number;

		/** 行数或所请求的行数上限 */
		lineCount?: number;
	};
}

/** 单个事实上的业务动作，各阶段独立保存原始输入 */
export interface IAction {
	/** 标准动作或带有插件命名空间的扩展动作 */
	kind: TAction;

	/** 来源工具原名 */
	nativeName?: string;

	/** 按原顺序保存的目标 */
	targets?: IResourceTarget[];

	/** 搜索表达式 */
	pattern?: string;

	/** 文件范围过滤器 */
	glob?: string;

	/** 可独立检索的原始输入 */
	input?: string;

	/** 明确取得的命令参数 */
	command?: {
		/** 原始命令的静态解释，范围以 raw 的 UTF-16 下标表示 */
		analysis?: import("./commands.js").ICommandAnalysis;

		/** 命令原文 */
		raw: string;

		/** 是否已被原始记录截断，截断片段不可视为完整命令 */
		truncated?: boolean;

		/** 已知的命令解释器名称 */
		shell?: string;

		/** 来源工作目录 */
		cwd?: string;

		/** 原生参数数组 */
		argv?: string[];
	};

	/** 封装脚本，不能据此断言内部命令已经执行 */
	script?: {
		/** 脚本原文 */
		raw: string;

		/** 来源声明的语言 */
		language?: string;
	};

	/** 独立保留各方给出的用途说明 */
	purposes?: {
		/** 原话来源 */
		source: "agent" | "user" | "host" | "runtime";

		/** 用途描述、目标、权限理由或展示说明 */
		role: "description" | "goal" | "justification" | "display";

		/** 未翻译的原始说明 */
		text: string;
	}[];
}

/** 单个事实可证明的结果，不包含引擎归并后的冲突状态 */
export type TOutcome = "success" | "failed" | "cancelled" | "denied" | "unknown";

/** 执行、交付或观察对应的结果与摘要 */
export interface IResult {
	/** 当前主体的业务结果 */
	outcome: TOutcome;

	/** 进程退出值 */
	exitCode?: number;

	/** 可用于聚合与本地化的原因码 */
	reasonCode?: string;

	/** 业务层结果含义，如 `noMatches` */
	meaning?: string;

	/** 输出原文或受限片段 */
	output?: string;

	/** 按原顺序保留的摘要短语 */
	summaries?: {
		/** 可本地化的结果短语 */
		message: IMessageRef;

		/** 是否为清单的主结果，每份结果至多一项 */
		primary?: boolean;
	}[];
}

/** 可追溯到所属实体证据的公共事实字段 */
export interface IFactBase {
	/** 入口内唯一的局部事实 ID */
	id: string;

	/** 本角色自身的原生身份，不得借用其他端点的键 */
	identity?: ICorrelationKey;

	/** 所属实体的证据下标集合，从 0 开始 */
	evidence: number[];

	/** 该阶段已确认的动作与输入 */
	action?: IAction;

	/** 该事实自身的时点 */
	at?: ITime;

	/** 可独立核对的来源上报耗时 */
	reported?: {
		/** 原始数值 */
		value: number;

		/** 原生单位 */
		unit: string;

		/** 单位经验证后换算的毫秒数 */
		ms?: number;

		/** 原始字段名或定位表达式 */
		source: string;
	}[];
}

/** 来源通道的可观测能力 */
export type TCoverage = "observable" | "unavailable" | "unknown";

/** 操作陈述的六种独立角色，一个实体可以同时提供多个角色 */
export type TFact = IFactBase & ({
	/** 模型给出的工具提议 */
	role: "proposal";

	/** 是否能观察模型通道的结果，缺省时未知 */
	modelResponse?: TCoverage;
} | {
	/** 已提交的工具请求 */
	role: "invocation";

	/** 请求用途 */
	mode: "submit" | "poll" | "input" | "cancel";

	/** 该请求的主响应通道 */
	response: {
		/** 工具通道或控制通道 */
		channel: "tool" | "control";

		/** 通道能否观测 */
		coverage: TCoverage;
	};

	/** 有证据的启动前决定 */
	decision?: "denied" | "cancelled";
} | {
	/** 可以单独核实的执行尝试 */
	role: "execution";

	/** 尝试的计量单位 */
	unit: "command" | "tool" | "task" | "other";

	/** 已知的运行阶段 */
	lifecycle: "started" | "running" | "ended" | "unknown";

	/** 真实启动时点 */
	start?: ITime;

	/** 真实结束时点 */
	end?: ITime;

	/** 该次尝试的结果 */
	result?: IResult;
} | {
	/** 宿主观察 */
	role: "observation";

	/** 观察者标识 */
	observer: string;

	/** 宿主展示的进度 */
	progress: "pending" | "running" | "complete" | "unknown";

	/** 宿主所见的结果 */
	result?: IResult;
} | {
	/** 一份交付到指定通道的回执 */
	role: "receipt";

	/** 接收回执的通道 */
	channel: "tool" | "model" | "control";

	/** 本次交付的阶段 */
	stage: "accepted" | "progress" | "partial" | "completed" | "unknown";

	/** 是否结束所属通道的本次请求 */
	finalForRequest?: boolean;

	/** 分片下标，从 0 开始 */
	part?: number;

	/** 本次交付报告的结果 */
	result?: IResult;
} | {
	/** 确认的文件访问或改变 */
	role: "effect";

	/** 实际影响类型 */
	change: "read" | "create" | "modify" | "delete" | "move";

	/** 受影响的资源 ID */
	artifact: string;

	/** 移动前的资源 ID */
	previousArtifact?: string;
});

/** 按角色提取事实分支，便于插件和分析器声明单一角色的输入输出 */
export type TFactOf<Role extends TFact["role"]> = Extract<TFact, Record<"role", Role>>;

/** 实体保留原始载体与作用域，将结果放在对应事实中 */
export interface IEntity extends Omit<IDecodedEntity, "title" | "titleMessage" | "previewMessages" | "outcome" | "evidence"> {
	/** 无操作结果的记录附注，如进度或归档摘要 */
	annotations?: IResult["summaries"];

	/** 记录自身的状态，不能替代操作事实的结论 */
	status?: IDecodedEntity["outcome"];

	/** 活动的历史归属 */
	scope: IScope;

	/** 可选的展示名称 */
	label?: TDisplayText;

	/** 发言角色及阶段 */
	message?: IMessageRole;

	/** 辅助记录分类 */
	auxiliary?: "mirror" | "fragment" | "reminder" | "boundary" | "metadata";

	/** 按记录中原始顺序提交的事实 */
	facts?: TFact[];

	/** 该实体的证据，事实按下标引用 */
	evidence: IEvidenceRef[];
}

/** 入口内的对象引用，类型与局部 ID 共同决定身份 */
export type TRef = {
	/** 端点所属集合 */
	type: "entity" | "fact" | "actor" | "artifact" | "revision";

	/** 端点的局部 ID */
	id: string;
};

/** 已确认关系或候选关系的共同依据 */
interface ILinkBase {
	/** 关系的本地起点 */
	from: TRef;

	/** 关联的确定程度 */
	confidence: "confirmed" | "inferred";

	/** 稳定的业务关系名称 */
	kind: string;

	/** 关联依据码，如 `nativeReference` */
	basis: string;

	/** 关系本身的证据 */
	evidence?: IEvidenceRef[];
}

/** 两端都在本地入口的显式关系 */
export interface ILink extends ILinkBase {
	/** 本地终点 */
	to: TRef;
}

/** 引用可能跨批次、跨来源的原生目标身份 */
export interface IKeyReference extends ILinkBase {
	/** 被引用的事实角色 */
	targetRole: TFact["role"];

	/** 被引用事实的原生键 */
	key: ICorrelationKey;
}

/** 可区分初始状态、状态快照和真实变化的修订 */
export interface IRevision extends Omit<IDecodedRevision, "evidence"> {
	/** 所表示的版本类别 */
	kind: "baseline" | "snapshot" | "change";

	/** 修订证据 */
	evidence?: IEvidenceRef[];
}

/** 可核对来源顺序和原始身份的读数 */
export interface IMeasurement extends Omit<IDecodedMeasurement, "evidence" | "deduplicationKey"> {
	/** 入口内的稳定读数 ID */
	id: string;

	/** 同一计量范围内的去重键，有明确更正顺序时才可取末值 */
	deduplicationKey?: string;

	/** 同范围内可比较的原始序号 */
	sourceOrder?: number;

	/** 该读数的来源证据 */
	evidence?: IEvidenceRef[];
}

/** 使用稳定错误码和消息引用的诊断 */
export interface IDiagnostic extends Omit<IDecodedDiagnostic, "message" | "messageRef" | "evidence"> {
	/** 诊断原因码 */
	code: string;

	/** 诊断消息引用 */
	message: IMessageRef;

	/** 问题出处 */
	evidence?: IEvidenceRef[];
}

/** 单个追踪批次，局部引用可跨批前向指向 */
export interface ITraceBatch extends Pick<IDecodedTraceBatch, "actors" | "artifacts"> {
	/** 活动实体 */
	entities?: IEntity[];

	/** 本地关系 */
	relations?: ILink[];

	/** 尚需按原生身份查找的引用 */
	references?: IKeyReference[];

	/** 文件变化和状态 */
	revisions?: IRevision[];

	/** 计量读数 */
	measurements?: IMeasurement[];

	/** 来源诊断 */
	diagnostics?: IDiagnostic[];
}

/** 独立分析器允许追加的输出 */
export interface IAnalysisBatch extends Pick<ITraceBatch, "diagnostics" | "measurements"> {}

/** 产品在同一批原始记录上补全标准事实、作用域与显式关系的映射函数 */
export type TSemanticMapper = (source: Required<IDecodedTraceBatch>, batch: Required<ITraceBatch>) => void;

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
	translations: TTranslations;

	/** 插件提供的关联键命名空间，如 `["claude.tool"]` */
	provides?: string[];

	/** 插件引用的外部关联键命名空间 */
	consumes?: string[];

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}

/** 目录入口，资源路径相对于指定根 */
export interface IEntryPoint extends Omit<IDecodedEntryPoint, "title" | "titleMessage"> {
	/** 原生名称或生成的入口名称 */
	label?: TDisplayText;

	/** 入口资源的授权根别名，省略表示默认根 */
	root?: string;
}

/** 支持多入口与多授权根的会话目录 */
export interface ISessionDescriptor extends Omit<IDecodedSessionDescriptor, "title" | "titleMessage" | "entries" | "notice" | "noticeMessage"> {
	/** 用户提供的标题或插件的生成名称 */
	label: TDisplayText;

	/** 可打开的入口，诊断项允许为空 */
	entries: IEntryPoint[];

	/** 入口的来源说明或状态提示 */
	notice?: TDisplayText;
}

/** 带版本证据的 JSONL 记录 */
export interface ISourceLine extends Omit<IDecodedSourceLine, "ref"> {
	/** 记录的授权根、资源版本及定位 */
	ref: IEvidenceRef;
}

/** 单文件会话的构造辅助 */
export interface ISessionHelpers {
	/**
	 * 根据文件和当前根生成带稳定身份的会话
	 * @param file 当前根枚举的资源
	 */
	fromFile(file: IResource): ISessionDescriptor;
}

/** 纯消息插件的最小输入 */
export interface IMessage extends Omit<IDecodedMessage, "role" | "evidence"> {
	/** 原始发言角色 */
	role: IMessageRole["speaker"];

	/** 发言阶段，省略时未知 */
	stage?: IMessageRole["stage"];

	/** 历史范围，默认由当前来源确定 */
	scope?: IScope;

	/** 原始消息出处 */
	evidence: IEvidenceRef;
}

/** 活动构造辅助 */
export interface IEventHelpers {
	/**
	 * 将一条原始发言构造成追踪批次，不制造操作事实
	 * @param message 原始发言与证据
	 */
	message(message: IMessage): ITraceBatch;
}

/** 入口解析时同时核验所属逻辑根 */
export interface IFiles extends Omit<IDecoderFiles, "resolve"> {
	/**
	 * 返回已核验的入口相对路径
	 * @param entry 在当前授权根打开的入口
	 */
	resolve(entry: IEntryPoint): Promise<string>;
}

/** 绑定单个授权根的只读来源服务 */
export interface IPluginRoot extends Pick<IDecoderContext, "sqlite" | "json" | "image"> {
	/** 当前根内的只读文件操作 */
	files: IFiles;

	/**
	 * 逐行解析来源并标明资源版本
	 * @param path 相对于当前根的 JSONL 文件名
	 */
	jsonl(path: string): AsyncIterable<ISourceLine>;

	/**
	 * 获取本次任务已读取的文件定位
	 * @param path 已读取文件相对于当前根的路径
	 */
	evidence(path: string): IEvidenceRef;

	/** 当前根内单文件会话的构造工具 */
	session: ISessionHelpers;

	/** 活动构造工具 */
	events: IEventHelpers;
}

/** 来源任务共享默认根和可选的其他授权根 */
export interface IPluginContext extends IPluginRoot {
	/** 请求宿主提前暂存解码中的长字段，正式提交仍须通过完整校验 */
	stage?: IDecoderContext["stage"];

	/** 宿主本次任务的取消信号 */
	signal: AbortSignal;

	/**
	 * 获取已授权的命名根，可选根未绑定时返回空
	 * @param id 插件声明的逻辑根 ID
	 */
	root(id: string): IPluginRoot | undefined;
}

/** 来源的发现和还原接口 */
export interface ISourceProvider {
	/**
	 * 枚举轻量会话目录
	 * @param ctx 发现任务的读取上下文
	 */
	discover(ctx: IPluginContext): AsyncIterable<ISessionDescriptor>;

	/**
	 * 分批发出入口的追踪材料
	 * @param ctx 当前还原任务的读取上下文
	 * @param entry 用户选中的入口
	 */
	open(ctx: IPluginContext, entry: IEntryPoint): AsyncIterable<ITraceBatch>;
}

/** 引擎确定的结果，可能因多份证据冲突而无法唯一判定 */
export type TResolution = TOutcome | "conflict";

/** 一个提议或请求在自身主通道上的响应，轮询与初次提交分别保存 */
export interface IRequestResolution {
	/** 请求或提议的规范事实 ID */
	fact: string;

	/** 确认响应本主体的全部回执，包含其他通道及分片 */
	receipts: string[];

	/** 主通道唯一终回执的规范事实 ID */
	terminalReceipt?: string;

	/** 提交至主通道终回执的未舍入毫秒值，无法证明时省略 */
	durationMs?: number;

	/** 本主体的终态，缺少明确结论时为未知 */
	outcome: TResolution;

	/** 是否存在相互矛盾的终态或无法区分的终回执 */
	conflict: boolean;
}

/** 由引擎派生的阅读单元，只读分析视图提供此类型 */
export interface IOperation {
	/** 操作的稳定标识 */
	id: string;

	/** 锚点事实 ID */
	anchor: string;

	/** 锚点角色 */
	basis: TFact["role"];

	/** 父操作 ID */
	parent?: string;

	/** 按角色列出的直接成员事实 ID */
	members: Partial<Record<TFact["role"], string[]>>;

	/** 相关端点及其关联依据 */
	related: ILink[];

	/** 主请求的结果 */
	requestOutcome?: TResolution;

	/** 每个直接成员请求和模型提议的独立响应 */
	responses: IRequestResolution[];

	/** 可独立选中的尝试 */
	attempts: {
		/** 执行事实 ID */
		fact: string;

		/** 执行结果 */
		outcome: TResolution;

		/** 有来源证明的尝试起点 */
		start?: ITime;

		/** 有来源证明的尝试终点 */
		end?: ITime;

		/** 已知的实际执行耗时，单位为毫秒 */
		executionMs?: number;
	}[];

	/** 主响应通道的唯一终回执 ID */
	terminalReceipt?: string;

	/** 主请求到终回执的响应时长，单位为毫秒 */
	durationMs?: number;

	/** 操作相关的诊断码 */
	diagnostics: string[];
}

/** 原始局部端点与规范身份之间的可逆索引 */
export interface IIdentityRow {
	/** 端点所在的集合，实体映射仅收录发言 */
	type: "fact" | "entity";

	/** 原始端点 ID */
	id: string;

	/** 归并后的代表 ID */
	canonical: string;

	/** 所属操作 ID，仅用于事实端点 */
	operation?: string;
}

/** 身份冲突或原生引用未解决的依据 */
export interface IIdentityIssue {
	/** 稳定原因码 */
	code: string;

	/** 受影响的局部端点或候选 ID */
	ids: string[];
}

/** 分析器按表访问已核验快照时的单行类型 */
export interface ISnapshotTables {
	/** 参与者 */
	actors: IActor;

	/** 证据载体 */
	entities: IEntity;

	/** 展平后的操作事实，证据下标仍指向所属实体 */
	facts: TFact & {
		/** 提供原始证据的实体 ID */
		entity: string;
	};

	/** 确认关系与推断候选 */
	relations: ILink;

	/** 原生引用 */
	references: IKeyReference;

	/** 规范化关系及已解析的原生引用，按类型和置信度分别去重 */
	links: ILink;

	/** 尚无唯一目标的原生引用 */
	unresolved: IKeyReference;

	/** 原始端点、规范身份和操作的对照表 */
	identities: IIdentityRow;

	/** 全量关联中的争议或资料缺口 */
	issues: IIdentityIssue;

	/** 资源 */
	artifacts: IArtifact;

	/** 修订 */
	revisions: IRevision;

	/** 计量读数 */
	measurements: IMeasurement;

	/** 来源诊断 */
	diagnostics: IDiagnostic;

	/** 引擎按规范事实生成的操作，含独立的控制请求与执行尝试 */
	operations: IOperation;
}

/** 绑定单个版本的只读分页视图 */
export interface IReadonlySnapshot {
	/** 快照标识 */
	readonly id: string;

	/**
	 * 获取指定集合的一页记录
	 * @param table 集合名
	 * @param offset 首条记录的下标，从 0 开始
	 * @param limit 最多读取的记录数，取 1 至 2000
	 */
	page<K extends keyof ISnapshotTables>(table: K, offset: number, limit: number): Promise<readonly ISnapshotTables[K][]>;
}

/** 带消息引用的声明项，沿用已有的字段与渲染类别 */
type TContribution<T> = Omit<T, "title" | "titleMessage"> & {
	/** 展示标题的局部消息引用 */
	label: IMessageRef;
};

/** 声明式展示能力，不允许插件提供 UI 代码 */
export interface IContributions {
	/** 扩展字段 */
	fields?: TContribution<IField>[];

	/** 指标定义 */
	metrics?: TContribution<IMetric>[];

	/** 轨道声明 */
	tracks?: TContribution<ITrack>[];

	/** 列声明 */
	columns?: TContribution<IColumn>[];

	/** 详情分组 */
	inspectors?: TContribution<IInspector>[];
}

/** 一个由用户授权并由宿主绑定的附加数据根 */
export interface IRootDeclaration {
	/** 插件内唯一的逻辑名称，默认根名称 `default` 为宿主保留 */
	id: string;

	/** 是否为发现与回放必需的来源 */
	required: boolean;

	/** 供用户核对用途的消息 */
	purpose: IMessageRef;
}

/** 插件声明及实现，至少提供一种来源或分析能力 */
export interface IPlugin {
	/** 插件唯一标识 */
	id: string;

	/** 插件品牌名 */
	name: string;

	/** 插件包版本 */
	version: string;

	/** 宿主接口版本 */
	apiVersion: 2;

	/** 除默认根以外需要用户绑定的只读根 */
	roots?: IRootDeclaration[];

	/** 原生日志发现和还原能力 */
	source?: ISourceProvider;

	/**
	 * 分批追加独立分析读数和诊断
	 * @param view 只读的来源快照
	 * @param signal 当前分析任务的取消信号
	 */
	analyze?(view: IReadonlySnapshot, signal: AbortSignal): AsyncIterable<IAnalysisBatch>;

	/** 可以提供的原生关联键命名空间 */
	provides?: string[];

	/** 可引用的外部关联键命名空间 */
	consumes?: string[];

	/** 声明式视图扩展 */
	contributes?: IContributions;

	/** 以插件内局部键注册的模板目录 */
	messages?: Record<string, IMessageDefinition>;

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}

/** 可跨进程传递原因码与安全参数的契约错误 */
export class ContractError extends Error {
	/** 稳定的校验规则码 */
	readonly code: string;

	/** 错误的非敏感本地化参数 */
	readonly args: Record<string, string | number>;

	/**
	 * 将规则失败封装为不携带原始数据的错误
	 * @param code 稳定错误码
	 * @param args 可公开展示的参数
	 */
	constructor(code: string, args: Record<string, string | number> = {}) {
		super(code);
		this.name = "ContractError";
		this.code = code;
		this.args = args;
	}
}

/**
 * 抛出可由宿主本地化的稳定规则码，避免将插件提交的原始数据拼入错误
 * @param valid 是否满足当前规则
 * @param code 规则失败时的错误码
 */
function requireContract(valid: unknown, code: string): asserts valid {
	if (!valid) throw new ContractError(code);
}

/**
 * 判断一个值是否为普通记录，排除数组与带有自定义序列化逻辑的类实例
 * @param value 待校验的值
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || prototype === Object.prototype;
}

/**
 * 校验跨进程值的纯数据约束，允许两处引用同一对象，拒绝当前路径中的循环
 * @param value 已去除入口函数的清单或批次数据
 */
export function validateSerializable(value: unknown): void {
	const active = new Set<object>();

	/**
	 * 检查一个数据节点，防止不受控的嵌套击穿调用栈
	 * @param node 当前递归层的值
	 */
	function visit(node: unknown) {
		if (node === null || typeof node === "string" || typeof node === "boolean" || Number.isFinite(node)) return;
		requireContract(Array.isArray(node) || isRecord(node), "serialization.value");
		requireContract(!active.has(node), "serialization.cycle");
		requireContract(active.size < 128, "serialization.depth");
		active.add(node);

		// 属性必须与实际传输的字段一一对应，不允许访问器、符号属性或稀疏数组
		const keys = Reflect.ownKeys(node);
		if (Array.isArray(node)) {
			requireContract(Object.getPrototypeOf(node) === Array.prototype && keys.length === node.length + 1, "serialization.array");
			keys.pop();
		}
		for (const [index, key] of keys.entries()) {
			requireContract(typeof key === "string" && (!Array.isArray(node) || key === String(index)), "serialization.key");
			const property = Object.getOwnPropertyDescriptor(node, key);
			requireContract(property?.enumerable && "value" in property, "serialization.property");
			visit(property.value);
		}
		active.delete(node);
	}

	visit(value);
}

const publicName = /^[a-zA-Z][\w-]*(?:\.[a-zA-Z0-9][\w-]*)*$/;
const argumentName = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const argumentKinds: readonly TArgKind[] = ["raw", "number", "integer", "durationMs", "instantMs", "bytes", "list", "message"];
const plurals: readonly TPlural[] = ["zero", "one", "two", "few", "many", "other"];

/**
 * 校验必需的文本字段，排除只有空白的值
 * @param value 待检查字段
 */
function text(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * 限制可序列化声明中的键，阻止混用未知字段或渲染属性
 * @param value 插件提供的对象
 * @param allowed 对象所属类型的字段名集合
 */
function onlyKeys(value: object, allowed: string[]) {
	return Object.keys(value).every(key => allowed.includes(key));
}

/**
 * 校验默认或内置模板，参数可以调换位置与重复出现，但不能增删
 * @param template 一条未填值模板
 * @param args 消息声明的参数类型
 */
function validateTemplate(template: unknown, args: IMessageDefinition["args"]) {
	requireContract(text(template) && !/[\u0000-\u001f\u007f]|<\/?[a-z][^>]*>/i.test(template), "message.template");
	const names = new Set<string>();
	const remainder = template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_, name) => {
		names.add(name);
		return "";
	});
	requireContract(!/[{}]/.test(remainder) && names.size === Object.keys(args).length
		&& [...names].every(name => Object.hasOwn(args, name)), "message.placeholder");
}

/**
 * 校验插件局部目录的声明、参数、语言与复数分支，不依赖当前显示语言
 * @param messages 由插件注册的消息目录
 */
export function validateMessages(messages: IPlugin["messages"]) {
	if (messages === undefined) return;
	requireContract(isRecord(messages), "message.catalog");
	for (const [key, definition] of Object.entries(messages)) {
		requireContract(publicName.test(key) && !/^(?:web|cli|core|plugin)\./.test(key), "message.namespace");
		requireContract(isRecord(definition) && onlyKeys(definition, ["defaultMessage", "args", "pluralBy", "context", "translations"])
			&& text(definition.context) && isRecord(definition.args), "message.definition");
		const { args, pluralBy, translations } = definition;
		for (const [name, kind] of Object.entries(args)) {
			requireContract(argumentName.test(name) && argumentKinds.includes(kind), "message.argument");
		}
		requireContract(pluralBy === undefined || text(pluralBy) && Object.hasOwn(args, pluralBy)
			&& (args[pluralBy] === "integer" || args[pluralBy] === "number"), "message.pluralBy");
		validateTemplate(definition.defaultMessage, args);

		// 内置译文与默认模板共用声明，检查语言标签规范化后是否重复
		if (translations === undefined) continue;
		requireContract(isRecord(translations), "message.translations");
		const locales = new Set<string>();
		for (const [locale, value] of Object.entries(translations)) {
			let tag: string;
			try {
				tag = Intl.getCanonicalLocales(locale)[0]!;
			} catch {
				throw new ContractError("message.locale");
			}
			requireContract(!locales.has(tag), "message.locale");
			locales.add(tag);
			if (typeof value === "string") {
				validateTemplate(value, args);
				continue;
			}
			requireContract(pluralBy && isRecord(value) && Object.keys(value).length, "message.plural");
			for (const [branch, template] of Object.entries(value)) {
				requireContract(plurals.includes(branch as TPlural), "message.plural");
				validateTemplate(template, args);
			}
		}
	}
}

/**
 * 检查一条已声明的消息及其递归参数，模板只从当前插件目录取得
 * @param plugin 已完成目录注册的插件
 * @param ref 来源提交的消息引用
 */
export function validateMessageRef(plugin: IPlugin, ref: unknown): asserts ref is IMessageRef {
	validateSerializable(ref);

	/**
	 * 逐个核对消息键与命名参数，嵌套消息与外层使用同一个作用域
	 * @param value 当前消息引用
	 */
	function visit(value: unknown) {
		requireContract(isRecord(value) && onlyKeys(value, ["key", "args"]) && text(value.key)
			&& plugin.messages && Object.hasOwn(plugin.messages, value.key), "message.reference");
		const spec = plugin.messages[value.key]!.args;
		const args = value.args === undefined ? {} : value.args;
		requireContract(isRecord(args) && Object.keys(args).length === Object.keys(spec).length, "message.arguments");
		for (const [name, kind] of Object.entries(spec)) {
			requireContract(Object.hasOwn(args, name), "message.arguments");
			const argument = args[name];
			if (kind === "message") visit(argument);
			else if (kind === "list") requireContract(Array.isArray(argument) && argument.every(v => typeof v === "string"), "message.list");
			else if (kind === "raw") requireContract(typeof argument === "string", "message.raw");
			else if (kind === "integer") requireContract(Number.isSafeInteger(argument), "message.integer");
			else if (kind === "bytes") requireContract(typeof argument === "number" && Number.isSafeInteger(argument) && argument >= 0, "message.bytes");
			else if (kind === "instantMs") requireContract(typeof argument === "number" && Number.isFinite(new Date(argument).getTime()), "message.instant");
			else requireContract(typeof argument === "number" && (kind !== "durationMs" || argument >= 0), "message.number");
		}
	}

	visit(ref);
}

/**
 * 校验一组声明并建立标识索引，避免同一组内重复定义或覆盖其他插件的扩展项
 * @param plugin 实际提供扩展的插件
 * @param entries 同类扩展声明
 * @param fields 该类扩展除标识和显示名称以外的合法字段
 * @param verify 按声明类别补充的业务校验
 */
function declarations<T extends {
	/** 同组内唯一的标识 */
	id: string;

	/** 该声明对应的标题 */
	label: IMessageRef;
}>(plugin: IPlugin, entries: T[] | undefined, fields: string[], verify: (item: T) => boolean) {
	const ids = new Set<string>();
	if (entries === undefined) return ids;
	requireContract(Array.isArray(entries), "plugin.contributions");
	const keys = ["id", "label", ...fields];
	for (const item of entries) {
		requireContract(isRecord(item) && text(item.id) && publicName.test(item.id)
			&& (!item.id.startsWith("plugin.") || item.id.startsWith("plugin." + plugin.id + ".")), "plugin.contributionId");
		requireContract(!ids.has(item.id), "plugin.duplicateContribution");
		requireContract(onlyKeys(item, keys) && verify(item), "plugin.contribution");
		validateMessageRef(plugin, item.label);
		ids.add(item.id);
	}
	return ids;
}

/**
 * 校验声明式扩展的类型、计量方式和交叉引用
 * @param plugin 已完成消息目录校验的插件
 */
function validateContributions(plugin: IPlugin) {
	const c = plugin.contributes;
	if (c === undefined) return;
	requireContract(isRecord(c as unknown) && onlyKeys(c, ["fields", "metrics", "tracks", "columns", "inspectors"]), "plugin.contributions");
	const fields = declarations(plugin, c.fields, ["type", "searchable", "sortable"], field =>
		["string", "number", "integer", "boolean"].includes(field.type)
		&& (field.searchable === undefined || typeof field.searchable === "boolean")
		&& (field.sortable === undefined || typeof field.sortable === "boolean"));
	const metrics = declarations(plugin, c.metrics, ["unit", "mode", "aggregation"], metric =>
		text(metric.unit) && ["delta", "cumulative", "gauge", "estimate"].includes(metric.mode)
		&& ["sum", "last", "max", "none"].includes(metric.aggregation)
		&& (metric.aggregation !== "sum" || metric.mode === "delta"));

	// 先建索引再检查引用，避免字段声明顺序影响有效性
	declarations(plugin, c.tracks, ["type", "kind", "metric"], track =>
		track.type === "counter" ? track.kind === undefined && text(track.metric) && metrics.has(track.metric)
			: ["event", "span"].includes(track.type) && text(track.kind) && track.metric === undefined);
	declarations(plugin, c.columns, ["field"], column => fields.has(column.field));
	declarations(plugin, c.inspectors, ["type", "fields"], inspector =>
		["properties", "json", "code", "markdown", "diff", "terminal", "table"].includes(inspector.type)
		&& Array.isArray(inspector.fields) && inspector.fields.length > 0 && inspector.fields.every(field => fields.has(field)));
}

/**
 * 检查插件的发布版本格式，允许预发布标识和构建信息
 * @param version 插件包声明的版本
 */
function validVersion(version: unknown): boolean {
	if (typeof version !== "string" || version.length > 256) return false;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(version);
	if (!match || match.slice(1, 4).some(n => /^0\d/.test(n) || !Number.isSafeInteger(Number(n)))) return false;

	// 预发布部分的纯数字标识不得带前导零，构建信息没有此约束
	return [match[4], match[5]].every((suffix, i) => suffix === undefined || suffix.split(".").every(part =>
		/^[0-9A-Za-z-]+$/.test(part) && (i === 1 || !/^0\d+$/.test(part))));
}

/**
 * 在插件作者侧和宿主内共同校验插件契约，注册失败不进入目录发现
 * @param value 从插件模块读取的默认导出
 */
export function validatePlugin(value: unknown): asserts value is IPlugin {
	requireContract(isRecord(value), "plugin.apiVersion");

	// 分离函数与公开元数据前先检查外层属性，防止解构执行访问器或漏掉隐藏声明
	for (const key of Reflect.ownKeys(value)) {
		const property = Object.getOwnPropertyDescriptor(value, key);
		requireContract(typeof key === "string" && property?.enumerable && "value" in property, "plugin.manifest");
	}
	requireContract(value.apiVersion === 2, "plugin.apiVersion");
	requireContract(text(value.id) && value.id.length <= 100 && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(value.id), "plugin.id");
	requireContract(text(value.name), "plugin.name");
	requireContract(validVersion(value.version), "plugin.version");
	const { source, analyze, ...manifest } = value;
	requireContract(source !== undefined || analyze !== undefined, "plugin.capability");
	if (source !== undefined) {
		requireContract(source !== null && typeof source === "object" && "discover" in source && typeof source.discover === "function"
			&& "open" in source && typeof source.open === "function", "plugin.source");
	}
	requireContract(analyze === undefined || typeof analyze === "function", "plugin.analyze");

	// 跨进程传输的清单只包含公开的纯数据字段
	validateSerializable(manifest);
	requireContract(onlyKeys(manifest, ["id", "name", "version", "apiVersion", "roots", "provides", "consumes",
		"contributes", "messages", "diagnostic"]), "plugin.manifest");
	requireContract(manifest.diagnostic === undefined || typeof manifest.diagnostic === "boolean", "plugin.diagnostic");
	for (const list of [manifest.provides, manifest.consumes]) {
		if (list === undefined) continue;
		requireContract(Array.isArray(list) && list.every(name => text(name) && publicName.test(name))
			&& new Set(list).size === list.length, "plugin.namespace");
	}

	// 先核对目录，后续的授权用途和展示项只引用已注册消息
	const plugin = value as unknown as IPlugin;
	validateMessages(plugin.messages);
	if (plugin.roots !== undefined) {
		requireContract(Array.isArray(plugin.roots), "plugin.roots");
		const names = new Set(["default"]);
		for (const root of plugin.roots) {
			requireContract(isRecord(root) && onlyKeys(root, ["id", "required", "purpose"]) && text(root.id)
				&& publicName.test(root.id) && !names.has(root.id) && typeof root.required === "boolean", "plugin.root");
			names.add(root.id);
			validateMessageRef(plugin, root.purpose);
		}
	}
	validateContributions(plugin);
}

/**
 * 声明符合插件契约的数据源或独立分析器
 * @param plugin 插件清单与实现
 */
export function definePlugin(plugin: IPlugin): IPlugin {
	validatePlugin(plugin);
	return plugin;
}
