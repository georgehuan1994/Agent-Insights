import type { TBindings } from "../sdk/validation/serializable.js";
import { createHash } from "node:crypto";
import { ContractError, validatePlugin, validateSerializable, type IAnalysisBatch, type IEntryPoint, type IEvidenceRef, type IPlugin,
	type IReadonlySnapshot, type ISessionDescriptor, type ITraceBatch } from "@agent-insights/sdk";
import { createPluginContext } from "./roots.js";
import type { TStamps } from "./resources.js";
import { TraceStage, validateAnalysis, validateEntry, validateSessions } from "./staging.js";

/** 宿主绑定的本次只读资源与任务生命周期 */
export interface IIngestOptions {
	/** 产品解码期间可用的可选长字段暂存服务 */
	stage?: (entity: object, bindings: TBindings) => void;

	/** 将校验后的私有批次交给宿主暂存 */
	retain?: (batch: ITraceBatch) => void;

	/** 在批次之间检查取消并从控制通道接收新请求 */
	checkpoint?: (stage: "read" | "parse" | "validate") => Promise<void>;

	/** 默认根目录 */
	root: string;

	/** 用户另行授权的逻辑根 */
	roots?: Record<string, string>;

	/** 默认根缺失时仍可独立读取的已授权命名根 */
	fallbackRoot?: string;

	/** 父任务取消信号 */
	signal: AbortSignal;

	/** 交由工作区核对变化的读取版本 */
	stamps?: TStamps;
}

/**
 * 在首次请求批次前检查异步迭代契约，避免把字符串或同步数组当成批次来源
 * @param values 插件返回的目录项、来源批次或分析批次
 * @param capability 未按契约返回的插件能力
 */
function stream<T>(values: AsyncIterable<T>, capability: "discover" | "open" | "analyze") {
	if (typeof values?.[Symbol.asyncIterator] !== "function") throw new ContractError("plugin.stream", { capability });
	return values;
}

/**
 * 只发现轻量目录，防止插件在下次迭代中复用对象改变已交付的入口
 * @param plugin 已获信任的插件
 * @param options 任务的只读范围
 */
export async function discoverSessions(plugin: IPlugin, options: IIngestOptions) {
	validatePlugin(plugin);
	options.signal.throwIfAborted();
	const sessions: ISessionDescriptor[] = [];
	if (!plugin.source) return { sessions, missing: [] };
	const context = createPluginContext(plugin, options.root, options.roots ?? {}, options.signal, options.stamps, options.fallbackRoot);
	try {
		for await (const row of stream(plugin.source.discover(context.ctx), "discover")) {
			options.signal.throwIfAborted();
			validateSerializable(row);
			sessions.push(structuredClone(row));
		}
		options.signal.throwIfAborted();
		validateSessions(plugin, sessions);
		return { sessions, missing: context.missing };
	} finally {
		context.close();
	}
}

/**
 * 分批暂存并在入口结束时核验所有引用、证据和源版本，期间不允许查询
 * @param plugin 已获信任的来源插件
 * @param entry 发现阶段交付的私有入口
 * @param options 任务的只读范围
 */
export async function ingest(plugin: IPlugin, entry: IEntryPoint, options: IIngestOptions) {
	validatePlugin(plugin);
	if (!plugin.source) throw new ContractError("source.missing");
	validateEntry(plugin, entry);
	const { root, roots, signal, stamps } = options;

	// 每次重试重新建立读取边界及暂存区，不复用前一个版本的实体或候选键
	for (let attempt = 0; attempt < 2; attempt++) {
		await options.checkpoint?.("read");
		signal.throwIfAborted();
		stamps?.clear();
		const context = createPluginContext(plugin, root, roots ?? {}, signal, stamps, options.fallbackRoot);
		const stage = new TraceStage(plugin, signal, context.validateEvidence);
		try {
			const spill = options.stage;
			let bindings: TBindings | undefined;
			if (spill) context.ctx.stage = row => spill(row, bindings ??= new WeakMap());
			if (entry.root && !context.ctx.root(entry.root)) throw new ContractError("root.unavailable", { root: entry.root });
			for await (const batch of stream(plugin.source.open(context.ctx, structuredClone(entry)), "open")) {
				signal.throwIfAborted();
				stage.append(batch, options.retain, bindings);
				await options.checkpoint?.("parse");
			}

			// 收齐批次后才允许解析前向引用，核查期间变化的源文件重新读取一次
			signal.throwIfAborted();
			if (!context.coherent()) continue;
			await options.checkpoint?.("validate");
			const trace = stage.finish();
			signal.throwIfAborted();
			if (!context.coherent()) continue;
			// 丢弃分支筛选或配对后未发布的活动，不能通过猜测标识读取这些图片
			const images = context.images;
			if (images.size) {
				const ids = new Set(trace.entities.map(row => row.id));
				for (const id of images.keys()) if (!ids.has(id)) images.delete(id);
			}
			return { trace, missing: context.missing, partial: context.partial, images };
		} finally {
			stage.close();
			context.close();
		}
	}
	throw new ContractError("source.changed");
}

/**
 * 用已发布的版本和原文摘要核对分析器引用，避免在进程内再保留一份原文
 * @param ref 已脱敏的实体证据或分析器交回的证据
 */
function evidenceKey(ref: IEvidenceRef) {
	const { root, path, resourceVersion, line, offset, block, pointer, logicalPointer, raw, masked, projected, label } = ref;
	return createHash("sha256").update(JSON.stringify([root, path, resourceVersion, line, offset, block, pointer, logicalPointer, raw, masked, projected, label])).digest("hex");
}

/**
 * 仅接收分析器自己的读数与诊断，跨批次校验通过后一次性返回
 * @param plugin 负责本次分析的插件
 * @param view 仅可分页读取的脱敏快照
 * @param signal 分析任务的取消信号
 */
export async function analyzeSnapshot(plugin: IPlugin, view: IReadonlySnapshot, signal: AbortSignal) {
	validatePlugin(plugin);
	signal.throwIfAborted();
	if (!plugin.analyze) throw new ContractError("analysis.missing");
	const output: Required<IAnalysisBatch> = { measurements: [], diagnostics: [] };
	const subjects = new Set<string>();
	const evidence = new Set<string>();

	// 分析器只能引用已经发布的实体证据，不得添加定位或改写来源
	for (let offset = 0; ; offset += 500) {
		signal.throwIfAborted();
		const entities = await view.page("entities", offset, 500);
		for (const entity of entities) {
			subjects.add(entity.id);
			for (const ref of entity.evidence) evidence.add(evidenceKey(ref));
		}
		if (entities.length < 500) break;
	}
	const verify = (ref: IEvidenceRef) => {
		if (!evidence.has(evidenceKey(ref))) throw new ContractError("analysis.evidence");
	};
	for await (const batch of stream(plugin.analyze(view, signal), "analyze")) {
		signal.throwIfAborted();
		validateAnalysis(plugin, batch, subjects, verify);
		const copy = structuredClone(batch);
		for (const row of copy.measurements ?? []) output.measurements.push(row);
		for (const row of copy.diagnostics ?? []) output.diagnostics.push(row);
	}
	signal.throwIfAborted();
	validateAnalysis(plugin, output, subjects, verify);
	return output;
}
