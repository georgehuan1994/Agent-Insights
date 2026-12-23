import type { IActor, TTranslations, IArtifact, IContributions, IDiagnostic, IEntity, IMeasurement, IRelation, IRevision, ISessionDescriptor } from "@agent-insights/sdk";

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
/** 摘要视图，text 截断，attributes 仅含短标量 */
export interface IRow extends Omit<IEntity, "evidence" | "keys"> {
	/** 脱敏内容和证据的校验值，防止同一行号后来被其他对象复用 */
	anchor: string;
}

/** 查询结果 */
export interface IPage {
	/** 当前页 */
	items: IRow[];

	/** 匹配数 */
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

	/** 执行状态 */
	state: Record<string, unknown>;

	/** 跨来源关联 */
	related: IRelated[];

	/** 是否需稍后重试关联 */
	pending: boolean;

	/** 关联说明 */
	notice?: string;
}
