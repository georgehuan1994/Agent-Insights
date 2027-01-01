import type { IEvidenceRef } from "./evidence.js";
import type { ITime } from "./scope.js";

/** 指标和读数共用的计量口径，依次为增量、累计值、当前值和估算值 */
export type TMeasurementMode = "delta" | "cumulative" | "gauge" | "estimate";

/** 可核对来源顺序和原始身份的读数 */
export interface IMeasurement {
	/** 入口内的稳定读数 ID，产品适配器生成的标识如 `reading:1` */
	id: string;

	/** 指标标识，如 `tokens.output` */
	metric: string;

	/** 所属活动 ID，如 `model-2` */
	subject: string;

	/** 指标读数，必须为有限数 */
	value: number;

	/** 计量单位，如 `token` */
	unit: string;

	/** 读数口径，分为增量、累计值、当前值和估算值 */
	mode: TMeasurementMode;

	/** 读数覆盖的统计范围，如会话 `demo01` */
	scope: string;

	/** 来源确认的测量时点，缺省时仅有记录顺序，不能借用所属活动的起点 */
	at?: ITime;

	/** 同一计量范围内的去重键，有明确更正顺序时才可取末值 */
	deduplicationKey?: string;

	/** 同范围内可比较的原始序号 */
	sourceOrder?: number;

	/** 该读数的来源证据 */
	evidence?: IEvidenceRef[];
}
