import type {
	IEntity, IExecutionFact, IInvocationFact, IObservationFact, IProposalFact, IReceiptFact, IEffectFact,
	IMeasurement, IMetric, IResultSummary, TEntityStatus, TFact, TFactOf, TMeasurementMode, TOutcome,
} from "@agent-insights/sdk";

// 旧插件可直接传递解码阶段尚未填入的可选值，启用严格可选属性后仍应通过类型检查
const annotations: IResultSummary[] | undefined = undefined;
export const activity: IEntity = {
	id: "check", type: "span", kind: "command", sequence: 1,
	scope: { stream: "archive:batch.log", segment: "tasks", history: "current" },
	evidence: [], status: undefined, annotations,
};

// 记录状态与事实结果使用不同的值域
const pending: TEntityStatus = "pending";

// @ts-expect-error 尚未结束的记录不能作为一次执行的结果
export const outcome: TOutcome = pending;

/**
 * 验证指标和读数都接受 SDK 声明的全部计量口径
 * @param mode 插件选用的计量口径
 */
export function measurementMode(mode: TMeasurementMode): IMetric["mode"] & IMeasurement["mode"] {
	return mode;
}

/** 六种独立事实的具名分支 */
type TNamedFact = IProposalFact | IInvocationFact | IExecutionFact | IObservationFact | IReceiptFact | IEffectFact;

/**
 * 验证按角色收窄后能直接引用具名分支，并保留原有的类型提取方式
 * @param fact 插件提供的任意事实
 */
export function execution(fact: TNamedFact): IExecutionFact | undefined {
	const item: TFact = fact;
	if (item.role !== "execution") return undefined;
	const attempt: TFactOf<"execution"> = item;
	return attempt;
}
