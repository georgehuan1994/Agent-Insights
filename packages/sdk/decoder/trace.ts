import type { IMessageRole, TEntityStatus } from "../entity.js";
import type { ILocalizedMessage, IPreviewMessage } from "../localization.js";
import type { TMeasurementMode } from "../measurement.js";
import type { IArtifact } from "../revision.js";
import type { ICorrelationKey, ITime } from "../scope.js";
import type { IActor } from "../trace.js";

/** 数据源从选定入口还原的一批追踪记录 */
export interface IDecodedTraceBatch {
	/** 会话参与者 */
	actors?: IActor[];

	/** 会话活动记录 */
	entities?: IDecodedEntity[];

	/** 活动或文件间的有向关系 */
	relations?: IRelation[];

	/** 涉及的工作区文件 */
	artifacts?: IArtifact[];

	/** 文件版本与变更记录 */
	revisions?: IDecodedRevision[];

	/** 各项活动的指标读数 */
	measurements?: IDecodedMeasurement[];

	/** 数据缺失或关联歧义等诊断信息 */
	diagnostics?: IDecodedDiagnostic[];
}

/** 会话中的一条活动记录，如用户消息或工具调用 */
export interface IDecodedEntity {
	/** 入口内稳定且唯一的活动标识，如 `tool-7` */
	id: string;

	/** 记录形式，分为离散事件、持续区间和观察记录 */
	type: "event" | "span" | "observation";

	/** 活动的业务类别，如 `message.user` 或 `tool` */
	kind: string;

	/** 活动标题 */
	title: string;

	/** 来源确认的发言角色与阶段，标题不参与业务判断 */
	message?: IMessageRole;

	/** 可翻译的展示标题，缺省时保留原始标题 */
	titleMessage?: ILocalizedMessage;

	/** 追加在原文预览后的可翻译短语，如读取范围和文件总行数，不参与原始证据和定位 */
	previewMessages?: IPreviewMessage[];

	/** 入口内的展示序号，取安全整数，不表示因果关系 */
	sequence: number;

	/** 活动所属的参与者 ID，如 `review` */
	actor?: string;

	/** 事件发生或区间开始的时刻，单位为毫秒 */
	start?: number;

	/** 区间结束时刻，单位为毫秒 */
	end?: number;

	/** 起止时刻所属的时钟域，默认为 `unix` */
	clock?: string;

	/** 来源记录的非负耗时，单位为毫秒 */
	duration?: number;

	/** 来源记录自身的状态，适配时映射为 `IEntity.status` */
	outcome?: TEntityStatus;

	/** 宿主记录此次观察的阶段 */
	phase?: "live" | "replay" | "restore" | "unknown";

	/** 活动正文，如消息内容或命令输出 */
	text?: string;

	/** 活动的结构化属性，如 `input`、`output` 或 `exitCode` */
	attributes?: Record<string, unknown>;

	/** 同一活动在不同插件间的关联键 */
	keys?: ICorrelationKey[];

	/** 活动的来源证据，可为空数组 */
	evidence: IDecodedEvidenceRef[];
}

/** 活动、关系或分析结果在原始材料中的出处 */
export interface IDecodedEvidenceRef {
	/** 证据文件相对于数据根目录的路径，如 `sessions/demo01.jsonl` */
	path: string;

	/** 物理行号，从 1 开始，含空行 */
	line?: number;

	/** 记录起始字节偏移，从 0 开始，按解压后内容计算 */
	offset?: number;

	/** 记录内的内容块下标，从 0 开始 */
	block?: number;

	/** 记录内的定位表达式，如 JSON Pointer `/message/content/1` */
	pointer?: string;

	/** 重放后文档或查询行内的逻辑位置，不用于定位物理文件 */
	logicalPointer?: string;

	/** 证据名称，如 `工具返回` */
	label?: string;

	/** 插件生成的证据名称，未声明时保留原始标签 */
	labelMessage?: ILocalizedMessage;

	/** 可展示的原文或片段，省略时仅记录位置 */
	raw?: string;

	/** 是否仅保留原始记录中的部分字段或内容块 */
	projected?: boolean;

	/** 是否已遮盖敏感内容 */
	masked?: boolean;
}

/** 活动或文件之间的有向关系 */
export interface IRelation {
	/** 起点的活动或文件 ID，如 `tool-7` */
	from: string;

	/** 终点的活动或文件 ID，如 `src/cart.ts` */
	to: string;

	/** 关系类别，如 `writes` 表示写入文件，`contains` 表示包含 */
	kind: string;

	/** 关系的确定程度，分为已确认和推断 */
	confidence: "confirmed" | "inferred";

	/** 关系本身的证据 */
	evidence?: IDecodedEvidenceRef[];
}

/** 与一次活动关联的文件版本或变更记录 */
export interface IDecodedRevision {
	/** 入口内唯一的修订标识，如 `tool-7:src/cart.ts` */
	id: string;

	/** 所属文件 ID，如 `src/cart.ts` */
	artifact: string;

	/** 关联的活动 ID，如 `tool-7` */
	entity: string;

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

	/** 文件修订的来源证据 */
	evidence?: IDecodedEvidenceRef[];
}

/** 一次活动的指标读数，如模型响应的输出 Token 数 */
export interface IDecodedMeasurement {
	/** 指标标识，如 `tokens.output` */
	metric: string;

	/** 所属活动 ID，如 `model-2` */
	subject: string;

	/** 指标读数，必须为有限数 */
	value: number;

	/** 计量单位，如 `token` */
	unit: string;

	/** 读数口径，分为增量、累计值、当前值和估算值 */
	mode: TMeasurementMode;

	/** 读数覆盖的统计范围，如会话 `demo01` */
	scope: string;

	/** 组内去重键，如 `model-2/tokens.output`，同键保留末次读数 */
	deduplicationKey?: string;

	/** 来源确认的测量时点，缺省时仅有记录顺序，不能借用所属活动的起点 */
	at?: ITime;

	/** 读数的来源证据 */
	evidence?: IDecodedEvidenceRef[];
}

/** 会话还原或分析中发现的数据缺失、歧义等问题 */
export interface IDecodedDiagnostic {
	/** 诊断原因码，宿主生成的部分读取提示使用 `source.partial` */
	code?: string;

	/** 问题描述 */
	message: string;

	/** 可翻译的诊断文案，缺省时显示原始描述 */
	messageRef?: ILocalizedMessage;

	/** 问题涉及的活动 ID */
	entity?: string;

	/** 问题的严重程度 */
	severity?: "info" | "warning" | "error";

	/** 关联对象不确定时的候选 ID 列表 */
	candidates?: string[];

	/** 诊断依据在原始记录中的位置 */
	evidence?: IDecodedEvidenceRef[];
}

/**
 * 把解码器提供的可翻译短语与原文预览分开，固定索引文本不重复拼进展示结果
 * @param item 已建立属性的活动
 * @param original 不进入翻译模板的原生名称、命令或用户输入
 * @param parts 来自已核对的枚举和读数，保留缺失值与零值的差别
 */
export function localizePreview(item: IDecodedEntity, original: unknown, ...parts: (IPreviewMessage | undefined)[]) {
	const messages = parts.filter(p => p !== undefined);
	if (!messages.length || !item.attributes) return;
	item.previewMessages = messages;
	item.attributes.previewGenerated = true;
	if (typeof original === "string" && original) item.attributes.previewOriginal = original;
}
