import type { IActor, TTranslations, IArtifact, IContributions, IDiagnostic, IEntity, IMeasurement, IPluginV2, IRelation, IRevision, ISessionDescriptor } from "@agent-insights/sdk";
import type { ICommandSummary } from "./command-summary.js";
import type { IEndpoint } from "./operation-query.js";

/** 面向浏览器的目录行，entries 的 id 均为服务签发的稳定键 */
export interface ISessionRow extends Omit<ISessionDescriptor, "keys" | "origin" | "originKeys"> {
	/** 插件 ID */
	plugin: string;

	/** 插件名称 */
	agent: string;
}

/** 插件运行状态 */
export interface IPluginInfo {
	/** 标识 */
	id: string;

	/** 名称 */
	name: string;

	/** 版本 */
	version: string;

	/** 目录状态 */
	status: "ready" | "loading" | "error" | "missing";

	/** 提示 */
	message?: string;

	/** 目录读取失败的稳定契约错误码 */
	code?: string;

	/** 目录失败涉及的集合、位置或根别名 */
	args?: Record<string, string | number>;

	/** 可选资源中尚未绑定或不可用的根别名 */
	unavailable?: string[];

	/** 声明的扩展 */
	contributes?: IContributions;

	/** 随本次插件声明一并加载的文案，旧版插件可省略 */
	translations?: TTranslations;

	/** API 2 插件校验过的消息目录，键为组件内的局部名称 */
	messages?: IPluginV2["messages"];

	/** 耗时，毫秒 */
	elapsed?: number;

	/** 目录条目数 */
	count?: number;

	/** 是否提供宿主诊断 */
	diagnostic?: boolean;
}

/** 会话目录 */
export interface ICatalog {
	/** 逻辑会话 */
	sessions: ISessionRow[];

	/** 插件面板 */
	plugins: IPluginInfo[];
}

/** 已发布的不可变分析结果 */
export interface ISnapshot {
	/** 本地构建的阶段计量，不含原始路径和记录内容 */
	metrics?: IBuildMetrics;

	/** 快照 ID */
	id: string;

	/** 入口键 */
	entry: string;

	/** 活动总数 */
	count: number;

	/** 时间戳 */
	created: number;

	/** 解析毫秒数 */
	elapsed: number;

	/** 资源数量 */
	resources: number;
}
/** 相对于所选快照的会话内容检查结果 */
export type TChanges = {
	/** 是否检测到不同的会话内容 */
	changed: false;
} | {
	/** 是否检测到不同的会话内容 */
	changed: true;

	/** 当前内容在此快照下的版本标识，供页面区分已关闭的更新 */
	version: string;
};
/** 当前查询下的可见命中信息，不参与活动定位校验 */
export interface IRowMatch {
	/** 跨调用和结果才满足全部条件时共用的导航目标，取结果活动 ID */
	target?: string;

	/** 片段所属的原始字段，如 `command`、`input` 或 `output` */
	field?: string;

	/** 经过遮盖和单行截取的命中上下文，未找到可展示的内容时省略 */
	text?: string;

	/** 片段中可高亮的关键词或短语 */
	terms?: string[];
}

/** 从已脱敏的操作参数提取的列表信息，不参与原始活动定位 */
export interface IActivitySummary {
	/** 日志给出的完整文件或查找目录路径，如 `D:\demo\src\main.ts` */
	path?: string;

	/** 要查找的文件名模式或内容表达式 */
	pattern?: string;

	/** 进一步约束内容搜索的文件范围，如 `src/*.ts` */
	glob?: string;

	/** 命令用途、原文预览及是否需要补读详情 */
	command?: ICommandSummary;
}

/** 摘要视图，text 截断，attributes 仅含短标量 */
export interface IRow extends Omit<IEntity, "evidence" | "keys"> {
	/** 插件标记的辅助性质，区别于展示组本身的成员集合 */
	auxiliaryKind?: import("@agent-insights/sdk").IEntityV2["auxiliary"];

	/** 原始记录的会话、轮次和历史边界 */
	scope?: import("@agent-insights/sdk").IScope;

