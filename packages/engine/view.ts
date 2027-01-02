import type {
	IActor, IArtifact, IContributions, ICorrelationKey, IDiagnostic, IEntryPoint, IEvidenceRef, ILocalizedMessage, IMeasurement,
	IMessageRole, IPreviewMessage, IRevision, ISessionDescriptor, TEntityStatus,
} from "@agent-insights/sdk";

/** 用于索引和界面的活动详情，结果可来自关联的终回执 */
export interface IActivityView {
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

	/** 当前活动的展示结论，精确的冲突和尝试结果见端点 */
	outcome?: TEntityStatus;

	/** 宿主记录此次观察的阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 活动正文，如消息内容或命令输出 */
	text?: string;

	/** 活动的结构化属性，如 `input`、`output` 或 `exitCode` */
	attributes?: Record<string, unknown>;

	/** 同一活动在不同插件间的关联键 */
	keys?: ICorrelationKey[];

	/** 活动的来源证据，可为空数组 */
	evidence: IEvidenceView[];
}

/** 查询和原文阅读器使用的定位，未绑定的索引样本可以没有根与版本 */
export interface IEvidenceView extends Omit<IEvidenceRef, "label" | "root" | "resourceVersion"> {
	/** 证据所属授权根 */
	root?: string;

	/** 签发本次证据的资源版本 */
	resourceVersion?: string;

	/** 证据的显示名称 */
	label?: string;

	/** 由语言包渲染的名称 */
	labelMessage?: ILocalizedMessage;
}

/** 在活动或文件间跳转的展示关系 */
export interface IViewRelation {
	/** 起点的活动或文件 ID，如 `tool-7` */
	from: string;

	/** 终点的活动或文件 ID，如 `src/cart.ts` */
	to: string;

	/** 关系类别，如 `writes` 表示写入文件，`contains` 表示包含 */
	kind: string;

	/** 关系的确定程度，分为已确认和推断 */
	confidence: "confirmed" | "inferred";

	/** 关系本身的证据 */
	evidence?: IEvidenceView[];
}

/** 工作台的文件版本，变化种类由原始修订表保存 */
export interface IRevisionView extends Omit<IRevision, "kind" | "evidence"> {
	/** 可定位原文的修订依据 */
	evidence?: IEvidenceView[];
}

/** 已经按来源范围筛选过的展示读数 */
export interface IMeasurementView extends Omit<IMeasurement, "id" | "sourceOrder" | "evidence"> {
	/** 读数所对应的展示证据 */
	evidence?: IEvidenceView[];
}

/** 由宿主本地化后发送给工作台的诊断 */
export interface IDiagnosticView extends Omit<IDiagnostic, "message" | "code" | "evidence"> {
	/** 诊断原因码，纯文本提示可省略 */
	code?: string;

	/** 缺少译文时使用的消息 */
	message: string;

	/** 按当前语言渲染的局部消息引用 */
	messageRef?: ILocalizedMessage;

	/** 诊断对应的来源位置 */
	evidence?: IEvidenceView[];
}

/** 目录中保留原始打开参数和可翻译标题的入口 */
export interface IEntryView extends IEntryPoint {
	/** 入口的索引文本 */
	title?: string;

	/** 对应的标题消息 */
	titleMessage?: ILocalizedMessage;
}

/** 工作台展示的会话目录项 */
export interface ISessionView extends Omit<ISessionDescriptor, "label" | "entries" | "notice"> {
	/** 目录标题 */
	title: string;

	/** 可翻译的目录标题 */
	titleMessage?: ILocalizedMessage;

	/** 可打开的入口 */
	entries: IEntryView[];

	/** 入口提示 */
	notice?: string;

	/** 可翻译的入口提示 */
	noticeMessage?: ILocalizedMessage;
}

/** 贡献项在工作台中使用的标题和语言包引用 */
type TViewItem<T> = Omit<T, "label"> & {
	/** 默认展示标题 */
	title: string;

	/** 用于切换语言的标题引用 */
	titleMessage?: ILocalizedMessage;
};

/** 各类声明保留自身的业务字段，统一将标签渲染为展示标题 */
export type TContributionView = {
	/** 当前插件声明的同类展示项 */
	[K in keyof IContributions]?: TViewItem<NonNullable<IContributions[K]>[number]>[];
};

/** 详情面板选中的单项展示声明 */
export type TInspectorView = NonNullable<TContributionView["inspectors"]>[number];

/** 生成检索索引和概览所需的展示数据 */
export interface IViewData {
	/** 会话参与者 */
	actors?: IActor[];

	/** 会话活动记录 */
	entities?: IActivityView[];

	/** 活动或文件间的有向关系 */
	relations?: IViewRelation[];

	/** 涉及的工作区文件 */
	artifacts?: IArtifact[];

	/** 文件版本与变更记录 */
	revisions?: IRevisionView[];

	/** 各项活动的指标读数 */
	measurements?: IMeasurementView[];

	/** 数据缺失或关联歧义等诊断信息 */
	diagnostics?: IDiagnosticView[];
}

/** 查询索引使用的完整展示数据 */
export type TTrace = Required<IViewData>;

/** 为索引投影建立可独立填充的集合 */
export function emptyTrace(): TTrace {
	return { actors: [], entities: [], artifacts: [], revisions: [], relations: [], measurements: [], diagnostics: [] };
}
