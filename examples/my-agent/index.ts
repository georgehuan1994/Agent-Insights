import { definePlugin, type IEntity, type ITraceBatch } from "@agent-insights/sdk";

export default definePlugin({
	id: "my-agent", name: "My Agent", version: "0.1.0", apiVersion: 1,
	// 按插件作用域发布展示标签，用户消息和命令输出仍来自原始日志
	translations: {
		stage: { zh: "阶段", en: "Stage" },
		taskStage: { zh: "任务阶段", en: "Task stage" },
		tests: { zh: "测试命令", en: "Test commands" },
		outputTokens: { zh: "输出 Token", en: "Output tokens" },
		assistant: { zh: "助手", en: "Assistant" },
		user: { zh: "用户", en: "User" },
		engineer: { zh: "工程助手", en: "Engineering assistant" },
		reviewer: { zh: "代码审查", en: "Code review" },
	},
	contributes: {
		fields: [{ id: "stage", type: "string", title: "阶段", searchable: true, sortable: true }],
		columns: [{ id: "stage", field: "stage", title: "阶段" }],
		inspectors: [{ id: "details", type: "properties", title: "任务阶段", fields: ["stage"] }],
		tracks: [{ id: "tests", type: "span", kind: "command", title: "测试命令", titleMessage: { key: "tests" } }],
		metrics: [{ id: "tokens.output", title: "输出 Token", mode: "delta", unit: "token", aggregation: "sum" }],
	},
	source: {
		/** 枚举演示日志，每个文件构成一个独立的入口
		 * @param ctx 只读文件服务
		 */
		async *discover(ctx) {
			for await (const file of ctx.files.glob("*.log")) {
				yield { ...ctx.session.fromFile(file), title: "修复空购物车的结算逻辑", workspace: "storefront", client: "My Agent CLI" };
			}
		},

		/** 按事件 ID 构造执行关系，允许子项先于父项出现
		 * @param ctx 解析服务
		 * @param entry 用户选择的文件
		 */
		async *open(ctx, entry) {
			const path = await ctx.files.resolve(entry);
			yield { actors: [{ id: "main", name: "工程助手" }, { id: "review", name: "代码审查", role: "subagent" }] };
			for await (const { value, ref } of ctx.jsonl(path)) {
				const { id, title, text, actor, kind, time, duration, outcome, parent, stage, file, model } = value;
				const start = 1767348000000 + time;
				const item: IEntity = {
					id, title, text, kind, type: duration == null ? "event" : "span",
					start, end: duration == null ? undefined : start + duration, duration,
					actor: actor ?? "main", sequence: ref.line!, outcome, attributes: { stage, path: file, model }, evidence: [ref],
				};
				const batch: ITraceBatch = { entities: [item] };
				if (parent) batch.relations = [{ from: parent, to: id, kind: "contains", confidence: "confirmed" }];
				if (file) {
					batch.artifacts = [{ id: file, path: file }];
					batch.revisions = [{ id: id + "-revision", artifact: file, entity: id, before: value.before, after: value.after, active: true, evidence: [ref] }];
				}
				if (value.tokens) batch.measurements = [{
					subject: id, metric: "tokens.output", scope: path, unit: "token", mode: "delta", value: value.tokens, evidence: [ref],
				}];
				yield batch;
			}
		},
	},
});