	/** 本行属于当前历史的计数单位，同一角色按规范身份去重 */
	units?: {
		/** 独立的事实口径 */
		role: "proposal" | "invocation" | "execution" | "observation";

		/** 快照内的规范事实标识 */
		id: string;

		/** 仅观察端可提供候选提议，推断不能代替已确认的调用和执行 */
		candidates?: string[];
	}[];

	/** 结构查询在此实体中实际命中的原始端点 */
	hits?: IEndpoint[];

	/** 脱敏内容和证据的校验值，防止同一行号后来被其他对象复用 */
	anchor: string;

	/** 已唯一配对的工具回执所对应的工具原名，如 `Bash` */
	toolName?: string;

	/** 唯一配对的另一端活动 ID，调用与回执互指，缺失或有歧义时省略 */
	peerId?: string;

	/** 列表专用的操作摘要，独立于可能已经缩短的通用预览 */
	activity?: IActivitySummary;

	/** 仅当前筛选使用的命中信息，未筛选的列表省略 */
	match?: IRowMatch;
}

/** 查询结果 */
export interface IPage {
	/** 可见文本扫描时与轻量行一一对应的快照内零基行号，供按页回取邻边 */
	positions?: number[];

	/** 当前页实际起点，按实体定位时可能与请求的偏移不同 */
	offset?: number;

	/** 当前范围按已确认调用去重的失败和拒绝次数 */
	issues?: number;

	/** 落在本页的异常代表 ID，调用及回执跨页时只保留一处 */
	issueTargets?: string[];

	/** 向前循环时最近的页外异常代表 ID */
	issueBefore?: string;

	/** 向后循环时最近的页外异常代表 ID */
	issueAfter?: string;

	/** 当前窗口实体涉及的关系，包含与其他窗口的直接连接 */
	relations?: IRelation[];

	/** 当前页 */
	items: IRow[];

	/** 所有分页的活动行数，跨端共同命中的两条记录分开计数 */
	total: number;
}

/** 单一时钟的可见轨道及全局坐标，序号轴使用来源的 sequence */
export interface ITimelinePage {
	/** 有界的可见行，聚集区域保留代表项 */
	items: IRow[];

	/** 代表行的指标读数，仅用于绘制轨道 */
	measurements: IMeasurement[];

	/** 两端都在本层中的直接关系 */
	relations: IRelation[];

	/** 当前时钟域 */
	clock: string;

	/** 整个时钟域的左边界 */
	start: number;

	/** 整个时钟域的右边界 */
	end: number;

	/** 可切换的时钟域 */
	clocks: string[];
}

/** 文件版本索引 */
export type TVersion = Omit<IRevision, "before" | "after" | "patch" | "evidence">;
/** 分析概览 */
export interface IOverview {
	/** 紧凑概览中的全入口异常次数，按调用归属去重 */
	issues?: number;

	/** 未截短的诊断总数，包含信息级记录 */
	diagnosticCount?: number;

	/** 未截短的信息级诊断数 */
	noteCount?: number;

	/** 是否还有未完成的独立分析 */
	pending?: boolean;

	/** 参与者 */
	actors: IActor[];

	/** 文件 */
	artifacts: IArtifact[];

	/** 版本 */
	revisions: TVersion[];

	/** 局部关系 */
	relations: IRelation[];

	/** 读数 */
	measurements: IMeasurement[];

	/** 提示 */
	diagnostics: (IDiagnostic & {
		/** 未能完成分析的插件标识，仅宿主生成的失败记录提供 */
		analysisFailure?: string;

		/** 宿主校验失败的结构化参数，不包含异常堆栈或未审核的错误文本 */
		args?: Record<string, string | number>;
	})[];
}

/** 跨来源的已核对对象或候选 */
export interface IRelated {
	/** 另一个入口 */
	entry: string;

	/** 提供方 */
	agent: string;

	/** 对应快照 */
	snapshot: string;

	/** 另一端的内容及证据 */
	entity: IEntity;

	/** 判定 */
	confidence: "confirmed" | "ambiguous";
}

