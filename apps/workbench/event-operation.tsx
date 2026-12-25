import type { IRowMatch } from "../../packages/engine/protocol.ts";
import { ActivityBody, activityHeading } from "./activity-summary.tsx";
import { ActivityCaption } from "./chat.tsx";
import { activityLabel, activityParts, messageRole, type IConversation } from "./conversation.ts";
import { duration, elapsed, group, Status, time } from "./display.tsx";
import { eventExcerpt, hasEventBody } from "./event-search.ts";
import { CaretDown, CaretRight, Check, groups } from "./icons.ts";
import { tr } from "./i18n.ts";
import { w } from "./messages.ts";
import { select, useApp } from "./model.ts";
import { expandableOperation, primaryPoint, resultPoint, type IReadingOperation } from "./operation-members.ts";
import { InferredNotice, ReadingPoints, WindowContext } from "./reading-points.tsx";
import { receiptText } from "./receipt-text.ts";
import { MatchExcerpt } from "./search.tsx";

/** 操作清单中一行的原始活动、命中位置和展开状态 */
interface IOperationProps extends IReadingOperation {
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
export function EventOperation({ row, result, members, chat, selected, matches, open, expanded, toggle, toggleCommand, choose }: IOperationProps) {
	const fact = useApp(s => s.at.fact);
	const item = { row, result, members };
	const primary = primaryPoint(row);
	const terminal = resultPoint(item);
	const context = terminal?.context || result?.context;
	const expandable = expandableOperation(item);
	const heading = activityHeading(row);
	const match = matches?.get(row.id);
	const response = result && result !== row && matches?.get(result.id);
	const role = messageRole(row);
	const returned = result?.id === selected && (!fact && row !== result || terminal?.fact === fact);
	const clock = time(row);
	const length = primary ? primary.durationMs ?? primary.executionMs : elapsed(row);
	const receipt = result && activityParts(result, chat);
	const preview = receipt?.preview || receipt?.protection;
	const code = (result ?? row).attributes?.exitCode;
	const exit = typeof code === "number" ? tr("web.commandExit", "退出码 {code}", "Exit {code}", { code }) : undefined;

	// 正常回执只显示插件确认的一项结果，原始输出和其余读数留在展开区，失败原因始终可见
	const outcome = primary?.outcome ?? result?.outcome ?? row.outcome;
	const failed = outcome === "failed" || outcome === "denied";
	const brief = result && receiptText(result, "primary");
	const reason = failed && (preview || exit || (typeof row.attributes?.error === "string" && row.attributes.error));
	const status = primary?.conflict || outcome === "conflict" ? w("resultConflict") : brief && (!outcome || outcome === "success" || outcome === "unknown") ?
		<span className="truncate">{brief}</span> :
		outcome === "success" ? <Check aria-label={w("success")}/> :
		outcome ? <Status value={outcome}/> : result ? w("result") : null;

	// 失败尝试不改变成功请求的状态，展开后用户可定位每次独立尝试
	const failures = new Set([row, ...members ?? []].flatMap(record => (record.endpoints ?? []).flatMap(point =>
		point.role === "execution" && point.canonical !== primary?.canonical && point.outcome === "failed" ? [point.canonical] : [])));

	return <>
		<time className="mono" title={clock}>{clock.replace(/\.\d{3}$/, "")}</time>
		<div className="event-name" data-role={role} title={activityLabel(row, chat)}>
			{expandable ? <button className="fold" aria-expanded={open} aria-label={open ? w("collapse") : w("expand")}
				onDoubleClick={e => e.stopPropagation()} onClick={e => {e.stopPropagation(); toggle();}}>
				{open ? <CaretDown/> : <CaretRight/>}
			</button> : <span className="event-icon">{groups[group(row)]![1]}</span>}
			{(primary?.context || row.context) && <WindowContext/>}
			<ActivityCaption row={row} chat={chat} heading={heading} compact/>
		</div>
		{result ? <button className="operation-result" data-result={result.id} aria-current={returned} title={activityLabel(result, chat)}
			aria-label={!context && outcome === "success" && !brief ? w("result") + " · " + w("success") : undefined}
			onDoubleClick={e => e.stopPropagation()} onClick={e => {
				e.stopPropagation();
				if (terminal) select(result.id, false, { fact: terminal.fact, record: terminal.evidence[0] ?? 0 });
				else choose(result.id);
			}}>{context && <WindowContext/>}{status}</button> :
			status && <div className="operation-status">{status}</div>}
		{length !== undefined && <span className="mono" data-column="duration">{duration(length)}</span>}
		{hasEventBody(row) && <div className="event-body">
			<ActivityBody row={row} match={match} expanded={expanded} onToggle={toggleCommand}/>
		</div>}
		{reason && <div className="event-reason">{reason}</div>}
		{!!failures.size && <div className="event-reason">{tr("web.failedAttemptCount", "失败尝试 · {count}", "Failed attempts · {count}", { count: failures.size })}</div>}
		<InferredNotice {...item}/>
		{match && <MatchExcerpt match={eventExcerpt(row, match)}/>}
		{response && <MatchExcerpt match={match && response.field === "receipt" ? eventExcerpt(row, response) : response}/>}
		{matches && members?.map(record => record !== result && <MatchExcerpt key={record.id} match={eventExcerpt(record, matches.get(record.id))}/>)}
		{open && expandable && <ReadingPoints chat={chat} {...item}/>}
	</>;
}
