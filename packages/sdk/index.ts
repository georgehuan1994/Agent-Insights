/**
 * 插件向工作台注册的展示规则，决定哪些活动属性可供检索和查看、哪些读数可供统计
 *
 * 每组声明的 `id` 在组内唯一，列和详情分组引用字段，数值轨道引用指标
 */
export interface IContributions {
	/** 从活动的 `attributes` 中选出的可检索或展示的字段 */
	fields?: IField[];

	/** 各项读数的单位、含义和汇总方式 */
	metrics?: IMetric[];

	/** 时间线上按活动类别或指标划分的轨道 */
	tracks?: ITrack[];

	/** 在事件表中单独成列的活动属性 */
	columns?: IColumn[];

	/** 在活动详情中一起展示的字段及其呈现方式 */
	inspectors?: IInspector[];
}

/** 工作台可识别的一项活动属性，事件表和详情面板通过字段 ID 读取它的值 */
export interface IField {
	/** 活动属性表 `attributes` 中的完整键名，如 `stage` */
	id: string;

	/** 工作台显示的字段名称，如 `执行阶段` */
	title: string;

	/** 属性值的数据类型，`integer` 表示只取整数的数值 */
	type: "string" | "number" | "integer" | "boolean";

	/** 是否在工作台提示可按此字段检索 */
	searchable?: boolean;

	/** 是否声明该字段的值可用于排序 */
	sortable?: boolean;
}

/** 一类计量读数的统计规则，说明读数代表什么，以及多次上报时如何汇总 */
export interface IMetric {
	/** 指标标识，由 `IMeasurement.metric` 引用，如 `tokens.output` */
	id: string;

	/** 统计视图中显示的指标名称，如 `输出 Token` */
	title: string;

	/** 指标的计量单位，应与读数的 `unit` 一致，如 `token` */
	unit: string;

	/** 此规则适用的读数口径，应与读数的 `mode` 一致 */
	mode: IMeasurement["mode"];

	/** 同组读数去重后求和、取末值、取最大值或分别保留，只有增量 `delta` 可求和 */
	aggregation: "sum" | "last" | "max" | "none";
}

/** 时间线上的一条轨道，将同类活动放在一起查看，或展示某项指标随时间的变化 */
export interface ITrack {
	/** 插件内的轨道标识，如 `tests` */
	id: string;

	/** 时间线上显示的轨道名称，如 `测试命令` */
	title: string;

	/** 轨道呈现的内容，`counter` 表示指标读数，`event` 表示事件点，`span` 表示持续区间 */
	type: "counter" | "event" | "span";

	/** 数值轨道使用的已注册指标 ID，`counter` 轨道必填，如 `tokens.output` */
	metric?: string;

	/** 事件或区间轨道要选取的活动类别，对应 `IEntity.kind`，如 `command` */
	kind?: string;
}

/** 事件表中的一列，每行从对应活动的指定属性取值 */
export interface IColumn {
	/** 插件内的列标识，如 `stage-column` */
	id: string;

	/** 事件表中的列标题，如 `阶段` */
	title: string;

	/** 取值所用的已注册字段 ID，对应 `IField.id`，如 `stage` */
	field: string;
}

/** 选中活动后在详情面板中展示的一组属性，由工作台用指定组件呈现 */
export interface IInspector {
	/** 插件内的分组标识，如 `stage-panel` */
	id: string;

	/** 详情面板中的分组标题，如 `执行阶段` */
	title: string;

	/** 工作台用来呈现这组属性的内置组件类型 */
	type: "properties" | "json" | "code" | "markdown" | "diff" | "terminal" | "table";

	/** 按展示顺序列出的已注册字段 ID，如 `["stage"]` */
	fields: string[];
}

/** 一条活动、关系或分析结果在原始材料中的出处，供使用者回到日志或结构化记录核对依据 */
export interface IEvidenceRef {
	/** 证据文件相对于插件数据根目录的路径，如 `sessions/demo01.jsonl` */
	path: string;

	/** 文件中的物理行号，从 1 开始，空行也占一行 */
	line?: number;

	/** 记录起点距文件开头的字节数，从 0 开始，压缩日志按解压后的内容计算 */
	offset?: number;

	/** 同一条记录内的内容块下标，从 0 开始，如 `1` 表示第二块 */
	block?: number;

