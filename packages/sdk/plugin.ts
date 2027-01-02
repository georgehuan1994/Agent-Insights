import type { IAnalysisBatch, IReadonlySnapshot } from "./analysis.js";
import type { IPluginContext } from "./context.js";
import type { IContributions } from "./contribution.js";
import type { IMessageDefinition, IMessageRef } from "./localization.js";
import type { IEntryPoint, ISessionDescriptor } from "./session.js";
import type { ITraceBatch } from "./trace.js";
import { validatePlugin } from "./validation/plugin.js";

/** 一个由用户授权并由宿主绑定的附加数据根 */
export interface IRootDeclaration {
	/** 插件内唯一的逻辑名称，默认根名称 `default` 为宿主保留 */
	id: string;

	/** 是否为发现与回放必需的来源 */
	required: boolean;

	/** 供用户核对用途的消息 */
	purpose: IMessageRef;
}

/** 来源的发现和还原接口 */
export interface ISourceProvider {
	/**
	 * 枚举轻量会话目录
	 * @param ctx 发现任务的读取上下文
	 */
	discover(ctx: IPluginContext): AsyncIterable<ISessionDescriptor>;

	/**
	 * 分批发出入口的追踪材料
	 * @param ctx 当前还原任务的读取上下文
	 * @param entry 用户选中的入口
	 */
	open(ctx: IPluginContext, entry: IEntryPoint): AsyncIterable<ITraceBatch>;
}

/** 插件的清单、贡献项与可选能力 */
interface IDeclaration {
	/** 插件唯一标识 */
	id: string;

	/** 插件品牌名 */
	name: string;

	/** 插件包版本 */
	version: string;

	/** 宿主接口版本 */
	apiVersion: 2;

	/** 除默认根以外需要用户绑定的只读根 */
	roots?: IRootDeclaration[];

	/** 原生日志发现和还原能力 */
	source?: ISourceProvider;

	/**
	 * 分批追加独立分析读数和诊断
	 * @param view 只读的来源快照
	 * @param signal 当前分析任务的取消信号
	 */
	analyze?(view: IReadonlySnapshot, signal: AbortSignal): AsyncIterable<IAnalysisBatch>;

	/** 可以提供的原生关联键命名空间 */
	provides?: string[];

	/** 可引用的外部关联键命名空间 */
	consumes?: string[];

	/** 声明式视图扩展 */
	contributes?: IContributions;

	/** 以插件内局部键注册的模板目录 */
	messages?: Record<string, IMessageDefinition>;

	/** 是否为宿主诊断插件 */
	diagnostic?: boolean;
}

/** 至少提供一个可读取的来源或一个独立分析器，也可同时提供两者 */
type TPlugin = IDeclaration & (Required<Pick<IDeclaration, "source">> | Required<Pick<IDeclaration, "analyze">>);

export type { TPlugin as IPlugin };

/**
 * 声明符合插件契约的数据源或独立分析器
 * @param plugin 插件清单与实现
 */
export function definePlugin<T extends TPlugin>(plugin: T & Record<Exclude<keyof T, keyof TPlugin>, never>): T & IDeclaration {
	validatePlugin(plugin);
	return plugin;
}
