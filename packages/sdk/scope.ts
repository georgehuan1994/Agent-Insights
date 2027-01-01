/** 记录的原始执行流与历史范围 */
export interface IScope {
	/** 执行流的局部身份，如 `thread-1` */
	stream: string;

	/** 物理分段或回放代际，如 `part-3` */
	segment: string;

	/** 当前有效历史、继承副本、已失效尾段或归属未明 */
	history: "current" | "inherited" | "superseded" | "unknown";

	/** 核实过的原始归属键 */
	origin?: ICorrelationKey;

	/** 在执行流中已消歧的轮次实例 */
	turn?: string;
}

/** 时间基准与时钟域内的时点 */
export interface ITime {
	/** 具备相同时间基准及代际的时钟域 */
	clock: string;

	/** 域内时间坐标，单位为毫秒 */
	ms: number;
}

/** 跨插件识别同一会话或活动的关联键 */
export interface ICorrelationKey {
	/** 标识所属的命名空间，如 `claude.tool` */
	namespace: string;

	/** 原生 ID 的有效范围，如工具调用所属的会话 ID `demo01` */
	scope: string;

	/** 来源中的原生 ID，如 `toolu_checkout_01` */
	value: string;

	/** 键格式版本，取正整数，默认为 1 */
	version?: number;
}
