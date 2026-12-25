import type { IRowMatch } from "../../packages/engine/protocol.ts";
import { activityLabel, activityParts, type IConversation } from "./conversation.ts";
import { duration, outcomes, time } from "./display.tsx";
import { tr } from "./i18n.ts";
import { w } from "./messages.ts";
import { inspect, matchingEndpoints, move, select, useApp } from "./model.ts";
import { operationPoints, primaryPoint, roleLabels, type IReadingOperation, type IReadingPoint } from "./operation-members.ts";
import { MatchExcerpt } from "./search.tsx";

/** 操作内带独立身份的回执和尝试入口 */
interface IPointProps extends IReadingOperation {
	/** 主线与委派活动归属索引 */
	chat: IConversation;

	/** 是否在对话内仅展示主行与主回执以外的成员 */
	inChat?: boolean;

	/** 需要在其他成员旁标出的搜索摘录，操作清单已由外层标出时省略 */
	matches?: ReadonlyMap<string, IRowMatch>;
}

/** 说明此端点用于核对完整操作，不计入当前时间窗内的同角色数量 */
export function WindowContext() {
	return <small className="window-context">{tr("web.windowContext", "窗外上下文", "Outside time window")}</small>;
}

/**
 * 按原端点展示事实，不借用同一实体上的其他事实时点或执行状态
 * @param entry 展开行中的活动与事实
 * @param chat 当前对话的归属索引
 */
function pointDescription(entry: IReadingPoint, chat: IConversation) {
	const { row, point } = entry;
	const { preview, protection } = activityParts(row, chat);
	const code = row.attributes?.exitCode;
	const exit = typeof code === "number" ? tr("web.commandExit", "退出码 {code}", "Exit {code}", { code }) : undefined;
	const title = point?.role === "receipt" || !point && row.kind === "tool.result"
		? [preview || protection, exit].filter(Boolean).join(" · ") : undefined;
	const outcome = point?.outcome;
	const status = outcome === "conflict" ? w("resultConflict") : outcome && outcome !== "unknown" ? w(outcomes[outcome]) : undefined;
	const ms = point?.durationMs ?? point?.executionMs;
	return [title || activityLabel(row, chat), status, ms === undefined ? undefined : duration(ms)].filter(Boolean).join(" · ");
}

/**
 * 仅在已收拢的观察与提议旁说明推断性质，拆开不改变任何事实或查询
 * @param props 当前展示组及其全部成员
 */
export function InferredNotice({ row, members }: IReadingOperation) {
	const proposal = primaryPoint(row)?.inferredProposal;
	if (!proposal || !members?.some(member => member.endpoints?.some(point => point.canonical === proposal))) return;
	return <button className="inferred-notice" type="button" onDoubleClick={event => event.stopPropagation()} onClick={event => {
		event.stopPropagation();
		move({ inferred: false }, true);
	}} title={tr("web.explainProposalLink", "宿主观察与提议的候选关系仅用于归组，无法确认执行", "The observation and proposal are grouped by inference. This does not confirm execution.")}>
		{tr("web.splitInferred", "推断关联 · 拆开", "Inferred link · Separate")}
	</button>;
}

/**
 * 按原始记录和事实分别建立导航，允许同一条记录内的多个端点独立选中
 * @param props 主行、成员、回执和当前视图
 */
export function ReadingPoints({ chat, inChat, matches, ...operation }: IPointProps) {
	const at = useApp(s => s.at);
	const points = operationPoints(operation);
	const active = points.find(({ point }) => point && point.fact === at.fact) ?? points.find(({ row }) => row.id === at.selected);
	const entries = inChat ? points.slice(operation.result ? 2 : 1) : points;
	return <div className="event-evidence" onDoubleClick={event => event.stopPropagation()}>
		{entries.map(entry => {
			const { row, point } = entry;
			// 一条活动上的摘录只标记一次，命中事实已知时优先放在对应尝试或分片旁
			const hit = matches && row !== operation.row && row !== operation.result ? matches.get(row.id) : undefined;
			const match = hit && (matchingEndpoints(row.id)?.[0]?.fact ?? primaryPoint(row)?.fact) === point?.fact ? hit : undefined;
			const when = point?.at ?? point?.start ?? point?.end;
			const clock = point ? time({ start: when?.ms, clock: when?.clock }) : time(row);
			const label = point ? point.role === "receipt" ? w("returnEvent") : w(roleLabels[point.role])
				: row === operation.row ? w("requestEvent") : w("returnEvent");
			return <button type="button" key={point?.fact ?? row.id} data-member={row.id} data-point={point?.role}
				aria-current={active === entry} data-search={match && "hit"} onClick={event => {
					event.stopPropagation();
					select(row.id, false, { fact: point?.fact, record: point?.evidence[0] ?? 0, panel: "details" });
					if (inChat) inspect();
				}}>
				<span className="mono">{clock}</span>
				<span className="mono">#{row.sequence}</span>
				<b>{label}</b>
				<span>{(point?.context || row.context) && <WindowContext/>}
					{point?.conflict && point.outcome !== "conflict" && <strong>{w("resultConflict")} · </strong>}{pointDescription(entry, chat)}
					<MatchExcerpt match={match}/>
				</span>
			</button>;
		})}
	</div>;
}
