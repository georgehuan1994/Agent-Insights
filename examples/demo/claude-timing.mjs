/**
 * 仅在主会话、边界标识和计时都可核对时扩展原活动，保留摘要、关系及完成时刻的计量
 * @param ctx 演示目录的只读访问服务
 * @param entry 已由正式 Claude 插件核对的入口
 * @param batch 正式插件返回的单个会话批次
 */
async function applyTiming(ctx, entry, batch) {
	const boundaries = batch.entities?.filter(row => row.kind === "compaction" && row.actor === entry.id &&
		row.scope?.stream === entry.id && row.attributes?.sourceType === "compact_boundary" &&
		row.attributes.compactionStage === "checkpoint");
	if (!boundaries?.length) return;

	// 计时文件独立于 Claude 原生日志，缺失或损坏时仍可回放原检查点
	const path = (await ctx.files.resolve(entry)) + ".timing.json";
	let timing;
	try {
		timing = await ctx.json(path);
	} catch {
		ctx.signal.throwIfAborted();
		return;
	}
	if (timing?.sessionId !== entry.id || timing.stream !== entry.id || typeof timing.boundaryUuid !== "string" || !timing.boundaryUuid) return;
	const matches = boundaries.filter(row => row.attributes.uuid === timing.boundaryUuid);
	if (matches.length !== 1) return;
	const [mark] = matches;
	const { start, end } = timing;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end || mark.start !== end ||
		mark.duration !== end - start) return;

	// 只改变时间跨度，原有证据的顺序及活动标识不变
	mark.evidence.push(ctx.evidence(path));
	Object.assign(mark, { type: "span", start, end });
	mark.attributes.compactionStage = "interval";
}

/**
 * 在演示安装中复用正式插件的身份、发现、解码及计量
 * @param plugin 随 CLI 一同发行的 Claude 插件
 */
export function withDemoTiming(plugin) {
	return {
		...plugin,
		source: {
			...plugin.source,
			/**
			 * 在提交批次给索引之前核对演示时钟
			 * @param ctx 演示工作区读取服务
			 * @param entry 选中的 Claude 会话
			 */
			async *open(ctx, entry) {
				for await (const batch of plugin.source.open(ctx, entry)) {
					await applyTiming(ctx, entry, batch);
					yield batch;
				}
			}
		}
	};
}
