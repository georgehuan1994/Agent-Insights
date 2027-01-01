import type { IDiagnostic } from "./diagnostic.js";
import type { IEntity } from "./entity.js";
import type { TFact } from "./fact.js";
import type { IMeasurement } from "./measurement.js";
import type { IKeyReference, ILink } from "./relation.js";
import type { TOutcome } from "./result.js";
import type { IArtifact, IRevision } from "./revision.js";
import type { ITime } from "./scope.js";
import type { IActor, ITraceBatch } from "./trace.js";

/** 独立分析器允许追加的输出 */
export interface IAnalysisBatch extends Pick<ITraceBatch, "diagnostics" | "measurements"> {}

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
