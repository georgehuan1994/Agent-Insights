import { writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { definePlugin } from "@agent-insights/sdk";

/** 只在隔离的 Worker 中执行，所有文件均由测试在独立临时目录生成 */
export default definePlugin({
	apiVersion: 2, id: "faults", name: "Faults", version: "1.0.0",
	source: {
		/** 提供单个只读合成会话，测试按入口 ID 选择故障 */
		async *discover() {
			yield { id: "demo", label: { raw: "Demo" }, entries: [{ id: "normal" }] };
		},

		/**
		 * 在交付一条长记录、确实产生暂存数据后触发测试指定的故障
		 * @param ctx 当前 Worker 的受限读服务
		 * @param entry 测试指定的故障类型
		 */
		async *open(ctx, entry) {
			const key = entry.id === "corrupt" ? "corrupt.jsonl" : "events.jsonl";
			for await (const { ref, value } of ctx.jsonl(key)) {
				yield { entities: [{
					type: "event", id: "record", kind: "sample", sequence: 0, text: value.text, evidence: [ref],
					scope: { stream: "main", segment: "first", history: "current" },
					facts: [{
						id: "call", role: "invocation", evidence: [0], mode: "submit", response: { channel: "tool", coverage: "unknown" },
					}],
				}] };
			}

			switch (entry.id) {
				case "unstable": {
					// 模拟写入端在两次校验前都覆盖文件，用不同长度排除文件系统时间精度的影响
					const path = new URL("./input/events.jsonl", import.meta.url);
					const line = await ctx.files.text(key);
					writeFileSync(path, JSON.stringify({ text: "changed-" + "x".repeat(line.length) }) + "\n");
					break;
				}
				case "unknown":
					throw new Error("synthetic-secret " + import.meta.url);
				case "exit":
					// 单独的非零退出码不足以把错误归类为内存耗尽
					process.exit(134);
					break;
				case "timeout":
					await wait(30_000);
					break;
				case "memory": {
					// 限定在低堆预算的子进程与一次性文件夹内，以真实 V8 诊断验证分类
					process.chdir(fileURLToPath(new URL(".", import.meta.url)));
					const pages: number[][] = [];
					for (let i = 0; i < 128; i++) pages.push(new Array<number>(131072).fill(i));
					throw new Error("unexpected allocation " + pages.length);
				}
			}
		},
	},
});
