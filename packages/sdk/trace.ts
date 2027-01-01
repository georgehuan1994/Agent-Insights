import type { IDiagnostic } from "./diagnostic.js";
import type { IEntity } from "./entity.js";
import type { ILocalizedMessage } from "./localization.js";
import type { IMeasurement } from "./measurement.js";
import type { IKeyReference, ILink } from "./relation.js";
import type { IArtifact, IRevision } from "./revision.js";

/** 单个追踪批次，局部引用可跨批前向指向 */
export interface ITraceBatch {
	/** 会话参与者 */
	actors?: IActor[];

	/** 活动实体 */
	entities?: IEntity[];

	/** 本地关系 */
	relations?: ILink[];

	/** 尚需按原生身份查找的引用 */
	references?: IKeyReference[];

	/** 涉及的工作区文件 */
	artifacts?: IArtifact[];

	/** 文件变化和状态 */
	revisions?: IRevision[];

	/** 计量读数 */
	measurements?: IMeasurement[];

	/** 来源诊断 */
	diagnostics?: IDiagnostic[];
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