	/** 记录内部的定位表达式，如第二个消息内容块的 JSON Pointer `/message/content/1` */
	pointer?: string;

	/** 说明这份证据能核对什么，如 `调用声明` 或 `工具返回` */
	label?: string;

	/** 插件选取的可展示原文或片段，省略时只提供位置，宿主发布前还会遮盖敏感内容 */
	raw?: string;

	/** 是否只提取了原始记录中的部分字段或内容块 */
	projected?: boolean;

	/** 是否已遮盖证据正文中的敏感内容 */
	masked?: boolean;
}

/**
 * 不同插件用来核对同一会话或同一次活动的标识
 *
 * 命名空间、作用域、原生标识和版本全部相同才匹配，避免误关联不同会话中重用的调用 ID
 */
export interface ICorrelationKey {
	/** 原生标识的种类，如 Claude 会话用 `claude.session`，工具调用用 `claude.tool` */
	namespace: string;

	/** 原生标识的有效范围，会话键可用空字符串，工具调用键可用所属会话 ID `demo01` */
	scope: string;

	/** 来源记录中的非空标识，如会话 ID `demo01` 或工具调用 ID `toolu_checkout_01` */
	value: string;

	/** 关联键格式的版本号，取正整数，默认为 1 */
	version?: number;
}

/**
 * 会话目录中可单独打开的一个分支，插件凭它找到还原该分支所需的文件或记录
 *
 * 同一个逻辑会话可以有多个入口，例如 Codex 的原始日志和历史分支
 */
export interface IEntryPoint {
	/** 会话内稳定且唯一的入口标识，Codex 的物理日志 ID 如 `123e4567-e89b-42d3-a456-426614174001` */
	id: string;

	/** 供用户区分同一会话下不同入口的名称，如 `历史分支` */
	title?: string;

	/** 单文件入口相对于数据根目录的路径，如 `sessions/demo01.jsonl`，可通过 `ctx.files.resolve` 核验 */
	resource?: string;

	/** 插件从 `discover` 传给 `open` 的可序列化参数，如跨日志检索所需的会话 ID 和文件列表 */
	data?: Record<string, unknown>;
}

/** 插件在发现阶段列出的一个逻辑会话或诊断项，供工作台在读取活动明细前展示目录、筛选会话和选择入口 */
export interface ISessionDescriptor {
	/** 同一来源内唯一的目录项标识，Codex 的逻辑线程 ID 如 `123e4567-e89b-42d3-a456-426614174000` */
	id: string;

	/** 会话列表中供用户识别该项的标题 */
	title: string;

	/** 可分别打开的入口，标识冲突等原因导致没有可用入口时传空数组 */
	entries: IEntryPoint[];

	/** 首选入口的 `id`，必须属于 `entries`，省略时工作台默认打开第一个可用入口 */
	preferred?: string;

	/** 会话所属工作区的目录或项目名，如 `D:\demo` */
	workspace?: string;

	/** 原始记录中标明的客户端名称，供目录展示和筛选 */
	client?: string;

	/** 最近活跃时刻，单位为自 Unix 纪元起的毫秒数 */
	updatedAt?: number;

	/** 是否已归档，归档会话默认不出现在主会话列表 */
	archived?: boolean;

	/** 父会话的 `id`，用于识别子代理会话 */
	parent?: string;

	/** 宿主诊断项的类别，分别对应窗口、宿主会话和文件追踪，普通会话省略 */
	diagnostic?: "window" | "session" | "files";

	/** 跨插件查找同一会话的关联键，用于缩小后续活动匹配的范围 */
	keys?: ICorrelationKey[];

	/** 有创建记录佐证的客户端名称，如 `UED`，来源唯一时用于标注匹配的原生会话 */
	origin?: string;

	/** 能证实由 `origin` 创建的会话键，省略时使用 `keys`，空数组表示没有已核实的会话 */
	originKeys?: ICorrelationKey[];

	/** 需要用户留意的入口状态或选择提示，如 `请选择要分析的历史分支` */
	notice?: string;
}

/** 会话中实际执行工作的参与者，同一入口内可分别记录主代理和各个子代理的活动 */
export interface IActor {
	/** 入口内唯一的参与者标识，由 `IEntity.actor` 引用，如 `review` */
	id: string;

	/** 界面显示的参与者名称，如 `代码审查` */
	name: string;

