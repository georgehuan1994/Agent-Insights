import type { TDisplayText } from "./localization.js";
import type { ICorrelationKey } from "./scope.js";

/** 支持多入口与多授权根的会话目录 */
export interface ISessionDescriptor {
	/** 来源内唯一的目录项标识，如 `archive:batch.log` */
	id: string;

	/** 用户提供的标题或插件的生成名称 */
	label: TDisplayText;

	/** 可打开的入口，诊断项允许为空 */
	entries: IEntryPoint[];

	/** 首选入口 ID，如 `archive:batch.log`，省略时工作台默认选取首个入口 */
	preferred?: string;

	/** 工作区目录或项目名，如 `D:\demo` */
	workspace?: string;

	/** 原始记录中的客户端名称 */
	client?: string;

	/** 最近活跃时间，Unix 毫秒时间戳 */
	updatedAt?: number;

	/** 是否已归档 */
	archived?: boolean;

	/** 父会话 ID */
	parent?: string;

	/** 宿主诊断类别，普通会话省略 */
	diagnostic?: "window" | "session" | "files";

	/** 跨插件关联同一会话的键 */
	keys?: ICorrelationKey[];

	/** 创建会话的客户端名称，如 `UED` */
	origin?: string;

	/** 已核实创建来源为 `origin` 的会话键，默认取 `keys` */
	originKeys?: ICorrelationKey[];

	/** 入口的来源说明或状态提示 */
	notice?: TDisplayText;
}

/** 目录入口，资源路径相对于指定根 */
export interface IEntryPoint {
	/** 会话内唯一的入口标识，如 `archive:batch.log` */
	id: string;

	/** 原生名称或生成的入口名称 */
	label?: TDisplayText;

	/** 入口资源的授权根别名，如 `archive`，省略表示默认根 */
	root?: string;

	/** 单文件入口相对于数据根目录的路径，如 `batch.log` */
	resource?: string;

	/** 从 `discover` 传给 `open` 的可序列化参数 */
	data?: Record<string, unknown>;
}
