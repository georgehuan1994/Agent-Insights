import { snapshotSchema } from "../../packages/engine/protocol.js";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";
import { ContractError, validatePluginV2, type IPluginV2 } from "@agent-insights/sdk";
import type { IInstallation, IJob, IReport, IResult } from "../../packages/engine/process.js";
import { withReadMetrics } from "../../packages/engine/resources.js";
import { BuildBudget } from "../../packages/engine/budget.js";
import { project } from "../../packages/engine/projection.js";
import { safe } from "../../packages/engine/index-store.js";
import { visibleRecord } from "../../packages/engine/redact.js";
import { analyzeV2, discoverV2, ingestV2 } from "../../packages/engine/ingest.js";
import { analysisV2, manifestV2, openSnapshotV2, publishV2, sessionV2 } from "../../packages/engine/snapshot-v2.js";
import { TraceStage, type TStagedTrace } from "../../packages/engine/staging.js";

/**
 * 仅加载宿主指定的模块，重新核对安装身份
 * @param config 启用时记录的插件信息
 */
async function load(config: IInstallation): Promise<IPluginV2> {
	const plugin: IPluginV2 = (await import(pathToFileURL(config.module).href)).default;
	const api = plugin && Object.getOwnPropertyDescriptor(plugin, "apiVersion")?.value;
	if (api !== 2 || config.apiVersion !== undefined && api !== config.apiVersion) {
		throw new ContractError("plugin.apiVersion");
	}
	validatePluginV2(plugin);
	if (config.id && config.id !== plugin.id) throw new ContractError("plugin.identity");
	if (config.packageVersion !== undefined && config.packageVersion !== plugin.version) {
		throw new ContractError("plugin.packageVersion");
	}
	return plugin;
}

/**
 * 计算插件为当前入口还原的完整内容摘要，分条编码以避免复制整份追踪
 * @param trace 经过分支和会话筛选的来源记录，不含独立分析结果
 * @param plugin 解码器声明，缓存不能跨插件版本或投影规则复用
 * @param budget 当前构建的资源观测
 */
function contentVersion(trace: TStagedTrace, plugin: IPluginV2, budget: BuildBudget): string {
	const hash = createHash("sha256").update(JSON.stringify([plugin.id, plugin.version, plugin.apiVersion, snapshotSchema, "projection-3"]));
	for (const [key, rows] of Object.entries(trace)) {
		// 集合名和记录各占一行，JSON 字符串中的换行会被转义
		hash.update(key).update("\n");
		for (const [n, row] of rows.entries()) {
			if (n % 256 === 0) budget.sample();
			// 证据版本仅用于读边界核验，重写相同内容或追加无关记录不改变所选会话
			hash.update(JSON.stringify(row, function (key, value) {
				return key === "resourceVersion" && this.path && this.root ? undefined : value;
			})).update("\n");
		}
	}
	return hash.digest("hex");
}

/**
 * 隔离来源与分析器的读写能力，只有完成收尾的来源才可写入候选快照
 * @param plugin 已核对安装包身份的插件
 * @param job 本次任务的授权范围和私有入口
 * @param signal 来自父进程的取消请求
 * @param budget 当前任务的资源预算和暂存文件
 */
