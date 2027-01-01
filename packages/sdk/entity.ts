import type { IEvidenceRef } from "./evidence.js";
import type { TFact } from "./fact.js";
import type { TDisplayText } from "./localization.js";
import type { IResultSummary } from "./result.js";
import type { ICorrelationKey, IScope } from "./scope.js";

/** 会话中的一条活动记录，可以承载多项独立事实 */
export interface IEntity {
	/** 入口内稳定且唯一的活动标识，如 `check` */
	id: string;

	/** 记录形式，分为离散事件、持续区间和观察记录 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如 `command` */
	kind: string;

	/** 入口内的展示序号，取安全整数，不表示因果关系 */
	sequence: number;

	/** 活动所属的执行流和历史范围 */
	scope: IScope;

	/** 原始证据，允许为空数组，事实以从 0 开始的下标引用 */
	evidence: IEvidenceRef[];

	/** 活动所属的参与者 ID，如 `main` */
	actor?: string;

	/** 原始名称或可本地化的展示名称 */
	label?: TDisplayText;

	/** 来源确认的发言角色与阶段 */
	message?: IMessageRole;

	/** 活动正文，如消息内容或命令输出 */
	text?: string;

	/** 事件发生或区间开始的时刻，单位为毫秒 */
	start?: number;

	/** 区间结束时刻，单位为毫秒 */
	end?: number;

	/** 起止时刻所属的时钟域，默认为 `unix` */
	clock?: string;

	/** 来源记录的非负耗时，单位为毫秒 */
	duration?: number;

	/** 记录自身的状态，不能替代操作事实的结论 */
	status?: TEntityStatus | undefined;

	/** 宿主记录此次观察的阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 辅助记录分类 */
	auxiliary?: "mirror" | "fragment" | "reminder" | "boundary" | "metadata";

	/** 按原始顺序提交的事实 */
	facts?: TFact[];

	/** 不属于操作结果的记录附注 */
	annotations?: IResultSummary[] | undefined;

	/** 产品扩展属性，如 `{ stage: "validation" }` */
	attributes?: Record<string, unknown>;

	/** 跨来源关联同一活动的原生键 */
	keys?: ICorrelationKey[];
}

/** 记录自身的状态，`pending` 表示尚未结束，不属于事实结果 `TOutcome` */
export type TEntityStatus = "success" | "failed" | "cancelled" | "denied" | "pending" | "unknown";

/** 发言者与发言阶段，独立于实体的观察方式 */
export interface IMessageRole {
	/** 提供原始消息的角色 */
	speaker: "user" | "assistant" | "system" | "other";

	/** 由来源证明的阶段，结束轮次与显式最终回复分开 */
	stage: "input" | "followUp" | "delegatedInput" | "progress" | "turnEnd" | "final" | "unknown";
}
