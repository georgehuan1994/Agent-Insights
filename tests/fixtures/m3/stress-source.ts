import { definePlugin, type IEntityV2, type IEvidenceRefV2, type ILink, type TFact } from "@agent-insights/sdk";

/** 压力来源的四个原生日志段，两个为压缩归档 */
export const segments = ["base.jsonl.zst", "branch.jsonl", "children.jsonl.zst", "tail.jsonl"];

/** 主代理和三个并行子代理 */
export const actors = ["lead", "worker-1", "worker-2", "worker-3"];

/** 一行原生合成日志，用于分别验证提交、执行首尾、终回执 */
export interface ILogLine {
	/** 全入口原始写入序号，从 0 起 */
	n: number;

	/** 当前工作的代理标识 */
	actor: string;

	/** 该次命令的本地关联键，开始和结束记录复用同一个值 */
	job: string;

	/** 标记被另一分支替换的尾段 */
	history: "current" | "superseded";

	/** 正在还原的原生事件 */
	phase: "submit" | "start" | "finish" | "reply";

	/** 来源的毫秒时点 */
	at: number;

	/** 命令结束时一并上报的启动时点 */
	started?: number;

	/** 请求参数原文 */
	command?: string;

	/** 来源明确提供的进程返回码 */
	code?: number;

	/** 完整输出，包括压力样本中的长正文 */
	output?: string;
}

/**
 * 为两个事实创建一条直接的确认关系
 * @param kind 请求与尝试或交付之间的原生绑定
 * @param from 原生尝试或回执的原始序号
 * @param to 对应的请求序号
 */
function direct(kind: "executes" | "respondsTo", from: number, to: number): ILink {
	return { kind, from: { type: "fact", id: "f" + from }, to: { type: "fact", id: "f" + to }, confidence: "confirmed", basis: "nativeReference" };
}

/**
 * 还原一行原生记录及其事实，时间轴保留多个同时执行的真实跨度
 * @param line 对应一条原生 JSONL 记录
 * @param ref 宿主提供的解压位置与原始证据
 * @param relations 正在积累的本批确认关系
 */
function decode(line: ILogLine, ref: IEvidenceRefV2, relations: ILink[]): IEntityV2 {
	const { n, at, job, actor, history, phase } = line;
	const base = { id: "f" + n, at: { clock: "unix", ms: at }, evidence: [0] };
	const scope = { stream: actor, segment: ref.path, history };
	const row: IEntityV2 = { id: "e" + n, sequence: n, start: at, actor, type: "event", kind: "command", scope, evidence: [ref] };
	let fact: TFact;
	if (phase === "submit") {
		row.kind = "tool";
		row.label = { raw: "Run " + job };
		fact = { ...base, role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" },
			action: { kind: "command.run", input: line.command!, command: { raw: line.command! } } };
	} else if (phase === "reply") {
		row.kind = "tool.result";
		row.label = { raw: "Result " + job };
		fact = { ...base, role: "receipt", channel: "tool", stage: "completed", finalForRequest: true,
			result: { outcome: line.code ? "failed" : "success", output: line.output! } };
		relations.push(direct("respondsTo", n, n - 3));
	} else {
		// 两行独立证据归入同一执行，只有启动行声明所属请求
		const identity = { namespace: "sample.execution", scope: actor, value: job };
		row.label = { raw: "Command " + job };
		if (phase === "start") {
			fact = { ...base, identity, role: "execution", unit: "command", lifecycle: "started", start: base.at };
			relations.push(direct("executes", n, n - 1));
		} else {
			row.type = "span";
			row.start = line.started!;
			row.end = at;
			fact = { ...base, identity, role: "execution", unit: "command", lifecycle: "ended", end: base.at,
				result: { outcome: line.code ? "failed" : "success", exitCode: line.code! } };
		}
	}
	row.facts = [fact];
	return row;
}

/** 不依赖任何正式产品解析器的独立 API 2 来源 */
export default definePlugin({
	apiVersion: 2, id: "m3-stress", name: "M3 Stress", version: "1.0.0", provides: ["sample.execution"],
	source: {
		/** 将多个物理日志组合成单个逻辑入口 */
		async *discover() {
			yield { id: "stress", label: { raw: "M3 stress fixture" }, entries: [{ id: "timeline", resource: segments[0]! }] };
		},
		/**
		 * 通过实际读取服务解压和分批交付，末尾批次单独提交
		 * @param ctx 一次打开期间可用的只读能力
		 */
		async *open(ctx) {
			yield {
				actors: actors.map(id => ({ id, name: id, role: "agent" })),
				relations: actors.slice(1).map((id): ILink => ({
					kind: "delegates", from: { type: "fact", id: "f0" }, to: { type: "actor", id }, confidence: "confirmed", basis: "nativeReference",
				})),
			};
			let entities: IEntityV2[] = [];
			let relations: ILink[] = [];
			for (const name of segments) {
				for await (const { value, ref } of ctx.jsonl(name)) {
					ctx.signal.throwIfAborted();
					entities.push(decode(value, ref, relations));
					if (entities.length === 256) {
						yield { entities, relations };
						entities = [];
						relations = [];
					}
				}
			}
			if (entities.length) yield { entities, relations };
		},
	},
});
