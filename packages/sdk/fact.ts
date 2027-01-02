import type { IAction } from "./action.js";
import type { IResult } from "./result.js";
import type { ICorrelationKey, ITime } from "./scope.js";

/** 一项可独立核实的操作事实，同一条活动可以承载多项事实 */
export type TFact =
	| IProposalFact
	| IInvocationFact
	| IExecutionFact
	| IObservationFact
	| IReceiptFact
	| IEffectFact;

/** 按角色提取事实分支，便于插件和分析器声明单一角色的输入输出 */
export type TFactOf<Role extends TFact["role"]> = Extract<TFact, Record<"role", Role>>;

/** 可追溯到所属实体证据的公共事实字段 */
export interface IFactBase {
	/** 入口内唯一的局部事实 ID，如 `run:runner-9` */
	id: string;

	/** 至少引用所属活动的一份证据，下标从 0 开始，如 `[0]` 指向第一份证据 */
	evidence: number[];

	/** 本角色自身的原生身份，不得借用其他端点的键 */
	identity?: ICorrelationKey;

	/** 该阶段已确认的动作与输入 */
	action?: IAction;

	/** 该事实自身的时点 */
	at?: ITime;

	/** 可独立核对的来源上报耗时 */
	reported?: {
		/** 原始数值 */
		value: number;

		/** 原生单位 */
		unit: string;

		/** 单位经验证后换算的毫秒数 */
		ms?: number;

		/** 原始字段名或定位表达式 */
		source: string;
	}[];
}

/** 来源通道的可观测能力 */
export type TCoverage = "observable" | "unavailable" | "unknown";

/** 模型给出的工具提议 */
export interface IProposalFact extends IFactBase {
	/** 事实角色 */
	role: "proposal";

	/** 是否能观察模型通道的结果，缺省时未知 */
	modelResponse?: TCoverage;
}

/** 已提交的工具请求 */
export interface IInvocationFact extends IFactBase {
	/** 事实角色 */
	role: "invocation";

	/** 请求用途 */
	mode: "submit" | "poll" | "input" | "cancel";

	/** 该请求的主响应通道 */
	response: {
		/** 工具通道或控制通道 */
		channel: "tool" | "control";

		/** 通道能否观测 */
		coverage: TCoverage;
	};

	/** 有证据的启动前决定 */
	decision?: "denied" | "cancelled";
}

/** 可以单独核实的执行尝试 */
export interface IExecutionFact extends IFactBase {
	/** 事实角色 */
	role: "execution";

	/** 尝试的计量单位 */
	unit: "command" | "tool" | "task" | "other";

	/** 已知的运行阶段 */
	lifecycle: "started" | "running" | "ended" | "unknown";

	/** 真实启动时点 */
	start?: ITime;

	/** 真实结束时点 */
	end?: ITime;

	/** 该次尝试的结果 */
	result?: IResult;
}

/** 宿主观察 */
export interface IObservationFact extends IFactBase {
	/** 事实角色 */
	role: "observation";

	/** 观察者标识 */
	observer: string;

	/** 宿主展示的进度 */
	progress: "pending" | "running" | "complete" | "unknown";

	/** 宿主所见的结果 */
	result?: IResult;
}

/** 一份交付到指定通道的回执 */
export interface IReceiptFact extends IFactBase {
	/** 事实角色 */
	role: "receipt";

	/** 接收回执的通道 */
	channel: "tool" | "model" | "control";

	/** 本次交付的阶段 */
	stage: "accepted" | "progress" | "partial" | "completed" | "unknown";

	/** 是否结束所属通道的本次请求 */
	finalForRequest?: boolean;

	/** 分片下标，从 0 开始 */
	part?: number;

	/** 本次交付报告的结果 */
	result?: IResult;
}

/** 确认的文件访问或改变 */
export interface IEffectFact extends IFactBase {
	/** 事实角色 */
	role: "effect";

	/** 实际影响类型 */
	change: "read" | "create" | "modify" | "delete" | "move";

	/** 受影响的资源 ID */
	artifact: string;

	/** 移动前的资源 ID */
	previousArtifact?: string;
}
