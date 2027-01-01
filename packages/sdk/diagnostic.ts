import type { IEvidenceRef } from "./evidence.js";
import type { IMessageRef } from "./localization.js";

/** 使用稳定错误码和消息引用的诊断 */
export interface IDiagnostic {
	/** 诊断原因码，如 `source.partial` */
	code: string;

	/** 诊断消息引用 */
	message: IMessageRef;

	/** 问题涉及的活动 ID */
	entity?: string;

	/** 问题的严重程度 */
	severity?: "info" | "warning" | "error";

	/** 关联对象不确定时的候选 ID 列表 */
	candidates?: string[];

	/** 问题出处 */
	evidence?: IEvidenceRef[];
}
