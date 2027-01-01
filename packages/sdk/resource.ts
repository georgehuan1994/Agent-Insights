/** 插件数据根目录下的源文件信息 */
export interface IResource {
	/** 以正斜线分隔的相对路径，如 `sessions/demo01.jsonl` */
	key: string;

	/** 不含目录的文件名，如 `demo01.jsonl` */
	name: string;

	/** 磁盘上的文件大小，单位为字节 */
	size: number;

	/** 最后修改时间，Unix 毫秒时间戳 */
	mtime: number;
}

/** 两种入口共用的根目录只读文件操作 */
export interface IFileReader {
	/**
	 * 枚举匹配的文件，跳过符号链接
	 * @param pattern 相对路径通配模式，如 `sessions/*.jsonl`
	 */
	glob(pattern: string): AsyncIterable<IResource>;

	/**
	 * 读取 UTF-8 文本，自动解压 `.zst` 文件
	 * @param path 文件相对路径，如 `sessions/demo01.jsonl.zst`
	 * @param maxBytes 解压后的读取上限，单位为字节，默认读取全文
	 */
	text(path: string, maxBytes?: number): Promise<string>;

	/**
	 * 读取文件的原始字节，不解压
	 * @param path 文件相对路径
	 * @param maxBytes 从文件开头读取的字节上限，默认读取整个文件
	 */
	bytes(path: string, maxBytes?: number): Promise<Uint8Array>;

	/**
	 * 从头分段读取，自动解压 `.zst`，块边界与 UTF-8 字符或物理行无关
	 * @param path 文件相对路径
	 * @param maxBytes 解压后最多交付的字节数，省略时读至文件结束
	 */
	chunks(path: string, maxBytes?: number): AsyncIterable<Uint8Array>;
}

/** 数据源的 SQLite 只读查询服务 */
export interface ISQLite {
	/**
	 * 执行只读查询，返回以列名为键的结果行
	 * @param path 数据库相对路径，如 `state_5.sqlite`
	 * @param sql 以 `SELECT` 或 `WITH` 开头的查询语句
	 * @param params 按占位符顺序绑定的参数值
	 */
	openReadonly(path: string, sql: string, params?: (string | number)[]): Promise<Record<string, any>[]>;
}
