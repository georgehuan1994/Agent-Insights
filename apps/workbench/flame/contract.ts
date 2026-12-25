import type { ILanguagePack } from "../../../packages/i18n/index.ts";

/** 同一时钟内的起止毫秒或从 1 开始的顺序轴编号 */
export type TFlameInterval = [number, number];

/** 单行用量柱图可展示的指标 */
export type TTokenMetric = "input" | "output";

/** 时间轴显示的活动摘要，不传入原始证据或完整消息 */
export interface IFlameEntry {
	/** 当前快照内的活动标识，如 `check-2` */
	id: string;

	/** 活动起点，单位与时钟一致 */
	start: number;

	/** 活动终点，点事件与起点相等 */
	end: number;

	/** 活动标题 */
	title: string;

	/** 轨道内的脱敏短标签，如 `Explore`，省略时使用活动标题 */
	label?: string;

	/** 是否为子代理的用量读数 */
	child?: boolean;

	/** 当前输入中可核实的缓存读取 Token 数，未上报时省略 */
	cached?: number;

	/** 当前输入中可核实的缓存写入 Token 数，未上报时省略 */
	created?: number;

	/** 确认归属于本次派发的子调用，空数组表示未观测到调用 */
	children?: IFlameEntry[];

	/** 同一请求主通道上唯一的真实终回执 */
	result?: IFlameEntry;

	/** 具有独立时点的中间回执或执行阶段，同刻的多个标记也可分别选择 */
	markers?: IFlameEntry[];

	/** 消息发言者，仅用于区分用户和助手标记，其他活动及计量读数省略 */
	role?: "user" | "assistant";

	/** 已记录的结果，如 `failed` */
	outcome?: string;

	/** 计量轨道的采样值，普通活动省略 */
	value?: number;
}

/** 同类活动共用一条轨道，重叠区间在轨道内分层 */
export interface IFlameTrack {
	/** 轨道语义键，插件如 `ext.tests` */
	key: string;

	/** 可使用专用布局的活动类别，其他轨道保留通用分层 */
	visual?: "prompt" | TTokenMetric | "file" | "command" | "agent";

	/** 轨道名称 */
	title: string;

	/** 按开始时间升序排列的活动 */
	entries: IFlameEntry[];
}

/**
 * 判断轨道是否使用按区间聚合的 Token 柱图
 * @param visual 轨道的专用布局类型
 */
export function isTokenMetric(visual: IFlameTrack["visual"]): visual is TTokenMetric {
	return visual === "input" || visual === "output";
}

/** 仅当快照、时钟或轨道配置变化时重新传入的数据 */
export interface IFlameData {
	/** 同源页面的语言资源，离线布局测试可以省略 */
	language?: {
		/** 主文档当前显示的地区 */
		locale: string;

		/** 文字书写方向，时间正向仍从左到右 */
		dir: "ltr" | "rtl";

		/** 地区或词典变化时递增的版本 */
		revision: number;

		/** 仅包含工作台资源的纯文本词典 */
		packs: ILanguagePack[];

		/** 用量刻度缩写策略，悬停时保留完整数值 */
		compact: Intl.NumberFormatOptions;
	};

	/** 当前可见的有序轨道 */
	tracks: IFlameTrack[];

	/** 两种增量都可用时的切换选项，只有一种时仅显示轨道名 */
	tokenTitles?: Record<TTokenMetric, string>;

	/** 可浏览的完整区间 */
	full: TFlameInterval;

	/** 是否使用顺序轴 */
	sequence: boolean;
}

/** 无须重建活动索引的显示状态 */
export interface IFlameState {
	/** 是否使用浅色主题 */
	light: boolean;

	/** 是否临时放大面板并展开并行代理 */
	expanded: boolean;

	/** 当前活动标识，空字符串表示没有选择 */
	selected: string;

	/** 列表点击产生的定位序号，仅在变化时滚动到对应轨道 */
	locate?: number;

	/** 分析区间，缺省时不框选 */
	range?: TFlameInterval;

	/** 可见视窗，缺省时显示全局 */
	window?: TFlameInterval;

	/** 已标记活动的标识 */
	marks: string[];
}

/** 同源子页面向工作台回传的交互 */
export interface IFlameCallbacks {
	/** 定位单个活动 */
	select: (id: string) => void;

	/** 由并行代理的数量标记或轨道标题切换临时放大 */
	expand: () => void;

	/** 原位切换用量指标，保持当前分析范围 */
	metric?: (metric: TTokenMetric) => void;

	/** 显示同一位置的所有候选活动 */
	cluster: (ids: string[], visual?: IFlameTrack["visual"]) => void;

	/** 更新可见视窗 */
	window: (value: TFlameInterval) => void;

	/** 更新或取消分析区间 */
	range: (value: TFlameInterval | undefined) => void;

	/** 按活动标识在工作台查询脱敏预览，移出活动时传入空值 */
	hover: (id?: string) => void;

	/** 转交工作台快捷键，如 `Ctrl+k` */
	key?: (key: string) => void;
}

/** 隔离页面提供的时间轴控制接口 */
export interface IFlameApi {
	/** 替换轨道数据和事件回调 */
	mount: (data: IFlameData, callbacks: IFlameCallbacks) => void;

	/** 同步选择、视窗和主题 */
	setState: (state: IFlameState) => void;

	/** 释放当前实例的监听和活动数据 */
	dispose: () => void;
}

/** 已完成初始化的同源时间轴页面 */
export type TFlameWindow = Window & {
	/** 独立于主页面 DOM 的图表实例接口 */
	flame: IFlameApi;
};
