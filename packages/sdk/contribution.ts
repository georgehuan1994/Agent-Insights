import type { ILocalizedMessage, IMessageRef } from "./localization.js";
import type { TMeasurementMode } from "./measurement.js";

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

	/** 指标接收的读数口径 */
	mode: TMeasurementMode;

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