/** 检查器数据 */
export interface IDetail {
	/** 是否只取摘要，需要查看原文时按同一快照和实体再次请求 */
	truncated?: boolean;

	/** 分页入口展开详情时补读的局部概览，含状态区引用的版本索引，不含文件正文 */
	materials?: Pick<IOverview, "measurements" | "revisions" | "relations" | "artifacts">;

	/** 含完整正文与证据 */
	entity: IEntity;

	/** 本实体涉及的所有操作端点，内联记录由事实和证据下标消歧 */
	endpoints?: IEndpoint[];

	/** 工具结果在同一快照内唯一配对的调用信息，未确认来源时省略 */
	request?: {
		/** 原始工具名称，如 `Bash` 或 `Read` */
		toolName: string;

		/** 已脱敏的完整调用参数，保留原始数据类型 */
		input?: unknown;

		/** 独立记录的命令，参数内已有相同命令时省略 */
		command?: string;
	};

	/** 执行状态 */
	state: {
		/** 选中事件的采样边界 */
		boundary: "before" | "after";

		/** 当前执行者标识，未提供时为 null */
		actor: string | null;

		/** 采样时间点正在进行的活动 */
		concurrentActivities: Pick<IRow, "title" | "titleMessage">[];

		/** 正在活动的执行者标识 */
		activeParticipants: string[];

		/** 在采样边界内尚未完成的工具 */
		runningTools: Pick<IRow, "title" | "titleMessage">[];

		/** 最近的原始计量值 */
		latestReadings: IMeasurement[];

		/** 最近可见的文件版本及材料种类 */
		latestFileVersions: {
			/** 文件路径 */
			path?: string;

			/** 文件版本标识 */
			version: string;

			/** 版本检查点 */
			checkpoint?: string;

			/** 是否处于生效状态 */
			active?: boolean;

			/** 本版本可用的内容范围 */
			material: "updatedContents" | "partialDiff" | "recordOnly";
		}[];

		/** 同一时钟域内最近可确认的活动 */
		lastKnownState: (Pick<IRow, "kind" | "title" | "titleMessage" | "outcome"> & {
			/** 模型原名 */
			model?: unknown;

			/** 原始文件路径 */
			path?: unknown;
		})[];
	};

	/** 跨来源关联 */
	related: IRelated[];

	/** 是否需稍后重试关联 */
	pending: boolean;

	/** 关联说明 */
	notice?: "snapshot.stale" | "association.partial";
}

/** 从装载到发布的阶段；解压与读取在同一个流中交错发生 */
export type TBuildStage = "load" | "read" | "parse" | "validate" | "associate" | "publish" | "ready";

/** 单次 Worker 的资源使用量，阶段时间按墙钟计算，读取细分为阶段内观测 */
export interface IBuildMetrics {
	/** 各阶段用时，毫秒 */
	elapsed: Partial<Record<TBuildStage, number>>;

	/** 实际读取、解压输出与解析的累计字节数，包含重复遍历 */
	bytes: Record<"read" | "decompress" | "parse", number>;

	/** 读取服务在各步骤花费的毫秒数，与外层阶段时间有重叠 */
	ioMs: Record<"read" | "decompress" | "parse", number>;

	/** 已暂存的活动数 */
	entities: number;

	/** 已暂存的事实数，旧版插件没有事实 */
	facts: number;

	/** 原始关系数 */
	relations: number;

	/** 写入临时文件的长文本字节数 */
	spilled: number;

	/** V8 实际用堆的采样峰值，字节 */
	heap: number;

	/** 操作系统记录的进程常驻集峰值，字节 */
	rss: number;
}

/** 进度或失败原因，参数只允许经过宿主核对的非敏感值 */
export interface IBuildStatus {
	/** 最新执行阶段 */
	stage: TBuildStage;

	/** 稳定的状态或错误代码 */
	code: string;

	/** 可供本地化的安全参数 */
	args: Record<string, string | number>;

	/** 是否可以在条件变化后重试当前入口 */
	retryable: boolean;

	/** 当前任务的资源计量 */
	metrics?: IBuildMetrics;
}
