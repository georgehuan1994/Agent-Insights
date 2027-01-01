import type { TDisplayText } from "./localization.js";

/** 标注读取来源和资源版本的证据，位置沿用解压后的字节与物理行 */
export interface IEvidenceRef {
	/** 已授权的逻辑根，如 `archive` */
	root: string;

	/** 证据文件相对于数据根目录的路径，如 `batch.log` */
	path: string;

	/** 读取时由宿主签发的版本标记，取自对应根的 `evidence(path)` 或 `jsonl` 的行记录 */
	resourceVersion: string;

	/** 物理行号，从 1 开始，含空行 */
	line?: number;

	/** 记录起始字节偏移，从 0 开始，按解压后内容计算 */
	offset?: number;

	/** 记录内的内容块下标，从 0 开始 */
	block?: number;

	/** 记录内的定位表达式，如 JSON Pointer `/tasks/1`，数组下标从 0 开始 */
	pointer?: string;

	/** 重放后文档或查询行内的逻辑位置，不用于定位物理文件 */
	logicalPointer?: string;

	/** 原生证据名或本地化名称 */
	label?: TDisplayText;

	/** 可展示的原文或片段，省略时仅记录位置 */
	raw?: string;

	/** 是否仅保留原始记录中的部分字段或内容块 */
	projected?: boolean;

	/** 是否已遮盖敏感内容 */
	masked?: boolean;
}
