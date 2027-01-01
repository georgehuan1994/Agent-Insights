import type { IMessageRef } from "./localization.js";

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

	/** 此项操作结果的摘要，按原顺序保留，至多指定一项主结果 */
	summaries?: IResultSummary[];
}

/** 可本地化的结果或记录摘要 */
export interface IResultSummary {
	/** 摘要消息 */
	message: IMessageRef;

	/** 是否为清单展示的主结果 */
	primary?: boolean;
}
