import type { IDecoderContext } from "./decoder/context.js";
import type { IDecodedEvidenceRef } from "./decoder/trace.js";
import type { IMessageRole } from "./entity.js";
import type { IEvidenceRef } from "./evidence.js";
import type { IFileReader, IResource, ISQLite } from "./resource.js";
import type { IScope } from "./scope.js";
import type { IEntryPoint, ISessionDescriptor } from "./session.js";
import type { ITraceBatch } from "./trace.js";

/** 带版本证据的 JSONL 记录 */
export interface ISourceLine {
	/** 该行解析出的 JSON 值 */
	value: any;

	/** 本行（含换行符）之后的首个字节偏移，从 0 开始，按解压后内容计算 */
	endOffset: number;

	/** 记录的授权根、资源版本及定位 */
	ref: IEvidenceRef;
}

/** 单文件会话的构造辅助 */
export interface ISessionHelpers {
	/**
	 * 根据文件和当前根生成带稳定身份的会话
	 * @param file 当前根枚举的资源
	 */
	fromFile(file: IResource): ISessionDescriptor;
}

/** 纯消息插件的最小输入 */
export interface IMessage {
	/** 原始发言角色 */
	role: IMessageRole["speaker"];

	/** 消息正文 */
	text: string;

	/** 原始消息出处 */
	evidence: IEvidenceRef;

	/** 发言阶段，省略时未知 */
	stage?: IMessageRole["stage"];

	/** 消息发送时间，Unix 毫秒时间戳 */
	time?: number;

	/** 历史范围，默认由当前来源确定 */
	scope?: IScope;
}

/** 活动构造辅助 */
export interface IEventHelpers {
	/**
	 * 将一条原始发言构造成追踪批次，不制造操作事实
	 * @param message 原始发言与证据
	 */
	message(message: IMessage): ITraceBatch;
}

/** 入口解析时同时核验所属逻辑根 */
export interface IFiles extends IFileReader {
	/**
	 * 返回已核验的入口相对路径
	 * @param entry 在当前授权根打开的入口
	 */
	resolve(entry: IEntryPoint): Promise<string>;
}

/** 绑定单个授权根的只读来源服务 */
export interface IPluginRoot {
	/** 当前根内的只读文件操作 */
	files: IFiles;

	/** 来源数据库的只读查询服务 */
	sqlite: ISQLite;

	/**
	 * 将整个文件解析为一个 JSON 值
	 * @param path 文档相对路径，如 `state.json`
	 */
	json(path: string): Promise<any>;

	/**
	 * 逐行解析来源并标明资源版本
	 * @param path 相对于当前根的 JSONL 文件名
	 */
	jsonl(path: string): AsyncIterable<ISourceLine>;

	/**
	 * 获取本次任务已读取的文件定位
	 * @param path 已读取文件相对于当前根的路径
	 */
	evidence(path: string): IEvidenceRef;

	/** 当前根内单文件会话的构造工具 */
	session: ISessionHelpers;

	/** 活动构造工具 */
	events: IEventHelpers;

	/**
	 * 按显示顺序登记活动中的图片，宿主只保存已读取记录中的定位信息
	 * @param entity 图片所属的消息、工具回执或其他活动标识
	 * @param ref 图片所在原始记录的证据，JSONL 需提供从 1 开始的物理行号
	 * @param value 图片字段原值，支持图片数据 URL、Base64 和本机附件绝对路径，缺省表示只剩图片标记
	 * @param source 仅当协议明确声明为本机附件时传入 `file`，缺省按内嵌数据处理
	 */
	image?: (entity: string, ref: IDecodedEvidenceRef, value?: string, source?: "file") => void;
}

/** 来源任务共享默认根和可选的其他授权根 */
export interface IPluginContext extends IPluginRoot {
	/** 暂存构造中的 `IDecodedEntity`，提交标准批次时仍须通过完整校验 */
	stage?: IDecoderContext["stage"];

	/** 宿主本次任务的取消信号 */
	signal: AbortSignal;

	/**
	 * 获取已授权的命名根，可选根未绑定时返回空
	 * @param id 插件声明的逻辑根 ID
	 */
	root(id: string): IPluginRoot | undefined;
}
