import { workbenchQuery } from "../../../packages/engine/workbench-query.js";
import { DemoReader } from "./reader.js";
import type { IQueryReply, IQueryRequest } from "./protocol.js";

// 同一入口的活动和概览并发请求共用一次下载和一次 SQLite 初始化
let loading: Promise<DemoReader> | undefined;
const pending = new Map<number, AbortController>();

/**
 * 核对下载结果与当前清单一致，拒绝错误页面和过期的数据库
 * @param request 发起本次加载的查询，包含由清单确定的文件位置与摘要
 */
async function load(request: IQueryRequest) {
	const response = await fetch(request.url);
	if (!response.ok) throw new Error("demoLoadFailed");
	const data = await response.arrayBuffer();
	const hash = await crypto.subtle.digest("SHA-256", data);
	const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
	if (digest !== request.digest) throw new Error("demoUpdated");
	return DemoReader.open(new Uint8Array(data));
}

/**
 * 仅接收工作台的只读请求，查询条件作为参数绑定
 * @param request 调用方的查询名及参数
 * @param signal 由同一请求序号的取消消息触发
 */
async function query(request: IQueryRequest, signal: AbortSignal) {
	loading ??= load(request).catch(error => {
		loading = undefined;
		throw error;
	});
	const reader = await loading;
	signal.throwIfAborted();
	const { params } = request;
	switch (request.endpoint) {
		case "summary": return reader.summary(params.compact === "1");
		case "timeline": case "events": case "statistics": {
			const { visibleRows, ...query } = params;
			return workbenchQuery(reader, request.endpoint, new URLSearchParams(query), signal, request.count,
				visibleRows ? JSON.parse(visibleRows) : undefined);
		}
		case "inspect": {
			const id = params.entity ?? "";
			if (params.retainedOffset !== undefined) return reader.retained(id, Number(params.retainedOffset));
			return reader.inspect(id, params.side === "before", params.compact === "1");
		}
		case "revision": return reader.revision(params.id ?? "");
		default: throw new Error("demoUnsupported");
	}
}

globalThis.onmessage = async ({ data }: MessageEvent<IQueryRequest | number>) => {
	// 只发送序号表示取消，避免一项搜索中止同一入口的其他查询
	if (typeof data === "number") {
		pending.get(data)?.abort();
		return;
	}
	const { id } = data;
	const controller = new AbortController();
	pending.set(id, controller);
	const reply: IQueryReply = { id };
	try {
		reply.result = await query(data, controller.signal);
		if (reply.result === undefined) reply.error = "demoNotFound";
	} catch (cause) {
		// Worker 只传递可识别的稳定原因码，主界面在当前地区下生成文案
		const code = cause instanceof Error ? cause.message : undefined;
		reply.error = code === "demoLoadFailed" || code === "demoUpdated" || code === "demoUnsupported" ? code : "demoQueryFailed";
	} finally {
		pending.delete(id);
		if (!controller.signal.aborted) postMessage(reply);
	}
};
