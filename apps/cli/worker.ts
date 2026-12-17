import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { Plugin } from "@agent-insights/sdk";
import type { Installation, Job, Report, Result } from "../../packages/engine/process.js";
import { ReadBoundary, context } from "../../packages/engine/resources.js";
import { emptyTrace, merge, validatePlugin, validateSessions, validateTrace } from "../../packages/engine/contract.js";
import { IndexStore, publish, safe } from "../../packages/engine/index-store.js";

/**
 * 仅加载宿主指定的模块，重新核对安装身份
 * @param config 启用时记录的插件信息
 */
async function load(config: Installation): Promise<Plugin> {
	const plugin: Plugin = (await import(pathToFileURL(config.module).href)).default;
	validatePlugin(plugin);
	if (config.id && config.id !== plugin.id) throw new Error("插件身份已变化");
	return plugin;
}

/**
 * 按需执行目录发现或一份限定入口的解析，索引校验完成后才通知主进程
 * @param job 由本地宿主发起的工作
 */
async function execute(job: Job): Promise<Report> {
	const plugin = await load(job);
	const { source, analyze, ...declaration } = plugin;
	const report: Report = {
		meta: { ...declaration, analyzer: !source && !!analyze },
		sessions: [], stamps: new Map(), count: 0, missing: !!source && !existsSync(job.root),
	};
	if (job.metadataOnly || report.missing) return report;
	if (job.input && analyze && !source) {
		// 独立分析器与来源进程分开运行，只能通过接口获取已经脱敏的事实
		const store = new IndexStore(job.input);
		try {
			const trace = store.trace();
			const result = await analyze(trace);
			const analysis = { measurements: result.measurements ?? [], diagnostics: result.diagnostics ?? [] };
			validateTrace({ ...trace, ...analysis });
			report.analysis = safe(analysis);
			return report;
		} finally {
			store.close();
		}
	}
	if (!job.entry || !job.file) {
		if (source) for await (const row of source.discover(context(job.root))) report.sessions.push(row);
		validateSessions(report.sessions);
		return report;
	}

	// 正在追加的日志最多重读一次，绝不发布撕裂的快照
	for (let attempt = 0; attempt < 2; attempt++) {
		const trace = emptyTrace();
		report.stamps.clear();
		if (source) {
			const boundary = new ReadBoundary();
			try {
				const ctx = context(job.root, report.stamps, undefined, boundary);
				for await (const batch of source.open(ctx, job.entry)) merge(trace, batch);
				if (!boundary.coherent(report.stamps)) continue;
				for (const [path,line] of boundary.partial) trace.diagnostics.push({
					severity:"warning", message:"日志末行尚不完整，已保留此前完整记录", evidence:[{ path,line }],
				});
			} finally {
				boundary.close();
			}
		}
		if (analyze) merge(trace, await analyze(structuredClone(trace)));
		validateTrace(trace);

		publish(job.file, trace);
		report.count = trace.entities.length;
		report.digest = createHash("sha256").update(JSON.stringify(trace.entities.map(row => row.id))).digest("hex");
		return report;
	}
	throw new Error("分析期间来源持续发生变化");
}

/**
 * 确保结果完全发送后再结束进程
 * @param result 本次执行结果
 */
function respond(result: Result) {
	process.send?.(result, () => process.exit(0));
}

process.once("message", (job: Job) => {
	void execute(job).then(report => respond({ report }), error => respond({ error: safe(String(error)) }));
});
