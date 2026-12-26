import type { ICatalog, ISnapshot, snapshotSchema } from "../../../packages/engine/protocol.js";

/** 教程场景中可以直接定位的一条活动 */
export interface IScene {
	/** 跨构建稳定的会话入口 */
	entry: string;

	/** 当前构建中核实过的活动标识 */
	entity: string;

	/** 初次查看教学片段的起止 Unix 毫秒，省略时展示全局，不限制搜索和回看 */
	window?: [number, number];
}

/** 与公开会话清单配套的只读数据库 */
export interface IPublicSnapshot extends ISnapshot {
	/** SQLite 文件的 SHA-256 十六进制摘要，用于校验下载是否完整 */
	digest: string;
}

/** 站点构建在同一批合成会话上生成的静态资源清单 */
export interface IDemoManifest {
	/** 与本地派生索引和公开数据库头一致的版本 */
	schema: typeof snapshotSchema;

	/** 保留关联入口的目录，宿主记录带诊断标记 */
	catalog: ICatalog;

	/** 按入口查找本次构建的数据库，文件名为文件摘要加 `.sqlite` */
	snapshots: IPublicSnapshot[];

	/** 按稳定场景名定位当前活动，如 `taa-read` */
	scenes: Record<string, IScene>;
}

/** 发给单会话查询线程的请求 */
export interface IQueryRequest {
	/** 当前工作台内唯一的请求序号 */
	id: number;

	/** 只读协议的查询名，如 `events` */
	endpoint: string;

	/** 活动标识、筛选词和分页参数等字符串字段 */
	params: Record<string, string>;

	/** 当前快照的原始记录总数，供分页规则判断 */
	count: number;

	/** 已按站点子目录解析的数据库地址 */
	url: string;

	/** 当前清单中的数据库摘要 */
	digest: string;
}

/** 查询线程的响应，按请求序号匹配，取消后的结果不再接收 */
export interface IQueryReply {
	/** 对应请求的序号 */
	id: number;

	/** 与本地只读协议同形的查询结果 */
	result?: unknown;

	/** 查询或资源加载失败的原因 */
	error?: "demoSwitched" | "demoWorkerFailed" | "demoLoadFailed" | "demoUpdated" | "demoUnsupported" | "demoNotFound" | "demoQueryFailed";
}
