import {
	definePlugin, pluginLabels, type ILink, type IKeyReference, type IPlugin, type ISourceProvider,
	type IEntity, type IExecutionFact, type IInvocationFact, type IObservationFact, type IProposalFact, type IReceiptFact, type IEffectFact,
	type IMeasurement, type IMetric, type TEntityStatus, type TFact, type TFactOf, type TMeasurementMode, type TOutcome,
} from "@agent-insights/sdk";

// 活动本身可没有证据，缺少的状态与附注直接省略
export const activity: IEntity = {
	id: "check", type: "span", kind: "command", sequence: 1,
	scope: { stream: "archive:batch.log", segment: "tasks", history: "current" },
	evidence: [],
};

// 记录状态与事实结果使用不同的值域
const pending: TEntityStatus = "pending";

// @ts-expect-error 尚未结束的记录不能作为一次执行的结果
export const outcome: TOutcome = pending;

/**
 * 验证指标和读数都接受 SDK 声明的全部计量口径
 * @param mode 插件选用的计量口径
 */
export function measurementMode(mode: TMeasurementMode): IMetric["mode"] & IMeasurement["mode"] {
	return mode;
}

/** 六种独立事实的具名分支 */
type TNamedFact = IProposalFact | IInvocationFact | IExecutionFact | IObservationFact | IReceiptFact | IEffectFact;

/**
 * 验证按角色收窄后能直接引用具名分支，并保留原有的类型提取方式
 * @param fact 插件提供的任意事实
 */
export function execution(fact: TNamedFact): IExecutionFact | undefined {
	const item: TFact = fact;
	if (item.role !== "execution") return undefined;
	const attempt: TFactOf<"execution"> = item;
	return attempt;
}

const localized = pluginLabels({ task: { en: "Task" } });
export const label = localized("label", "task");

// 显式关系和候选关系使用同一组业务名称
export const extension: IKeyReference["kind"] = "plugin.demo.detail";

// @ts-expect-error 拼错的关系不能作为标准关系
export const invalid: ILink["kind"] = "execute";

const manifest = { id: "demo", name: "Demo", apiVersion: 2, version: "1.0.0" } as const;
export const source = definePlugin({
	...manifest,
	source: {
		/**
		 * 枚举默认根的合成日志，校验上下文的类型推断
		 * @param ctx 发现任务
		 */
		async *discover(ctx) {
			for await (const file of ctx.files.glob("*.log")) yield ctx.session.fromFile(file);
		},

		/**
		 * 打开声明的入口
		 * @param ctx 读取上下文
		 * @param entry 发现任务给出的资源定位
		 */
		async *open(ctx, entry) {
			await ctx.files.resolve(entry);
			yield { entities: [activity] };
		},
	},
});

// 这些样例同时由仓库、候选包和独立安装后的声明编译，负例不参与实际插件注册
/** 核对来源、分析器和双能力插件均可直接使用已声明的能力 */
export function pluginCapabilities() {
	const analyzer = definePlugin({
		...manifest,
		/**
		 * 在独立分析任务中读取已经发布的活动
		 * @param view 当前快照
		 * @param signal 任务取消信号
		 */
		async *analyze(view, signal) {
			signal.throwIfAborted();
			await view.page("entities", 0, 1);
			yield { diagnostics: [] };
		},
	});
	const combined = definePlugin({ ...source, analyze: analyzer.analyze });
	const open: ISourceProvider["open"] = source.source.open;
	const analyze: NonNullable<IPlugin["analyze"]> = analyzer.analyze;

	// @ts-expect-error 展示标题只接受 label
	localized("title", "task");

	// @ts-expect-error 插件至少提供一项能力
	definePlugin(manifest);

	// @ts-expect-error 来源同时需要发现和打开入口的能力
	definePlugin({ ...manifest, source: { discover: source.source.discover } });

	// @ts-expect-error 必须提供异步批次流
	definePlugin({ ...manifest, analyze: async () => [] });

	// @ts-expect-error 不能将拼错的清单字段作为扩展能力接受
	definePlugin({ ...source, unexpected: true });
	return [open, analyze, combined.source.open, combined.analyze] as const;
}
