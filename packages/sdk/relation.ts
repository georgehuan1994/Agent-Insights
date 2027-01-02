import type { IEvidenceRef } from "./evidence.js";
import type { TFact } from "./fact.js";
import type { ICorrelationKey } from "./scope.js";

/** 入口内的对象引用，类型与局部 ID 共同决定身份 */
export type TRef = {
	/** 端点所属集合 */
	type: "entity" | "fact" | "actor" | "artifact" | "revision";

	/** 端点的局部 ID */
	id: string;
};

/** 已确认关系或候选关系的共同依据 */
interface ILinkBase {
	/** 关系的本地起点，如 `{ type: "fact", id: "run:runner-9" }` */
	from: TRef;

	/** 关联的确定程度 */
	confidence: "confirmed" | "inferred";

	/** 稳定的业务关系名称，如 `executes` 从执行尝试指向请求，扩展关系使用当前插件 ID */
	kind: "submittedAs" | "executes" | "respondsTo" | "reports" | "observes" | "produces"
		| "materializes" | "delegates" | "contains" | "continues" | "retries" | "sameAs"
		| `plugin.${string}.${string}`;

	/** 关联依据码，如 `nativeReference` */
	basis: string;

	/** 关系本身的证据 */
	evidence?: IEvidenceRef[];
}

/** 两端都在本地入口的显式关系 */
export interface ILink extends ILinkBase {
	/** 本地终点，如 `{ type: "fact", id: "call:B" }` */
	to: TRef;
}

/** 引用可能跨批次、跨来源的原生目标身份 */
export interface IKeyReference extends ILinkBase {
	/** 被引用的事实角色 */
	targetRole: TFact["role"];

	/** 被引用事实的原生键 */
	key: ICorrelationKey;
}