	/** 参与者在协作中的角色，如 `subagent` */
	role?: string;
}

/**
 * 插件从选定的会话入口还原的一条活动记录，例如一条消息、一次工具调用或宿主对调用结果的一次展示
 *
 * 同一次工具调用从发起到返回可以记为一个 `span`，宿主每次回放结果时另记一条 `observation`，避免重复计算执行次数
 */
export interface IEntity {
	/** 入口内唯一的活动标识，同一份材料重复解析时保持稳定，供关系、文件修订和计量引用，如 `tool-7` */
	id: string;

	/** 记录的形态，`event` 表示离散事件，`span` 表示持续区间，`observation` 表示宿主观察到的活动 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如用户消息 `message.user`、工具调用 `tool` 或插件自定义的 `ued.history` */
	kind: string;

	/** 事件列表和时间线上用于识别该活动的简短名称，如 `修改购物车逻辑` */
	title: string;

	/** 入口内的展示序号，取安全整数，工作台按升序排列活动，先后次序不代表因果关系 */
	sequence: number;

	/** 执行该活动的参与者 ID，对应 `IActor.id`，如 `review` */
	actor?: string;

	/** 事件发生或区间开始的时刻，按 `clock` 计时，单位为毫秒，未知时省略 */
	start?: number;

	/** 区间结束的时刻，与 `start` 使用同一时钟，单位为毫秒 */
	end?: number;

	/** 时间戳所属的时钟，默认为 `unix`，使用相对时间的日志应单独命名，如 `ued:logs/20260102T030405/window-3/acpProtocol.log` */
	clock?: string;

	/** 来源明确报告的非负耗时，单位为毫秒，缺少起止时刻时也可单独提供 */
	duration?: number;

	/** 活动的执行结果或当前状态，`pending` 表示仍在等待，`unknown` 表示无法判定 */
	outcome?: "success" | "failed" | "cancelled" | "denied" | "pending" | "unknown";

	/** 宿主记录观察的阶段，`live` 表示实时展示，`replay` 表示历史回放，`restore` 表示恢复会话 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 活动的可读正文，如消息内容或命令输出 */
	text?: string;

	/** 供检索和详情展示的结构化属性，如 `input`、`output`、`command` 和 `exitCode` */
	attributes?: Record<string, unknown>;

	/** 供其他插件核对同一次活动的关联键，如原生执行与宿主观察共有的工具调用键 */
	keys?: ICorrelationKey[];

	/** 支持这条记录的原始材料位置，可同时指向调用和返回，缺少可定位的材料时传空数组 */
	evidence: IEvidenceRef[];
}

/** 追踪中两个对象之间的有向关系，例如一次工具调用修改了某个文件 */
export interface IRelation {
	/** 关系起点的活动或文件 ID，如发起操作的 `tool-7` */
	from: string;

	/** 关系终点的活动或文件 ID，如被修改的 `src/cart.ts` */
	to: string;

	/** 从起点到终点的关系，如 `writes` 表示修改文件，`contains` 表示上级包含下级 */
	kind: string;

	/** 关系是否有直接依据，`confirmed` 表示已确认，`inferred` 表示推断，已确认的 `contains` 关系不可成环 */
	confidence: "confirmed" | "inferred";

	/** 能单独证明两端关联的材料，如同时给出调用 ID 与文件路径的日志记录 */
	evidence?: IEvidenceRef[];
}

/** 会话中被读取或修改的工作区文件，同一入口只需登记一次，各次修改由 `IRevision` 记录 */
export interface IArtifact {
	/** 入口内唯一的文件标识，供关系和修订记录引用，如 `src/cart.ts` */
	id: string;

	/** 代理操作的工作区文件路径，如 `src/cart.ts`，记录这次操作的日志路径见 `IEvidenceRef.path` */
	path: string;
}

/**
 * 一次活动对某个工作区文件造成的变更，用于追溯修改来源和比较前后内容
 *
 * 只提供来源中能确认的内容，只有补丁时可单独填写 `patch`
 */
export interface IRevision {
	/** 入口内唯一的修订标识，如 `tool-7:src/cart.ts` */
	id: string;

	/** 被修改文件的 `IArtifact.id`，如 `src/cart.ts` */
	artifact: string;

