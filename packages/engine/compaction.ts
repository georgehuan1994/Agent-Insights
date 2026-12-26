import type { IDecodedEntity } from "@agent-insights/sdk";
import type { IQueryDatabase } from "./snapshot-reader.js";
import { redactionMarker } from "./redact.js";

/** 一次压缩的正文状态与可独立读取的保留消息清单 */
export interface ICompactionInfo {
	/** 摘要的可读情况，正文沿用活动的 text 字段 */
	summaryState: "available" | "missing" | "masked" | "encrypted" | "ambiguous" | "partial";

	/** 可核对的保留项数量，未提供清单时省略 */
	retainedCount?: number;

	/** 日志声明了保留但不能唯一匹配的消息数量 */
	unresolved?: number;
}

/** 从压缩记录中核实的一条保留消息，不计作新发言 */
export interface IRetainedMessage {
	/** 日志记录的发言角色 */
	role: string;

	/** 经过遮盖的实际保留内容，不用原活动补全被截断的部分 */
	text?: string;

	/** 已确认的同一快照内的原活动标识 */
	entity?: string;

	/** 是否只保留了部分内容 */
	partial?: boolean;

	/** 内容是否经过遮盖 */
	masked?: boolean;
}

/** 同一次压缩中按记录顺序读取的保留消息 */
export interface IRetainedPage {
	/** 当前页可回放的消息 */
	items: IRetainedMessage[];

	/** 下一页首项在原清单中的下标，从零开始，读完时省略 */
	nextOffset?: number;
}

/**
 * 从已遮盖的压缩活动提取清单状态，缺少扩展属性时按正文识别
 * @param entity 当前活动，紧凑查询只包含短属性
 */
export function compactionInfo(entity: Pick<IDecodedEntity, "attributes" | "text">): ICompactionInfo {
	const { summaryState, retainedCount, retainedUnresolved } = entity.attributes ?? {};
	const state = summaryState === "encrypted" || summaryState === "ambiguous" || summaryState === "masked" ||
		summaryState === "partial" || summaryState === "missing" || summaryState === "available" ? summaryState :
		entity.text?.trim() ? "available" : "missing";
	return {
		summaryState: entity.text?.includes(redactionMarker) ? "masked" : state,
		retainedCount: typeof retainedCount === "number" && Number.isSafeInteger(retainedCount) && retainedCount >= 0 ? retainedCount : undefined,
		unresolved: typeof retainedUnresolved === "number" && Number.isSafeInteger(retainedUnresolved) && retainedUnresolved > 0 ? retainedUnresolved : undefined,
	};
}

/**
 * 按需读取明确列出的保留项，原活动链接另需确认关系、执行流和历史归属
 * @param db 当前快照的只读连接
 * @param id 压缩活动标识
 * @param offset 清单起始下标，从零开始
 */
export function retainedPage(db: IQueryDatabase, id: string, offset: number): IRetainedPage {
	const items: IRetainedMessage[] = [];
	if (!Number.isSafeInteger(offset) || offset < 0) return { items };

	// 只取已遮盖的消息条目，不把证据、原始历史或未识别的字段传给浏览器
	const limit = 20;
	const rows = db.prepare("SELECT m.key,m.value FROM activity a, json_each(a.full,'$.attributes.retainedMessages') m" +
		" WHERE a.id=? AND a.kind='compaction' AND m.type='object' AND typeof(m.key)='integer' AND m.key>=? LIMIT ?").all(id, offset, limit + 1);
	const original = db.prepare("SELECT b.id,json_extract(b.full,'$.text') AS text FROM activity a" +
		" JOIN edges e ON e.src=a.id JOIN activity b ON b.id=e.dst WHERE a.id=? AND b.id=? AND a.id<>b.id" +
		" AND json_extract(e.body,'$.kind')='retains' AND json_extract(e.body,'$.confidence')='confirmed'" +
		" AND json_extract(a.brief,'$.scope.stream') IS json_extract(b.brief,'$.scope.stream')" +
		" AND json_extract(a.brief,'$.scope.history') IS json_extract(b.brief,'$.scope.history')");
	for (const row of rows.slice(0, limit)) {
		const entry: Record<string, unknown> = JSON.parse(String(row.value));
		const linked = typeof entry.entity === "string" ? original.get(id, entry.entity) : undefined;

		// 片段、遮盖内容和无明确关联的记录一律不向原活动借用正文
		const partial = entry.partial === true;
		const masked = entry.masked === true;
		const text = typeof entry.text === "string" ? entry.text :
			!partial && !masked && typeof linked?.text === "string" ? linked.text : undefined;
		if (!text && !linked && !masked) continue;
		items.push({ role: typeof entry.role === "string" ? entry.role : "", text,
			entity: linked ? String(linked.id) : undefined, partial, masked: masked || !!text?.includes(redactionMarker) });
	}
	return { items, nextOffset: rows.length > limit ? Number(rows[limit]!.key) : undefined };
}
