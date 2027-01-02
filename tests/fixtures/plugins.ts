import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { definePlugin, type IPluginContext, type ITraceBatch, type TFact } from "@agent-insights/sdk";

// 每个导出均可独立打包，模块不引用宿主内部类型或任一产品的解析代码
const base = { apiVersion: 2, name: "Fixture", version: "1.0.0" } as const;
const scope = { stream: "demo", segment: "first", history: "current" } as const;
const identity = { namespace: "fixture.call", scope: "private-scope", value: "private-native-id" };

/** 提供一个固定入口，便于独立检查各类来源的打开逻辑 */
async function* discover() {
	yield { id: "session", label: { raw: "Fixture" }, entries: [{ id: "log", resource: "events.jsonl" }] };
}

/** 仅通过命名根和消息构造器读取发言 */
export const messages = definePlugin({
	...base, id: "messages",
	messages: { logs: { defaultMessage: "Messages", args: {}, context: "Log access" } },
	roots: [
		{ id: "history", required: true, purpose: { key: "logs" } },
		{ id: "archive", required: false, purpose: { key: "logs" } },
	],
	source: {
		/**
		 * 只暴露已授权的历史目录
		 * @param ctx 本次发现的只读上下文
		 */
		async *discover(ctx) {
			const history = ctx.root("history")!;
			for await (const file of history.files.glob("*.jsonl")) yield history.session.fromFile(file);
		},
		/**
		 * 读取带证据的发言，原始正文保持原文
		 * @param ctx 命名根访问上下文
		 * @param entry 宿主从目录中选取的文件
		 */
		async *open(ctx, entry) {
			const history = ctx.root(entry.root!)!;
			const key = await history.files.resolve(entry);
			for await (const row of history.jsonl(key)) {
				yield ctx.events.message({ role: "assistant", stage: "progress", evidence: row.ref, text: String(row.value.text) });
			}
		},
	},
});

/** 等旧版本已被替换之后才提交结果的独立分析器 */
export const delayed = definePlugin({
	...base, id: "delayed",
	messages: { finished: { context: "Snapshot", defaultMessage: "Finished", args: {} } },
	/**
	 * 通过临时文件控制提交顺序，不依靠外部加载速度
	 * @param view 当前分析任务绑定的版本
	 * @param signal 宿主工作区关闭时停止等待
	 */
	async *analyze(view, signal) {
		writeFileSync(new URL("./started", import.meta.url), view.id);
		while (!existsSync(new URL("./release", import.meta.url))) await wait(10, undefined, { signal });
		yield { diagnostics: [{ code: "plugin.delayed.finished", message: { key: "finished" } }] };
	},
});

/**
 * 将工具调用和执行放在同一条记录中，分片模式下把第二份回执放在后续记录
 * @param ctx 只读来源
 * @param split 是否提供两条不同物理记录中的回执
 */
async function* events(ctx: IPluginContext, split: boolean): AsyncIterable<ITraceBatch> {
	const from = (id: string) => ({ type: "fact", id } as const);
	const response = { channel: "tool", coverage: "observable" } as const;
	const common = { confidence: "confirmed", basis: "nativeReference", to: from("call") } as const;
	const request: TFact = { id: "call", role: "invocation", mode: "submit", response, identity, evidence: [0] };
	const execution: TFact = { id: "job", role: "execution", unit: "command", lifecycle: "ended", evidence: [0],
		result: { outcome: "success", exitCode: 0 } };

	// 先交关系，再交端点，原生引用和显式关系保留各自的来源
	yield { actors: [{ id: "host", name: "Host", role: "system" }], relations: [
		{ ...common, kind: "executes", from: from("job") },
		{ ...common, kind: "respondsTo", from: from("done") },
	], references: [{
		kind: "executes", from: from("job"), targetRole: "invocation", key: identity, confidence: "confirmed", basis: "nativeReference",
	}] };
	for await (const { ref } of ctx.jsonl("events.jsonl")) {
		const first = ref.line === 1;
		const final = !split || !first;
		const receipt: TFact = { id: final ? "done" : "part", role: "receipt", channel: "tool", evidence: [0],
			stage: final ? "completed" : "partial", finalForRequest: final, part: first ? 0 : 1 };
		yield { entities: [{
			id: first ? "start" : "end", type: "event", kind: "sample", actor: "host", sequence: ref.line!, scope, evidence: [ref],
			facts: first ? [request, execution, receipt] : [receipt],
		}] };
		if (final) break;
		yield { relations: [{ ...common, kind: "respondsTo", from: from("part") }] };
	}
}