	/** 引起此次变更的 `IEntity.id`，如 `tool-7` */
	entity: string;

	/** 修改前的文件内容，空字符串表示已知为空，省略表示未知 */
	before?: string;

	/** 修改后的文件内容，空字符串表示已知为空，省略表示未知 */
	after?: string;

	/** 已记录的局部差异，如仅包含受影响行的统一格式补丁 */
	patch?: string;

	/** 此次修订在来源编辑历史中的位置，可使用编辑序号或对应活动的 `sequence` */
	epoch?: number;

	/** 与此次修订关联的编辑检查点 ID，如 `cp-2` */
	checkpoint?: string;

	/** 是否仍在当前编辑历史中生效，已撤销的变更可标为 `false`，未知时省略 */
	active?: boolean;

	/** 可核对文件内容、补丁或检查点的原始材料 */
	evidence?: IEvidenceRef[];
}

/**
 * 归属于一条活动的一次指标读数，例如一次模型响应消耗的输出 Token 数
 *
 * 工作台按统计范围、指标、单位和读数口径分组，再在组内去重和汇总
 */
export interface IMeasurement {
	/** 所测指标的标识，如 `tokens.output`，有展示声明时对应 `IMetric.id` */
	metric: string;

	/** 产生该读数的活动 ID，如 `model-2` */
	subject: string;

	/** 按指定单位记录的有限数值 */
	value: number;

	/** 读数的计量单位，如 `token` 或 `ms` */
	unit: string;

	/** 数值的含义，`delta` 为本次增量，`cumulative` 为累计值，`gauge` 为当前值，`estimate` 为估算值 */
	mode: "delta" | "cumulative" | "gauge" | "estimate";

	/** 读数覆盖的统计范围，如会话 `demo01`，主代理汇总与子代理明细应使用不同范围 */
	scope: string;

	/** 同组内标识同一份读数的键，如 `model-2/tokens.output`，键相同时保留最后一次上报，省略时分别保留 */
	deduplicationKey?: string;

	/** 记录该数值或估算依据的来源位置 */
	evidence?: IEvidenceRef[];
}

/** 插件在还原或分析会话时发现的数据问题，例如日志不完整或无法唯一确定某次调用的返回记录 */
export interface IDiagnostic {
	/** 向用户说明发现的问题及其对分析结果的影响 */
	message: string;

	/** 问题涉及的活动 ID，针对整份追踪的问题可省略 */
	entity?: string;

	/** 问题的严重程度，用于区分提示、警告和错误 */
	severity?: "info" | "warning" | "error";

	/** 无法唯一确定关联对象时保留的候选 ID，工作台可跳转到其中已知的活动 */
	candidates?: string[];

	/** 供用户核查问题的来源位置，如未能配对的工具返回所在行 */
	evidence?: IEvidenceRef[];
}

/**
 * 数据源在打开一个入口时交给宿主的一批追踪记录，只需提交新增的记录，未涉及的集合可省略
 *
 * 宿主合并同一入口的所有批次后统一校验引用，因此关系可以先于它指向的活动提交
 */
export interface ITraceBatch {
	/** 在当前入口中执行工作的参与者 */
	actors?: IActor[];

	/** 构成会话执行过程的事件、持续区间和宿主观察 */
	entities?: IEntity[];

	/** 活动或文件之间的归属、引用和操作关系 */
	relations?: IRelation[];

	/** 追踪涉及的工作区文件，供修订和关系引用 */
	artifacts?: IArtifact[];

	/** 各次活动引起的文件变更 */
	revisions?: IRevision[];

	/** 各项活动产生的指标读数 */
	measurements?: IMeasurement[];

	/** 还原或分析时发现的数据缺失、歧义等问题 */
	diagnostics?: IDiagnostic[];
}

/** 文件服务枚举出的一个源文件及其元数据，供插件筛选会话文件，无需先读取正文 */
export interface IResource {
	/** 相对于数据根目录的文件路径，使用正斜线分段，如 `sessions/demo01.jsonl` */
	key: string;

	/** 不含目录的文件名，如 `demo01.jsonl` */
	name: string;

	/** 磁盘上的文件大小，单位为字节，压缩文件取压缩后的大小 */
	size: number;

	/** 文件最后修改时刻，单位为自 Unix 纪元起的毫秒数 */
	mtime: number;
}

