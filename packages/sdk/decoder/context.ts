import type { IFileReader, IResource, ISQLite } from "../resource.js";
import type { IDecodedEntryPoint, IDecodedSessionDescriptor } from "./source.js";
import type { IDecodedEntity, IDecodedEvidenceRef, IDecodedTraceBatch } from "./trace.js";

/** 数据源发现会话和还原活动时的执行上下文 */
export interface IDecoderContext {
	/**
	 * 按显示顺序登记活动中的图片，宿主只保存已读取记录中的定位信息
	 * @param entity 图片所属的消息、工具回执或其他活动标识
	 * @param ref 图片所在原始记录的证据，JSONL 需提供从 1 开始的物理行号
	 * @param value 图片字段原值，支持图片数据 URL、Base64 和本机附件绝对路径，缺省表示只剩图片标记
	 * @param source 仅当协议明确声明为本机附件时传入 `file`，缺省按内嵌数据处理
	 */
	image?: (entity: string, ref: Pick<IDecodedEvidenceRef, "path" | "line">, value?: string, source?: "file") => void;

	/**
	 * 将仍需补充关联的可变活动交给宿主暂存，长正文可延迟读取，后续赋值仍有效
	 * @param entity 当前任务内正在构造的活动，调用本方法不会向引擎提交批次
	 */
	stage?: (entity: IDecodedEntity) => void;

	/** 源文件的只读访问服务 */
	files: IDecoderFiles;

	/** 来源数据库的只读查询服务 */
	sqlite: ISQLite;

	/** 当前任务的取消信号 */
	signal: AbortSignal;

	/**
	 * 逐行解析 JSONL，跳过空白行并保留原始位置
	 * @param path 日志相对路径，如 `sessions/demo01.jsonl`
	 */
	jsonl(path: string): AsyncIterable<IDecodedSourceLine>;

	/**
	 * 将整个文件解析为一个 JSON 值
	 * @param path 文档相对路径，如 `state.json`
	 */
	json(path: string): Promise<any>;

	/** 会话目录项的构造工具 */
	session: IDecoderSessionHelpers;

	/** 活动记录的构造工具 */
	events: IDecoderEventHelpers;
}

/** 产品解码器使用的文件服务，入口已绑定到当前根 */
export interface IDecoderFiles extends IFileReader {
	/**
	 * 核验单文件入口的资源路径
	 * @param entry 目录中选定的文件入口
	 * @returns 文件相对于数据根目录的路径，如 `sessions/demo01.jsonl`
	 */
	resolve(entry: IDecodedEntryPoint): Promise<string>;
}

/** 一条 JSONL 记录的解析结果及原文位置 */
export interface IDecodedSourceLine {
	/** 本行（含换行符）之后的首个字节偏移，从 0 开始，按解压后内容计算 */
	endOffset: number;

	/** 该行解析出的 JSON 值 */
	value: any;

	/** 本行的路径、行号、起始偏移和原文 */
	ref: IDecodedEvidenceRef;
}

/** 单文件会话的目录项构造工具 */
export interface IDecoderSessionHelpers {
	/**
	 * 以文件相对路径为会话 ID 和入口 ID，生成单入口会话
	 * @param file `ctx.files.glob` 返回的文件信息
	 */
	fromFile(file: IResource): IDecodedSessionDescriptor;
}

/** 将对话消息封装为追踪事件的工具 */
export interface IDecoderEventHelpers {
	/**
	 * 将对话消息转换为单个事件
	 * @param message 带来源证据的对话消息
	 * @returns 仅含该事件的批次，事件序号在当前上下文中从 0 递增
	 */
	message(message: IDecodedMessage): IDecodedTraceBatch;
}

/** 从来源记录中提取的一条对话消息 */
export interface IDecodedMessage {
	/** 发送者角色，如 `user` 或 `assistant` */
	role: string;

	/** 消息正文 */
	text: string;

	/** 消息发送时间，Unix 毫秒时间戳 */
	time?: number;

	/** 消息在原始记录中的位置 */
	evidence: IDecodedEvidenceRef;
}
