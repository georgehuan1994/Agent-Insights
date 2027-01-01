import type { IEvidenceRef } from "./evidence.js";

/** 会话中跟踪的工作区文件 */
export interface IArtifact {
	/** 入口内唯一的文件标识，如 `src/cart.ts` */
	id: string;

	/** 文件在工作区中的路径，如 `src/cart.ts` */
	path: string;
}

/** 可区分初始状态、状态快照和真实变化的修订 */
export interface IRevision {
	/** 入口内唯一的修订标识，如 `tool-7:src/cart.ts` */
	id: string;

	/** 所属文件 ID，如 `src/cart.ts` */
	artifact: string;

	/** 关联的活动 ID，如 `tool-7` */
	entity: string;

	/** 所表示的版本类别 */
	kind: "baseline" | "snapshot" | "change";

	/** 修改前的文件内容，空字符串表示空文件，省略表示未知 */
	before?: string;

	/** 修改后的文件内容，空字符串表示空文件，省略表示未知 */
	after?: string;

	/** 此次修改的局部差异 */
	patch?: string;

	/** 文件版本在编辑历史中的位置 */
	epoch?: number;

	/** 关联的编辑检查点 ID，如 `cp-2` */
	checkpoint?: string;

	/** 是否仍然生效，省略表示未知 */
	active?: boolean;

	/** 修订证据 */
	evidence?: IEvidenceRef[];
}
