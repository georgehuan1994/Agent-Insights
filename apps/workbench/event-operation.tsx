import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { ActivityBody, activityHeading } from "./activity-summary.tsx";
import { ActivityCaption } from "./chat.tsx";
import { activityLabel, activityParts, messageRole, type IConversation } from "./conversation.ts";
import { duration, elapsed, group, Status, time } from "./display.tsx";
import { eventExcerpt, hasEventBody } from "./event-search.ts";
import { CaretDown, CaretRight, Check, groups } from "./icons.ts";
import { tr } from "./i18n.ts";
import { w } from "./messages.ts";
import { receiptText } from "./receipt-text.ts";
import { MatchExcerpt } from "./search.tsx";

/** 操作清单中一行的原始活动、命中位置和展开状态 */
interface IOperationProps {
	/** 调用或独立活动 */
	row: IRow;

	/** 唯一配对且位于当前范围内的回执 */
	result?: IRow;

	/** 用于区分主线和子代理的消息索引 */
	chat: IConversation;

	/** 选中的原始活动标识 */
	selected: string;

	/** 搜索命中，两端的匹配字段需要分别展示 */
	matches?: ReadonlyMap<string, IRowMatch>;

	/** 是否显示请求和回执的原始时刻 */
	open: boolean;

	/** 是否就地展示命令全文 */
	expanded: boolean;

	/** 切换两端的原始记录 */
	toggle: () => void;

	/** 仅切换命令全文 */
	toggleCommand: () => void;

	/** 以原始活动标识同步详情和时间轴 */
	choose: (id: string) => void;
}

/**
 * 对齐开始时间、操作对象、回执摘要和耗时，异常原因跨列显示
 * @param props 当前活动与原始记录的选择和展开操作
 */
export function EventOperation({ row, result, chat, selected, matches, open, expanded, toggle, toggleCommand, choose }: IOperationProps) {
	const heading = activityHeading(row);
	const match = matches?.get(row.id);
	const response = result && matches?.get(result.id);
	const role = messageRole(row);
	const returned = result?.id === selected;
	const clock = time(row);
	const length = elapsed(row);
	const receipt = result && activityParts(result, chat);
	const preview = receipt?.preview || receipt?.protection;
	const code = (result ?? row).attributes?.exitCode;
	const exit = typeof code === "number" ? tr("web.commandExit", "退出码 {code}", "Exit {code}", { code }) : undefined;

	// 正常回执只显示插件确认的一项结果，原始输出和其余读数留在展开区，失败原因始终可见
	const outcome = result?.outcome ?? row.outcome;
	const failed = outcome === "failed" || outcome === "denied";
	const brief = result && receiptText(result, "primary");
	const reason = failed && (preview || exit || (typeof row.attributes?.error === "string" && row.attributes.error));
	const status = brief && (!outcome || outcome === "success" || outcome === "unknown") ?
		<span className="truncate">{brief}</span> :
		outcome === "success" ? <Check aria-label={w("success")}/> :
		outcome ? <Status value={outcome}/> : result ? w("result") : null;

	/**
	 * 将选中端切换到对应的原始活动，保持命令预览和两端明细的开合
	 * @param record 对应请求或回执的活动
	 */
	function evidence(record: IRow) {
		const request = record === row;
		return <button aria-current={record.id === selected} onClick={e => {e.stopPropagation(); choose(record.id);}}>
			<span className="mono">{time(record)}</span>
			<span className="mono">#{record.sequence}</span>
			<b>{request ? w("requestEvent") : w("returnEvent")}</b>
			<span>{request ? row.title : [preview, exit].filter(Boolean).join(" · ") || activityLabel(record, chat)}</span>
		</button>;
	}

	return <>
		<time className="mono" title={clock}>{clock.replace(/\.\d{3}$/, "")}</time>
		<div className="event-name" data-role={role} title={activityLabel(row, chat)}>
			{result ? <button className="fold" aria-expanded={open} aria-label={open ? w("collapse") : w("expand")}
				onDoubleClick={e => e.stopPropagation()} onClick={e => {e.stopPropagation(); toggle();}}>
				{open ? <CaretDown/> : <CaretRight/>}
			</button> : <span className="event-icon">{groups[group(row)]![1]}</span>}
			<ActivityCaption row={row} chat={chat} heading={heading} compact/>
		</div>
		{result ? <button className="operation-result" data-result={result.id} aria-current={returned} title={activityLabel(result, chat)}
			aria-label={outcome === "success" && !brief ? w("result") + " · " + w("success") : undefined}
			onDoubleClick={e => e.stopPropagation()} onClick={e => {e.stopPropagation(); choose(result.id);}}>{status}</button> :
			status && <div className="operation-status">{status}</div>}
		{length !== undefined && <span className="mono" data-column="duration">{duration(length)}</span>}
		{hasEventBody(row) && <div className="event-body">
			<ActivityBody row={row} match={match} expanded={expanded} onToggle={toggleCommand}/>
		</div>}
		{reason && <div className="event-reason">{reason}</div>}
		{match && <MatchExcerpt match={eventExcerpt(row, match)}/>}
		{response && <MatchExcerpt match={match && response.field === "receipt" ? eventExcerpt(row, response) : response}/>}
		{open && result && <div className="event-evidence" onDoubleClick={e => e.stopPropagation()}>{evidence(row)}{evidence(result)}</div>}
	</>;
}
