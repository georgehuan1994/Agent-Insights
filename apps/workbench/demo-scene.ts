import type { IRow, ISessionRow } from "../../packages/engine/protocol.ts";
import type { IScene } from "./static/protocol.ts";

/**
 * 在合成目录中选取 Renderer 的 Claude Code 主会话，排除同名的 UED 宿主观察
 * @param session 本机演示或静态导出的目录项
 */
export function isTaaDemo(session: ISessionRow) {
	return session.plugin === "claude" && session.workspace === "/workspace/Renderer" && !session.diagnostic;
}

/**
 * 用着色器读取请求定位诊断轮，从该轮提问展示到下一轮获准修复后的终答
 * @param rows 按原始序号排列的完整合成会话，含附在主线之后的子代理
 * @returns 本机演示与静态站点共用的读取活动和时间窗，锚点不唯一时退回全局
 */
export function taaExcerpt(rows: readonly IRow[]): Required<Omit<IScene, "entry">> | undefined {
	// 依靠已配对的回执确认实际读取范围，避免把前史中的其他文件或工具回执当作起点
	const receipts = rows.filter(row => row.attributes?.readPath === "/workspace/Renderer/src/TAAHistory.hlsli" &&
		row.attributes.readStartLine === 1 && row.attributes.readLineCount === 12);
	const operation = receipts[0]?.endpoints?.find(point => point.role === "receipt")?.operation;
	if (receipts.length !== 1 || !operation) return;
	const reads = rows.filter(row => row.endpoints?.some(point => point.operation === operation &&
		point.role === "invocation" && point.action === "file.read" && point.outcome === "success"));
	const read = reads[0];
	if (reads.length !== 1 || !read?.actor || !read.scope?.turn) return;

	// 只按同一主助手的轮次归属找到两端，压缩摘要与子代理终答都不参与定位
	const main = rows.filter(row => row.actor === read.actor && row.message && (row.clock ?? "unix") === "unix");
	const prompts = main.filter(row => row.message?.stage === "input");
	const diagnosis = prompts.at(-2), approval = prompts.at(-1);
	if (diagnosis?.scope?.turn !== read.scope.turn || !approval?.scope?.turn) return;
	const answer = main.findLast(row => row.scope?.turn === approval.scope?.turn && row.message?.stage === "turnEnd");
	const start = diagnosis.start, end = answer?.start;
	if (start === undefined || end === undefined || start >= end) return;
	return { entity: read.id, window: [start, end] };
}