/** 单个实体内带有执行结果的插件 */
export const inline = definePlugin({
	...base, id: "inline", provides: [identity.namespace], source: { discover, open: ctx => events(ctx, false) },
});

/** 同一请求收到分段回执的插件 */
export const segmented = definePlugin({
	...base, id: "segmented", provides: [identity.namespace], source: { discover, open: ctx => events(ctx, true) },
});

/** 独立分析插件仅读取已发布页，并交回单独命名的读数 */
export const analyzer = definePlugin({
	...base, id: "analyzer",
	/**
	 * 修改本地页副本后重新读取原文，证明各页相互隔离
	 * @param view 绑定当前版本的只读快照
	 * @param signal 任务的取消信号
	 */
	async *analyze(view, signal) {
		signal.throwIfAborted();
		const [row] = await view.page("entities", 0, 1);
		if (!row) return;
		const id = row.id;
		row.id = "changed";
		const [original] = await view.page("entities", 0, 1);
		if (original?.id !== id) throw new Error("Unstable page");
		yield { measurements: [{
			id: "count", subject: id, metric: "plugin.analyzer.facts", unit: "fact", value: (await view.page("facts", 0, 20)).length,
			mode: "gauge", scope: view.id, evidence: original.evidence,
		}] };
	},
});

/** 分析器先交付合法空批，再尝试更换证据位置 */
export const forged = definePlugin({
	...base, id: "forged",
	messages: { warning: { context: "Diagnostic", defaultMessage: "Invalid", args: {} } },
	/**
	 * 伪造一条不属于当前版本的证据
	 * @param view 来源提供的脱敏快照
	 */
	async *analyze(view) {
		yield {};
		const [row] = await view.page("entities", 0, 1);
		yield { diagnostics: [{ code: "plugin.forged.warning", message: { key: "warning" },
			evidence: [{ ...row!.evidence[0]!, resourceVersion: "wrong" }] }] };
	},
});

/** 测试异常和主动取消，标记仅写在临时插件目录 */
export const broken = definePlugin({
	...base, id: "broken",
	source: {
		discover,
		/**
		 * 在已经交付一批数据后触发不同失败路径
		 * @param ctx 由父进程控制取消的解析任务
		 * @param entry 入口 ID 指定合成故障类型
		 */
		async *open(ctx, entry) {
			const entity = { id: "one", type: "event", kind: "sample", sequence: 0, scope } as const;
			const first: ITraceBatch = { entities: [{ ...entity, evidence: [] }] };
			yield first;
			if (entry.id === "duplicate") yield first;
			if (entry.id === "path") await ctx.files.text("../outside");
			if (entry.id === "dangling") yield { relations: [{
				kind: "contains", from: { type: "entity", id: "one" }, to: { type: "entity", id: "missing" },
				confidence: "confirmed", basis: "nativeReference",
			}] };
			if (entry.id === "cancel" || entry.id === "hang") {
				writeFileSync(new URL("./ready", import.meta.url), "");
				await new Promise<void>(resolve => {
					if (entry.id === "cancel") ctx.signal.addEventListener("abort", () => {
						writeFileSync(new URL("./cancelled", import.meta.url), "");
						resolve();
					}, { once: true });
				});
			}
		},
	},
});

/** 直接交付暂存过的原始活动，覆盖宿主绑定长字段的临界长度 */
export const staged = definePlugin({
	...base, id: "staged",
	source: {
		discover,

		/**
		 * 在同一批里保存刚好达到阈值的正文以及嵌套的长字段
		 * @param ctx 正式解析任务的可选暂存服务
		 */
		async *open(ctx) {
			const entities = [2047, 2048, 2049, 65536].map((size, sequence) => {
				const text = "文".repeat(size);
				const row = { id: "row-" + sequence, type: "event" as const, kind: "record", sequence, scope,
					text, attributes: { detail: text }, evidence: [] };
				ctx.stage?.(row);
				return row;
			});
			yield { entities };
		},
	},
});
