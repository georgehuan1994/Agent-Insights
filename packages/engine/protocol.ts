import type { IActor, TTranslations, IArtifact, IContributions, IDiagnostic, IEntity, IMeasurement, IRelation, IRevision, ISessionDescriptor } from "@agent-insights/sdk";
import type { ICommandSummary } from "./command-summary.js";
import type { IEndpoint } from "./operation-query.js";

/** 面向浏览器的目录行，entries 的 id 均为服务签发的稳定键 */
export interface ISessionRow extends Omit<ISessionDescriptor, "keys" | "origin" | "originKeys"> {
	/** 插件 ID */
	plugin: string;

	/** 插件名称 */
	agent: string;
}

/** 插件运行状态 */
export interface IPluginInfo {
	/** 标识 */
	id: string;

	/** 名称 */
	name: string;

	/** 版本 */
	version: string;

	/** 目录状态 */
	status: "ready" | "loading" | "error" | "missing";

	/** 提示 */
	message?: string;

	/** 目录读取失败的稳定契约错误码 */
	code?: string;

	/** 目录失败涉及的集合、位置或根别名 */
	args?: Record<string, string | number>;

	/** 可选资源中尚未绑定或不可用的根别名 */
	unavailable?: string[];

	/** 声明的扩展 */
	contributes?: IContributions;

	/** 随本次插件声明一并加载的文案，旧版插件可省略 */
	translations?: TTranslations;

	/** 耗时，毫秒 */
	elapsed?: number;

	/** 目录条目数 */
	count?: number;

	/** 是否提供宿主诊断 */
	diagnostic?: boolean;
}

/** 会话目录 */
export interface ICatalog {
	/** 逻辑会话 */
	sessions: ISessionRow[];

	/** 插件面板 */
	plugins: IPluginInfo[];
}

/** 已发布的不可变分析结果 */
export interface ISnapshot {
	/** 快照 ID */
	id: string;

	/** 入口键 */
	entry: string;

	/** 活动总数 */
	count: number;

	/** 时间戳 */
	created: number;

	/** 解析毫秒数 */
	elapsed: number;

	/** 资源数量 */
	resources: number;
}
/** 相对于所选快照的会话内容检查结果 */
export type TChanges = {
	/** 是否检测到不同的会话内容 */
	changed: false;
} | {
	/** 是否检测到不同的会话内容 */
	changed: true;

	/** 当前内容在此快照下的版本标识，供页面区分已关闭的更新 */
	version: string;
};
/** 当前查询下的可见命中信息，不参与活动定位校验 */
export interface IRowMatch {
	/** 跨调用和结果才满足全部条件时共用的导航目标，取结果活动 ID */
	target?: string;

	/** 片段所属的原始字段，如 `command`、`input` 或 `output` */
	field?: string;

	/** 经过遮盖和单行截取的命中上下文，未找到可展示的内容时省略 */
	text?: string;

	/** 片段中可高亮的关键词或短语 */
	terms?: string[];
}

/** 从已脱敏的操作参数提取的列表信息，不参与原始活动定位 */
export interface IActivitySummary {
	/** 日志给出的完整文件或查找目录路径，如 `D:\demo\src\main.ts` */
	path?: string;

	/** 要查找的文件名模式或内容表达式 */
	pattern?: string;

	/** 进一步约束内容搜索的文件范围，如 `src/*.ts` */
	glob?: string;

	/** 命令用途、原文预览及是否需要补读详情 */
	command?: ICommandSummary;
}

/** 摘要视图，text 截断，attributes 仅含短标量 */
export interface IRow extends Omit<IEntity, "evidence" | "keys"> {
	/** 结构查询在此实体中实际命中的原始端点 */
	hits?: IEndpoint[];

	/** 脱敏内容和证据的校验值，防止同一行号后来被其他对象复用 */
	anchor: string;

	/** 已唯一配对的工具回执所对应的工具原名，如 `Bash` */
	toolName?: string;

	/** 唯一配对的另一端活动 ID，调用与回执互指，缺失或有歧义时省略 */
	peerId?: string;

	/** 列表专用的操作摘要，独立于可能已经缩短的通用预览 */
	activity?: IActivitySummary;

	/** 仅当前筛选使用的命中信息，未筛选的列表省略 */
	match?: IRowMatch;
}

/** 查询结果 */
export interface IPage {
	/** 当前页 */
	items: IRow[];

	/** 所有分页的活动行数，跨端共同命中的两条记录分开计数 */
	total: number;
}
/** 文件版本索引 */
export type TVersion = Omit<IRevision, "before" | "after" | "patch" | "evidence">;
/** 分析概览 */
export interface IOverview {
	/** 是否还有未完成的独立分析 */
	pending?: boolean;

	/** 参与者 */
	actors: IActor[];

	/** 文件 */
	artifacts: IArtifact[];

	/** 版本 */
	revisions: TVersion[];

	/** 局部关系 */
	relations: IRelation[];

	/** 读数 */
	measurements: IMeasurement[];

	/** 提示 */
	diagnostics: IDiagnostic[];
}

/** 跨来源的已核对对象或候选 */
export interface IRelated {
	/** 另一个入口 */
	entry: string;

	/** 提供方 */
	agent: string;

	/** 对应快照 */
	snapshot: string;

	/** 另一端的内容及证据 */
	entity: IEntity;

	/** 判定 */
	confidence: "confirmed" | "ambiguous";
}

/** 检查器数据 */
export interface IDetail {
	/** 含完整正文与证据 */
	entity: IEntity;

	/** 本实体涉及的所有操作端点，内联记录由事实和证据下标消歧 */
	endpoints?: IEndpoint[];

	/** 工具结果在同一快照内唯一配对的调用信息，未确认来源时省略 */
	request?: {
		/** 原始工具名称，如 `Bash` 或 `Read` */
		toolName: string;

		/** 已脱敏的完整调用参数，保留原始数据类型 */
		input?: unknown;

		/** 独立记录的命令，参数内已有相同命令时省略 */
		command?: string;
	};

	/** 执行状态 */
	state: Record<string, unknown>;

	/** 跨来源关联 */
	related: IRelated[];

	/** 是否需稍后重试关联 */
	pending: boolean;

	/** 关联说明 */
	notice?: string;
}
