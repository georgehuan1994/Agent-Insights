import { definePlugin } from "@agent-insights/sdk";
import { segmented } from "../m1/plugins.js";

// 在同一条记录内提交请求、执行和中间回执，仅事实带时点，以便检查时间轴是否借用了载体位置
export default definePlugin({
	...segmented,
	source: {
		discover: segmented.source!.discover,
		/**
		 * 按角色赋予不同坐标，主响应跨度 100 毫秒，实际执行 60 毫秒
		 * @param ctx 宿主只读资源服务
		 * @param entry 两条合成记录所在入口
		 */
		async *open(ctx, entry) {
			for await (const batch of segmented.source!.open(ctx, entry)) {
				for (const row of batch.entities ?? []) for (const fact of row.facts ?? []) {
					if (fact.role === "receipt") fact.at = { clock: "unix", ms: fact.finalForRequest ? 110 : 50 };
					if (fact.role === "invocation" || fact.role === "execution") fact.action = { kind: "command.run" };
					if (fact.role === "invocation") fact.at = { clock: "unix", ms: 10 };
					if (fact.role === "execution") {
						fact.start = { clock: "unix", ms: 20 };
						fact.end = { clock: "unix", ms: 80 };
					}
				}
				yield batch;
			}
		},
	},
});
