import { definePlugin, type ILink, type TFact } from "@agent-insights/sdk";
import { segmented } from "../m1/plugins.js";

// 前 1001 行为请求及同一载体内的两次尝试，后 1001 行为对应回执，强制跨越原始行分页
export default definePlugin({
	...segmented,
	source: {
		discover: segmented.source!.discover,
		/**
		 * 在每个提交中内联先失败后成功的尝试，主请求只依据后半段的成功回执判定
		 * @param ctx 当前读取上下文
		 * @param entry 由合成插件发现的入口
		 */
		async *open(ctx, entry) {
			for await (const { ref } of ctx.jsonl(entry.resource!)) {
				const sequence = ref.line!;
				const n = (sequence - 1) % 1001;
				const receipt = sequence > 1001;
				const call = "request-" + n;
				const facts: TFact[] = receipt ? [{
					id: "receipt-" + n, role: "receipt", stage: "completed", channel: "tool", finalForRequest: true,
					evidence: [0], result: { outcome: "success", output: "answer-" + n },
				}] : [{
					id: call, role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" },
					action: { kind: "command.run", input: "batch-" + n }, evidence: [0],
				}];
				const relations: ILink[] = [];
				if (!receipt) for (const index of [0, 1]) facts.push({
					id: "attempt-" + n + "-" + index, role: "execution", unit: "command", lifecycle: "ended",
					start: { clock: "unix", ms: sequence * 100 + index * 5 }, end: { clock: "unix", ms: sequence * 100 + index * 5 + 2 },
					action: { kind: "command.run", input: index ? "second" : "first" },
					evidence: [0], result: { outcome: index ? "success" : "failed" },
				});

				// 执行和请求共享证据下标，必须按端点选择，不能只保存原始行号
				for (const item of facts) if (item.role !== "invocation") relations.push({
					from: { type: "fact", id: item.id }, to: { type: "fact", id: call }, confidence: "confirmed",
					kind: receipt ? "respondsTo" : "executes", basis: "nativeReference",
				});
				yield { entities: [{
					id: (receipt ? "end-" : "start-") + n, sequence, type: "event", kind: receipt ? "tool.result" : "tool",
					label: { raw: "batch-" + n }, scope: { stream: "demo", segment: "first", history: "current" },
					start: sequence * 100, facts, evidence: [ref],
				}], relations };
			}
		},
	},
});
