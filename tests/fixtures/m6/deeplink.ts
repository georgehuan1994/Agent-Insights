import { definePlugin } from "@agent-insights/sdk";
import { segmented } from "../m1/plugins.js";

// 把共享证据的请求、尝试和回执置于继承历史最后一页，当前分支只有一条无关记录
export default definePlugin({
	...segmented,
	source: {
		discover: segmented.source!.discover,
		/**
		 * 前两行沿用分片回执样本，后续行在逻辑时序上排在请求之前
		 * @param ctx 只读合成记录
		 * @param entry 固定的分段会话入口
		 */
		async *open(ctx, entry) {
			for await (const batch of segmented.source!.open(ctx, entry)) {
				for (const row of batch.entities ?? []) {
					row.scope = { ...row.scope, history: "inherited" };
					row.sequence += 3000;
				}
				yield batch;
			}
			for await (const { ref } of ctx.jsonl("events.jsonl")) {
				const sequence = ref.line!;
				if (sequence <= 2) continue;
				yield { entities: [{
					id: "context-" + sequence, sequence, type: "event", kind: "sample", evidence: [ref],
					scope: { stream: "demo", segment: sequence === 3 ? "other" : "first", history: sequence === 3 ? "current" : "inherited" },
				}] };
			}
		},
	},
});