async function executeV2(plugin: IPluginV2, job: IJob, signal: AbortSignal, budget: BuildBudget): Promise<IReport> {
	// 命名根可被宿主单独授权，默认根缺失时仍需交给上下文核验
	const fallback = job.fallbackRoot && job.roots?.[job.fallbackRoot];
	const report: IReport = {
		meta: manifestV2(plugin), sessions: [], stamps: new Map(), count: 0,
		missing: !!plugin.source && !job.input && !existsSync(job.root) && !(fallback && existsSync(fallback)),
	};
	if (job.metadataOnly || report.missing) return report;
	if (job.input) {
		// 分析器读取已发布的指定版本，不得拿到来源的资源上下文
		const reader = openSnapshotV2(job.input, job.snapshotId, signal);
		try {
			report.analysis = visibleRecord(analysisV2(plugin, await analyzeV2(plugin, reader.view, signal)));
			return report;
		} finally {
			reader.close();
		}
	}

	let checkpoint = 0;
	const options = { root: job.root, roots: job.roots, fallbackRoot: job.fallbackRoot, signal, stamps: report.stamps,
		retain: budget.append.bind(budget),
		stage: budget.stageEntity.bind(budget),
		/**
		 * 在小批次间合并让出事件循环的请求，避免每条记录触发一次 IPC
		 * @param stage 当前读取阶段
		 */
		async checkpoint(stage: "read" | "parse" | "validate") {
			if (stage !== budget.stage) await budget.enter(stage);
			else if (performance.now() >= checkpoint) {
				checkpoint = performance.now() + 25;
				await setImmediate();
				signal.throwIfAborted();
			}
		},
	};
	if (!job.entry) {
		const { sessions, missing } = await discoverV2(plugin, options);
		report.sessions = sessions.map(session => sessionV2(plugin, session));
		report.unavailable = missing;
		return report;
	}

	// 传回插件自己的入口，排除宿主目录使用的展示字段
	const { title: _title, titleMessage: _message, ...entry } = job.entry;
	const { trace, missing, partial, images } = plugin.source
		? await ingestV2(plugin, entry, options)
		: { trace: new TraceStage(plugin, signal).finish(), missing: [], partial: [], images: undefined };
	report.unavailable = missing;

	// 资源可用性和残行状态也影响覆盖范围，单独纳入版本，避免只比较实体正文
	const version = createHash("sha256").update(JSON.stringify([contentVersion(trace, plugin, budget), missing, partial]));

	// 受保护图片不进入活动正文，单独核对字段摘要以识别仅图片发生的变化
	if (images) for (const [id, list] of images) version.update(JSON.stringify([id, list.map(item => item?.digest)]));
	report.version = version.digest("hex");
	if (!job.file) return report;

	await budget.enter("associate");
	const projection = project(trace);
	await budget.enter("publish");
	publishV2(job.file, job.snapshotId ?? randomUUID(), plugin, trace, partial, projection, () => budget.sample(), images);
	report.count = trace.entities.length;
	report.hasMessages = trace.entities.some(row => row.type !== "observation" && row.message?.stage !== "delegatedInput" &&
		(row.message ? ["user", "assistant"].includes(row.message.speaker) : ["message.user", "message.assistant"].includes(row.kind)));
	// 逐行重现身份数组的 JSON 字节，避免收尾时另建全量 ID 数组和长字符串
	const digest = createHash("sha256").update("[");
	for (const [index, row] of trace.entities.entries()) {
		if (index) digest.update(",");
		digest.update(JSON.stringify([row.id, row.facts?.map(f => f.id)]));
	}
	report.digest = digest.update("]").digest("hex");
	return report;
}

/**
 * 按需执行目录发现、入口内容核对或构建快照，校验完成后才通知主进程
 * @param job 由本地宿主发起的工作
 * @param signal 来自父进程的取消请求
 * @param budget 当前任务的资源采样器和暂存文件
 */
async function execute(job: IJob, signal: AbortSignal, budget: BuildBudget): Promise<IReport> {
	const plugin = await load(job);
	signal.throwIfAborted();
	return executeV2(plugin, job, signal, budget);
}

/**
 * 确保结果完全发送后再结束进程
 * @param result 本次执行结果
 */
function respond(result: IResult) {
	process.send?.(result, () => process.exit(0));
}

process.once("message", (job: IJob) => {
	const controller = new AbortController();
	process.on("message", value => {
		if (value && typeof value === "object" && "cancel" in value && value.cancel === true) controller.abort();
	});
	const budget = new BuildBudget(job.spool!, controller.signal);
	budget.sample(true);
	void withReadMetrics(budget.io.bind(budget), () => execute(job, controller.signal, budget)).then(async report => {
		// 事务写完仍属候选版本，只有父进程能在确认没有取消后切换最终路径
		await budget.enter("ready");
		report.metrics = budget.metrics;
		return report;
	}).finally(() => budget.close()).then(report => respond({ report }), error => {
		// 插件可以打包自己的 SDK，跨模块边界不能依赖同一个类实例
		if (error?.name === "ContractError" && typeof error.code === "string" && /^[a-z][\w.-]{0,95}$/.test(error.code)) {
			// 只转发宿主生成的参数，插件异常文本可能带有本机路径
			const args = error instanceof ContractError ? error.args : {};
			respond({ stage: budget.stage, code: error.code, args: safe(args) });
		} else if (error instanceof SyntaxError && budget.stage !== "load") respond({ stage: budget.stage, code: "source.format" });
		else respond({ stage: budget.stage, code: budget.stage === "validate" ? "contract.invalid" : "worker.unknown" });
	});
});
