import { useEffect, useState } from "react";
import type { IDecodedEntity } from "@agent-insights/sdk";
import type { ICompactionInfo, IRetainedMessage, IRetainedPage } from "../../packages/engine/compaction.ts";
import { number, tr } from "./i18n.ts";
import { w, type TKey } from "./messages.ts";
import { api, select } from "./model.ts";
import { CopyButton, duration, elapsed, Summary, time } from "./display.tsx";
import { ArrowRight } from "./icons.ts";
import { compactionReadings } from "./compaction-readings.ts";

// 这些字段在专用视图中按来源语义呈现，不在通用属性中重复列出
export const compactionFields = new Set([
	"compactionStage", "contextBefore", "contextAfter", "contextBeforeQuality", "contextAfterQuality",
	"summaryState", "retainedCount", "retainedUnresolved", "retainedMessages", "trigger", "preview", "masked",
	"before", "after", "contextLengthBefore"
]);

const notices: Record<Exclude<ICompactionInfo["summaryState"], "available">, TKey> = {
	missing: "compactionMissing", encrypted: "compactionEncrypted", ambiguous: "compactionAmbiguous",
	partial: "compactionPartial", masked: "compactionMasked"
};

const roles = new Map<string, TKey>([
	["user", "user"], ["assistant", "assistant"], ["tool", "tool"], ["system", "compactionSystem"], ["developer", "compactionDeveloper"]
]);

/**
 * 只把明确的生命周期事件标为起止时间，检查点和单独的耗时不反推起点
 * @param entity 当前压缩活动
 */
function compactionTiming(entity: IDecodedEntity) {
	const stage = entity.attributes?.compactionStage;
	const { start, end, clock } = entity;
	const interval = stage === "interval" && start !== undefined && end !== undefined && end >= start;
	const times: string[] = [];
	if (interval || stage === "started") {
		if (start !== undefined) times.push(w("start") + " " + time(entity));
		if (!interval) times.push(w("compactionEndMissing"));
	}
	if (interval || stage === "completed") {
		if (!interval) times.push(w("compactionStartMissing"));
		if ((end ?? start) !== undefined) times.push(w("tokenEnd") + " " + time({ clock, start: end ?? start }));
	} else if (stage !== "started" && start !== undefined) times.push(w("recordedAt") + " " + time(entity));

	const length = elapsed(entity);
	if (length !== undefined) times.push(w("duration") + " " + duration(length));
	return times.join(" · ");
}

/**
 * 展示一条保留内容及可追溯的原活动，不把片段扩展成全文
 * @param props 已核验的保留消息
 */
function RetainedMessage({ item }: {
	/** 含角色及受保护文本的单条记录 */
	item: IRetainedMessage;
}) {
	const { entity, role, text } = item;
	const label = roles.get(role);
	return <section className="retained-message">
		<div className="row">
			<strong>{label ? w(label) : role || w("message")}</strong>
			{item.partial && <small>{w("compactionFragment")}</small>}
			{item.masked && <small>{w("redacted")}</small>}
			<i/>
			{entity && <button onClick={() => select(entity, true, { view: "events", panel: "details" })}>
				{w("compactionOriginal")}<ArrowRight/>
			</button>}
			{text && <CopyButton text={text}/>}
		</div>
		{text ? <pre>{text}</pre> : !item.masked && <p className="note">{w("notRecorded")}</p>}
	</section>;
}

/**
 * 按本次展开的快照和活动分页加载保留消息，关闭或切换活动时取消在途读取
 * @param props 已确认的活动和清单大小
 */
function RetainedMessages({ snapshot, entity, count }: {
	/** 不可变的会话快照 */
	snapshot: string;

	/** 压缩活动标识 */
	entity: string;

	/** 可核实的保留消息总数 */
	count: number;
}) {
	const [open, setOpen] = useState(false);
	const [page, setPage] = useState<IRetainedPage>();
	const [offset, setOffset] = useState(0);
	const [error, setError] = useState<string>();

	// 已显示的页在本次活动内复用，重试只补读失败的那一页
	const loaded = !!page && page.nextOffset !== offset;
	useEffect(() => {
		if (!open || loaded || error) return;
		const controller = new AbortController();
		void api<IRetainedPage>("inspect", { snapshot, entity, retainedOffset: String(offset) }, controller.signal).then(result => {
			if (!controller.signal.aborted) setPage(previous => ({
				items: [...(previous?.items ?? []), ...result.items], nextOffset: result.nextOffset
			}));
		}).catch((failure: Error) => {
			if (!controller.signal.aborted) setError(failure.message);
		});
		return () => controller.abort();
	}, [snapshot, entity, open, loaded, offset, error]);

	return <details className="retained-list" onToggle={event => setOpen(event.currentTarget.open)}>
		<Summary>{w("compactionRetained")}<small>{number(count)}</small></Summary>
		{page?.items.map((item, index) => <RetainedMessage key={index} item={item}/>)}
		{!loaded && !error && <p role="status" className="note">{w("loading")}</p>}
		{error && <p role="alert" className="note">{error}
			<button onClick={() => setError(undefined)}>{w("compactionRetry")}</button>
		</p>}
		{loaded && page.nextOffset !== undefined &&
			<button className="load-full" onClick={() => setOffset(page.nextOffset!)}>{w("showMoreMessages")}</button>}
		{loaded && !page.items.length && page.nextOffset === undefined && <p className="note">{w("compactionUnresolved")}</p>}
	</details>;
}

/**
 * 在活动检查器中展示压缩的实测变化、摘要原文和独立的保留消息入口
 * @param props 当前快照和按需读取的活动详情
 */
export function CompactionDetails({ snapshot, entity, info, actor }: {
	/** 按需读取消息所用的快照 */
	snapshot: string;

	/** 含已遮盖摘要的压缩活动 */
	entity: IDecodedEntity;

	/** 摘要可见性和保留条数 */
	info: ICompactionInfo;

	/** 已本地化的参与者名称，未确认归属时省略 */
	actor?: string;
}) {
	const { summaryState, retainedCount, unresolved } = info;
	const { values, released, note, response } = compactionReadings(entity);
	const timing = compactionTiming(entity);
	const trigger = entity.attributes?.trigger;
	const reason = trigger === "manual" ? w("compactionManual") : trigger === "auto" ? w("compactionAuto") : trigger;
	const text = entity.text;
	return <section className="compaction-details">
		<div className="compaction-facts">
			{values && <div className="compaction-change"><strong>{values} Token</strong>{released && <span>{released}</span>}</div>}
			{response && <div>{response} Token</div>}
			{note && <div>{note}</div>}
			{(actor || timing) && <div>{[actor, timing].filter(Boolean).join(" · ")}</div>}
			{typeof reason === "string" && reason && <div>{w("compactionTrigger")} · {reason}</div>}
		</div>
		<details className="block compaction-summary" open>
			<Summary>{w("compactionSummary")}<i/>{text && <CopyButton text={text} label={w("compactionCopy")}/>}</Summary>
			{summaryState !== "available" && <p className="note">{w(summaryState === "masked" && text ? "partlyRedacted" : notices[summaryState])}</p>}
			{text && <pre>{text}</pre>}
		</details>
		{retainedCount ? <RetainedMessages snapshot={snapshot} entity={entity.id} count={retainedCount}/> :
			!unresolved && <p className="note">{w(retainedCount === 0 ? "compactionEmpty" : "compactionNoList")}</p>}
		{!!unresolved && <p className="note">{tr("web.compactionUnknownCount", "另有 {count} 条记录无法核实", "{count} entries could not be verified", { count: number(unresolved) })}</p>}
	</section>;
}