/** 一行 JSONL 解析出的值及其在源文件中的位置，插件可直接把 `ref` 作为活动证据 */
export interface ISourceLine {
	/** 本行结束后的字节偏移，从 0 开始，按解压后的 UTF-8 内容计算，计入行尾换行符所占的字节 */
	endOffset: number;

	/** 该行解析所得的 JSON 值，具体结构由来源格式决定 */
	value: any;

	/** 记录文件路径、物理行号、起始字节偏移及不含行尾换行符的原文 */
	ref: IEvidenceRef;
}

/** 插件在当前数据根目录内枚举和读取源文件的只读服务，使用相对路径访问文件 */
export interface IFiles {
	/**
	 * 逐个列出匹配路径模式的文件，跳过符号链接
	 * @param pattern 用正斜线分段的通配路径，如 `sessions/*.jsonl`
	 */
	glob(pattern: string): AsyncIterable<IResource>;

	/**
	 * 将文件内容按 UTF-8 读取为文本，遇到 `.zst` 文件时先解压
	 * @param path 相对于数据根目录的文件路径，如 `sessions/demo01.jsonl.zst`
	 * @param maxBytes 从文件开头取用的最大字节数，按解压后内容计算，省略时读取全文
	 */
	text(path: string, maxBytes?: number): Promise<string>;

	/**
	 * 从文件开头读取原始字节，保留压缩文件的压缩格式
	 * @param path 相对于数据根目录的文件路径
	 * @param maxBytes 最多读取的字节数，省略时读取整个文件
	 */
	bytes(path: string, maxBytes?: number): Promise<Uint8Array>;

	/**
	 * 核验单文件入口的资源路径，缺少 `resource` 或路径不可访问时抛出错误
	 * @param entry 发现阶段登记并由用户选中的文件入口
	 * @returns 可传给文件服务或 `ctx.jsonl` 的相对路径，如 `sessions/demo01.jsonl`
	 */
	resolve(entry: IEntryPoint): Promise<string>;
}

/** 插件查询来源 SQLite 数据库的只读服务，构建快照时对同一数据库的查询共用一个读事务 */
export interface ISQLite {
	/**
	 * 执行只读查询并返回所有匹配行，每行以结果列名为键
	 * @param path 数据库相对于数据根目录的路径，如 `state_5.sqlite`
	 * @param sql 以 `SELECT` 或 `WITH` 开头的查询，如 `SELECT title FROM threads WHERE id = ?`
	 * @param params 按占位符顺序绑定的参数值，省略时不绑定参数
	 */
	openReadonly(path: string, sql: string, params?: (string | number)[]): Promise<Record<string, any>[]>;
}

/** 宿主在发现会话或打开入口时传给数据源的上下文，提供当前数据根目录的读取服务和本次任务的取消信号 */
export interface IPluginContext {
	/** 枚举源文件、核验入口路径和读取文件内容的服务 */
	files: IFiles;

	/** 查询来源数据库中会话索引等记录的只读服务 */
	sqlite: ISQLite;

	/** 当前任务的取消信号，插件可在长时间解析或遍历期间检查 */
	signal: AbortSignal;

	/**
	 * 按物理行解析 JSONL，跳过空白行并为每条记录保留原始位置
	 *
	 * 首行或中间行解析失败时抛出错误，构建快照时遇到尚未写完的后续尾行则保留此前记录并报告诊断
	 * @param path 日志相对于数据根目录的路径，如 `sessions/demo01.jsonl`
	 * @returns 按文件顺序产出的记录，每条记录包含解析结果及对应的证据位置
	 */
	jsonl(path: string): AsyncIterable<ISourceLine>;

	/**
	 * 将整个文件解析为一个 JSON 值，解析失败时抛出错误
	 * @param path 文档相对于数据根目录的路径，如 `state.json`
	 */
	json(path: string): Promise<any>;

	/** 将枚举到的文件转换为会话目录项的工具 */
	session: ISessionHelpers;

	/** 将来源消息转换为工作台可展示的活动记录的工具 */
	events: IEventHelpers;
}

/** 为一个文件对应一个会话的数据源生成默认目录项 */
export interface ISessionHelpers {
	/**
	 * 用文件相对路径作为会话 ID 和唯一入口 ID，并用文件名和修改时间填充标题与最近活跃时间
	 * @param file 通过 `ctx.files.glob` 枚举到的文件
	 */
	fromFile(file: IResource): ISessionDescriptor;
}

