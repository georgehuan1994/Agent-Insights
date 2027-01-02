import type { ICorrelationKey, IEntity, IResult, ITime, ITraceBatch, IRevision, TFactOf, TFact } from "@agent-insights/sdk";
import { visible } from "./sdk-display.js";

/** 当前入口的完整产品批次，关联只引用同一入口内的端点 */
export type TTrace = Required<ITraceBatch>;

/** 由宿主实体补充本地标识前的各类事实 */
type TFactInput<T extends TFact = TFact> = T extends TFact ? Omit<T, "id"> : never;

/**
 * 签发事实身份，启用原始完整标识并限定执行流、实际轮次和恢复分段
 * @param row 事实所在实体
 * @param namespace 标识来源
 * @param value 原始调用或事件标识
 */
export function identity(row: IEntity, namespace: string, value: unknown): ICorrelationKey | undefined {
	if (typeof value !== "string" || visible(value) !== value || value.includes("〔内容已遮盖〕")) return;
	const { segment, stream, turn } = row.scope;
	return { namespace, version: 1, value, scope: JSON.stringify([segment, stream, turn]) };
}

/**
 * 为实体添加独立事实并生成不会与原生标识分隔符碰撞的本地键
 * @param row 当前实体
 * @param fact 除本地键外的角色和证据
 */
export function attach(row: IEntity, fact: TFactInput): string {
	const facts = row.facts ??= [];
	const id = JSON.stringify([row.id, fact.role, facts.length]);
	facts.push({ ...fact, id });
	return id;
}

/**
 * 连接经过产品协议核实的事实，推断观察保留独立端点
 * @param batch 当前批次
 * @param kind SDK 关系名
 * @param from 起始事实键
 * @param to 目标事实或修订键
 * @param basis 可复核的原始字段
 * @param inferred 是否仅为宿主卡片与模型提议间的推断
 */
export function connect(batch: TTrace, kind: TTrace["relations"][number]["kind"], from: string, to: string, basis: string, inferred = false) {
	batch.relations.push({ from: { type: "fact", id: from }, to: { type: kind === "materializes" ? "revision" : "fact", id: to },
		kind, basis, confidence: inferred ? "inferred" : "confirmed" });
}

/**
 * 保留终端和 SDK 明确记录的绝对时点，不从上报耗时推算任一端
 * @param ms Unix 毫秒数
 */
export function instant(ms: number | undefined): ITime | undefined {
	return ms === undefined ? undefined : { clock: "unix", ms };
}

/**
 * 解码当前端点自己的状态，执行中和未提供结果均不产生成功结论
 * @param item 产品原始事件
 * @param output 当前端点持有的可见结果
 */
export function result(item: IEntity, output?: string): IResult {
	const { exitCode, errorCode, decision } = item.attributes ?? {};
	const reasonCode = visible(errorCode ?? decision);
	return { outcome: item.status === "pending" || !item.status ? "unknown" : item.status,
		...(typeof exitCode === "number" && { exitCode }), ...(reasonCode && { reasonCode }), ...(output !== undefined && { output }) };
}

/** 可由编辑协议直接核实的文件效果，未知操作只保留原始修订 */
const changes = new Map<string, TFactOf<"effect">["change"]>([
	["edit", "modify"], ["modify", "modify"], ["textEdit", "modify"], ["notebookEdit", "modify"],
	["create", "create"], ["delete", "delete"], ["rename", "move"],
]);

/**
 * 将协议明确声明的变更关联到文件版本
 * @param batch 当前会话的事实和关系
 * @param row 承载变更的活动
 * @param revision 已按原始下标定位的版本
 * @param type 协议中的变更类型
 * @param index 证明变更的活动证据下标，从 0 开始
 * @param basis 原始记录中的变更位置
 */
export function fileEffect(batch: TTrace, row: IEntity, revision: IRevision, type: unknown, index: number, basis: string) {
	const change = typeof type === "string" && changes.get(type);
	const previousArtifact = visible(row.attributes?.previousArtifact);
	if (!change || change === "move" && !previousArtifact) return;
	const effect = attach(row, { role: "effect", change, artifact: revision.artifact,
		...(previousArtifact && { previousArtifact }), evidence: [index] });
	connect(batch, "materializes", effect, revision.id, basis);
	const execution = row.facts?.find(fact => fact.role === "execution");
	if (execution) connect(batch, "produces", execution.id, effect, basis);
}

/**
 * 只取解析器选出的显示属性，保留零值、空串、布尔值和原始嵌套载荷
 * @param values 已选出的单层显示字段
 */
export function displayFields<T extends Record<string, unknown>>(values: T): T {
	for (const key of Object.keys(values)) if (values[key] === undefined) delete values[key];
	return values;
}