/** 从来源记录中提取的一条对话消息，供 `ctx.events.message` 生成带证据的消息事件 */
export interface IMessage {
	/** 消息发送者的角色，如 `user` 或 `assistant`，用于生成 `message.user` 等活动类别 */
	role: string;

	/** 消息中供用户阅读的正文 */
	text: string;

	/** 消息发送时刻，单位为自 Unix 纪元起的毫秒数，未知时省略 */
	time?: number;

	/** 能区分该消息的来源位置，同一行含多条消息时用 `block` 或 `pointer` 区分 */
	evidence: IEvidenceRef;
}

/** 将提取出的对话消息封装为数据源可直接提交的追踪批次 */
export interface IEventHelpers {
	/**
	 * 将一条消息转换为一个事件，以证据路径、行号、内容块和定位表达式生成活动 ID
	 * @param message 已提取正文、角色和来源位置的消息
	 * @returns 仅含该消息事件的批次，`sequence` 在当前上下文中按调用顺序从 0 递增
	 */
	message(message: IMessage): ITraceBatch;
}

/** 插件读取原生会话数据的入口，先列出用户可选的会话和分支，再按选择还原执行过程 */
export interface ISourceProvider {
	/**
	 * 枚举会话目录项及其可打开的入口，供工作台展示和选择
	 * @param ctx 发现阶段用于枚举文件和查询会话索引的上下文
	 */
	discover(ctx: IPluginContext): AsyncIterable<ISessionDescriptor>;

	/**
	 * 读取选定分支所需的材料，逐批提交活动、关系、文件变更及相关分析数据
	 * @param ctx 为本次还原提供读取服务和取消信号的上下文
	 * @param entry 从 `discover` 返回的目录项中选出的入口，保留插件登记的资源路径和私有参数
	 */
	open(ctx: IPluginContext, entry: IEntryPoint): AsyncIterable<ITraceBatch>;
}

/**
 * 宿主加载的插件声明，描述插件的身份、数据来源、分析能力及工作台展示方式
 *
 * 插件至少提供 `source` 和 `analyze` 中的一项，也可以在还原自己的数据后继续分析
 */
export interface IPlugin {
	/** 插件的唯一标识，以小写英文字母开头，后续可用小写英文字母、数字、点和连字符，如 `my-agent` */
	id: string;

	/** 工作台展示的插件名称，如 `My Agent` */
	name: string;

	/** 插件自身的版本号，如 `0.1.0` */
	version: string;

	/** 插件实现的宿主接口版本，当前为 1 */
	apiVersion: 1;

	/** 负责发现会话和还原所选分支的数据源，独立分析插件可省略 */
	source?: ISourceProvider;

	/**
	 * 从已有追踪中提取额外的指标读数和诊断信息
	 * @param trace 供只读分析的追踪，带数据源的插件收到本次还原的副本，独立分析插件收到已遮盖敏感内容的快照
	 * @returns 要追加的计量与诊断集合，可直接返回或通过 Promise 异步返回
	 */
	analyze?: (trace: Readonly<ITraceBatch>) => Pick<ITraceBatch, "diagnostics" | "measurements"> | Promise<Pick<ITraceBatch, "diagnostics" | "measurements">>;

	/** 工作台展示此插件数据时使用的字段、指标、轨道、表列及详情分组声明 */
	contributes?: IContributions;

	/** 本插件提供原生标识的关联键命名空间，如 `["claude.session", "claude.tool"]` */
	provides?: string[];

	/** 本插件用于匹配其他来源的关联键命名空间，与对方的 `provides` 对应 */
	consumes?: string[];

	/** 是否为提供窗口、宿主会话或文件追踪等诊断入口的插件 */
	diagnostic?: boolean;
}

/**
 * 校验插件的接口版本和标识格式，任一不符合要求时抛出错误
 * @param plugin 插件要导出的清单及其数据源或分析实现
 * @returns 传入的插件对象，宿主加载时再校验其能力和展示声明
 */
export function definePlugin(plugin: IPlugin): IPlugin {
	if (plugin.apiVersion !== 1 || !/^[a-z][a-z0-9.-]*$/.test(plugin.id)) throw new Error("插件声明无效");
	return plugin;
}
