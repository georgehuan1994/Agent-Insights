import type { TContributionView } from "../../packages/engine/view.js";
import { useEffect, useState } from "react";
import type { TFact } from "@agent-insights/sdk";
import type { IStatistics } from "../../packages/engine/statistics.ts";
import type { TWorkbenchStats } from "../../packages/engine/workbench-stats.ts";
import { duration, Summary } from "./display.tsx";
import { ArrowRight } from "./icons.ts";
import { getLocale, number, tr, useLanguageVersion } from "./i18n.ts";
import { pluginText, quantity, w } from "./messages.ts";
import { api, move, scopeParams, select, useApp, workbenchParams } from "./model.ts";
import { visibleTerm } from "./visible-search.ts";
import "./stats.css";

/** 归并后的统计概览，不传输原始输出或文件正文 */
export type TStatSummary = Extract<TWorkbenchStats, {
	/** 统计页首页 */
	part: "summary";
}>;

/** 文件和修订的目标、确认依据与定位端点 */
export type TFilePanel = Extract<TWorkbenchStats, {
	/** 文件页资源目录 */
	part: "files";
}>;

/**
 * 延迟读取统计范围，页面和下钻使用同一份筛选，只有生成文本查找随语言变化重新执行
 * @param snapshot 已发布快照 ID
 * @param params 当前统计页或下钻方式
 */
export function useStatPart(snapshot: string, params: Record<string, string>) {
	const at = useApp(state => state.at);
	const locale = useLanguageVersion();
	const query = new URLSearchParams({ ...scopeParams(at), ...params }).toString();
	const key = JSON.stringify([snapshot, query, visibleTerm(at.query) === undefined ? 0 : locale]);
	const [response, setResponse] = useState<[string, TWorkbenchStats | null]>();
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;

		/** 切换页面、筛选或语言时只接受当前查询的结果 */
		async function read() {
			try {
				const args = await workbenchParams(snapshot, Object.fromEntries(new URLSearchParams(query)), signal);
				const result = await api<TWorkbenchStats>("statistics", { ...args, snapshot, workbench: "1" }, signal);
				if (!signal.aborted) setResponse([key, result]);
			} catch {
				if (!signal.aborted) setResponse([key, null]);
			}
		}
		const timer = window.setTimeout(() => void read(), 80);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [snapshot, query, key]);
	return response?.[0] === key ? response[1] : undefined;
}

/**
 * 显示事实的业务角色，传入原始类型而非翻译后名称
 * @param role 已确认的事实角色
 */
export function roleName(role: TFact["role"]) {
	switch (role) {
		case "proposal": return w("proposalEndpoint");
		case "invocation": return tr("web.statInvocation");
		case "execution": return w("executionEndpoint");
		case "observation": return tr("web.statObservation");
		case "receipt": return tr("web.statReceipt");
		case "effect": return w("effectEndpoint");
	}
}

/**
 * 标记独立的排除原因与覆盖情况
 * @param code 统计器返回的稳定标识
 */
function label(code: string) {
	switch (code) {
		case "success": return w("success");
		case "failed": return w("failed");
		case "denied": return w("denied3");
		case "cancelled": return w("canceled2");
		case "unknown": return w("unknown");
		case "conflict": return w("resultConflict");
		case "running": return tr("web.statRunning");
		case "unresolved": return tr("web.statUnresolved");
		case "partial": return tr("web.statPartial");
		case "observable": return tr("web.statObservable");
		case "unavailable": return tr("web.statUnavailable");
		case "command": return w("command");
		case "tool": return w("tool");
		case "task": return tr("web.statTask");
		case "other": return tr("web.statOther");
		case "submit": return tr("web.statSubmit");
		case "poll": return tr("web.statPoll");
		case "input": return tr("web.statInput");
		case "cancel": return tr("web.statCancel");
		case "control": return tr("web.statControl");
		case "live": return tr("web.statLive");
		case "replay": return tr("web.statReplay");
		case "restore": return tr("web.statRestore");
		case "accepted": return tr("web.statAccepted");
		case "progress": return tr("web.statProgress");
		case "completed": return tr("web.statCompleted");
		case "delta": return tr("web.statDelta");
		case "cumulative": return tr("web.statCumulative");
		case "gauge": return tr("web.statGauge");
		case "estimate": return tr("web.statEstimate");
		case "model": return w("model");
		case "read": return w("read");
		case "create": return tr("web.statCreate");
		case "modify": return tr("web.statModify");
		case "delete": return w("deleted");
		case "move": return w("moved");
		default: return code;
	}
}

/** 从当前统计口径下钻时使用的请求参数 */
interface IDrill {
	/** 同一快照 ID */
	snapshot: string;

	/** 限定角色、分母或计量组 */
	params: Record<string, string>;
}

/**
 * 只在展开统计项时加载当前页的规范成员，直接选择原始事实与证据
 * @param props 统计项范围及所在快照
 */
function StatPage({ snapshot, params }: IDrill) {
	const size = 50;
	const [offset, setOffset] = useState(0);
	const result = useStatPart(snapshot, { part: "facts", ...params, offset: String(offset), limit: String(size) });
	if (result?.part !== "facts" && result?.part !== "readings") {
		return <p className="note" role="status">{result === null ? w("filterQueryFailed") : w("loading")}</p>;
	}
	return <div className="stat-members">
		{result.part === "facts" ? result.items.map(item => <button className="stretch" key={item.fact} data-stat-entity={item.entity}
			onClick={() => select(item.entity, true, { fact: item.fact, record: item.record, view: "events",
				eventMode: params.role === "execution" ? "execution" : "sequence", panel: "details" })}>
			<small className="mono">#{number(item.sequence)}</small>
			{(params.role === "invocation" || params.role === "execution") && label(item.outcome)}
			<i/>{duration(item.executionMs ?? item.durationMs)}<ArrowRight/>
		</button>) : result.items.map(item => <button className="stretch" key={item.id}
			onClick={() => select(item.subject, true, { view: "events", eventMode: "sequence", panel: "details" })}>
			{number(item.value)}<i/>{w("goToActivity")}<ArrowRight/>
		</button>)}
		{result.total > size && <div className="bar">
			<button disabled={!offset} onClick={() => setOffset(offset - size)}>{w("pageBefore")}</button>
			<i/>{number(offset + 1)}–{number(offset + result.items.length)} / {number(result.total)}<i/>
			<button disabled={offset + size >= result.total} onClick={() => setOffset(offset + size)}>{w("pageAfter")}</button>
		</div>}
	</div>;
}

/** 统计摘要及可选的展开对象 */
interface IStatRow extends IDrill {
	/** 已本地化的统计项名称 */
	title: string;

	/** 同口径下的身份总数 */
	count: number;

	/** 当前项目的覆盖情况或计量值 */
	note?: string;
}

/**
 * 按需展开一个统计项目，零值没有可选的成员
 * @param props 当前分子、分母或聚合项
 */
function StatRow({ title, count, note, snapshot, params }: IStatRow) {
	const [open, setOpen] = useState(false);
	const body = <><span>{title}</span><i/><small>{note}</small><b className="mono">{number(count)}</b></>;
	return count ? <details className="stat-row" onToggle={event => setOpen(event.currentTarget.open)}>
		<Summary>{body}</Summary>
		{open && <StatPage snapshot={snapshot} params={params}/>}
	</details> : <div className="stat-empty">{body}</div>;
}

/** 具有独立分母的覆盖率或成功率 */
interface IRate extends IDrill {
	/** 结果标题 */
	title: string;

	/** 统计器已计算的分子、分母和排除项 */
	rate: IStatistics["requestSuccess"];
}

/**
 * 使用未舍入比率进行区域化格式化，分母为零时明确标注不可计算
 * @param props 统计器给出的可信比例
 */
function Rate({ title, rate, snapshot, params }: IRate) {
	const percent = rate.value === null ? tr("web.statNoData") : new Intl.NumberFormat(getLocale(), {
		style: "percent", maximumFractionDigits: 1,
	}).format(rate.value);
	return <details className="rate-row">
		<Summary><span>{title}</span><i/><small>{label(rate.coverage)}</small>
			<span className="mono">{number(rate.numerator)} / {number(rate.denominator)}</span><b>{percent}</b>
		</Summary>
		<StatRow title={tr("web.statNumerator")} count={rate.numerator} snapshot={snapshot} params={{ ...params, portion: "numerator" }}/>
		<StatRow title={tr("web.statDenominator")} count={rate.denominator} snapshot={snapshot} params={{ ...params, portion: "denominator" }}/>
		{Object.entries(rate.excluded).map(([portion, count]) => count > 0 &&
			<StatRow key={portion} title={tr("web.statExcluded", { reason: label(portion) })}
				count={count} snapshot={snapshot} params={{ ...params, portion }}/>)}
	</details>;
}

/** 按统一范围展示整份快照的规范统计 */
interface IStatsPanel {
	/** 当前已发布快照 ID */
	snapshot: string;

	/** 来自同一次统计请求的结果 */
	stats: TStatSummary;

	/** 已应用当前词典的贡献声明 */
	extensions?: TContributionView;
}

/**
 * 展示事实、资格分母、重试和分时钟的耗时，不按页面或折叠状态重新加总
 * @param props 统一统计结果与下钻入口
 */
export function StatsPanel({ stats, snapshot, extensions }: IStatsPanel) {
	const { activity, filters, files, times } = stats;
	const range = useApp(state => state.at.range);
	const actors = useApp(state => state.data?.info.actors);
	const names = new Map(actors?.map(actor => [actor.id, pluginText(actor.name, actor.nameMessage)]));
	const breakdown: [string | undefined, IStatistics["facts"]][] = Object.entries(stats.byActor);
	if (Object.values(stats.unassigned).some(Boolean)) breakdown.push([undefined, stats.unassigned]);
	const columns = [
		["invocation", "mode", stats.modes], ["receipt", "channel", stats.channels], ["execution", "attempt", stats.units],
		["effect", "change", files.changes], ["observation", "phase", stats.phases], ["receipt", "stage", stats.stages],
	] as const;
	return <>
		<div className="bar"><b>{range ? w("selectedRange") : w("currentScope")}</b>
			<small>{quantity("records", stats.entities)}</small>
			<small>{tr("web.statMessages", { count: stats.messages })}</small>
			<i/><small>{quantity("actors", Object.keys(stats.byActor).length)}</small></div>
		<div className="facts-grid">
			{stats.metrics.map(({ unit, value, coverage, disputed }) => <StatRow key={unit} snapshot={snapshot} params={{ role: unit }}
				title={roleName(unit)} count={value ?? 0} note={value === null ? w("unknown") :
					disputed ? tr("web.statDisputed", { n: disputed }) : label(coverage)}/>)}
		</div>
		{!stats.facts.execution && <p className="note">{tr("web.executionUnavailable")}</p>}
		<p className="note">{tr("web.statOperations", { roots: stats.operations.roots, children: stats.operations.children, partial: stats.operations.partial,
				pairs: stats.relations.kinds.observes?.inferred ?? 0 })}</p>
		{breakdown.length > 0 && <details className="stat-breakdown">
			<Summary>{tr("web.statParticipants")}</Summary>
			<p className="note">{tr("web.statParticipantsNote")}</p>
			{breakdown.map(([id, facts]) => <details className="rate-row" key={id === undefined ? "unknown" : "actor:" + id}>
				<Summary>{id === undefined ? tr("web.statUnassigned") : names.get(id) ?? id}</Summary>
				{stats.metrics.map(({ unit }) => facts[unit] > 0 && <StatRow key={unit} title={roleName(unit)} count={facts[unit]}
					snapshot={snapshot} params={id === undefined ? { role: unit, unassigned: "1" } : { role: unit, participant: id }}/>)}
			</details>)}
		</details>}
		<h3>{tr("web.statRates")}</h3>
		<Rate title={tr("web.statRequestCoverage")} snapshot={snapshot}
			params={{ role: "invocation", rate: "coverage" }} rate={stats.requestCoverage}/>
		<Rate title={tr("web.statModelCoverage")} snapshot={snapshot}
			params={{ role: "proposal", rate: "coverage" }} rate={stats.modelCoverage}/>
		<Rate title={tr("web.statRequestSuccess")} snapshot={snapshot}
			params={{ role: "invocation", rate: "success" }} rate={stats.requestSuccess}/>
		{Object.entries(stats.executionSuccess).map(([attempt, rate]) => stats.units[attempt as keyof typeof stats.units] > 0 &&
			<Rate key={attempt} title={tr("web.statExecutionSuccess", { unit: label(attempt) })}
				snapshot={snapshot} params={{ role: "execution", rate: "success", attempt }} rate={rate}/>)}
		<p className="note">{tr("web.statRateHelp", { requests: stats.retries.invocation, attempts: stats.retries.execution })}</p>
		<details className="stat-breakdown"><Summary>{w("activityBreakdown")}</Summary>
			<StatRow snapshot={snapshot} title={tr("web.statAnswered")}
				count={stats.requestsWithReceipt} params={{ role: "invocation", answered: "1" }}/>
			<StatRow snapshot={snapshot} title={tr("web.statTerminal")}
				count={stats.terminalReceipts} params={{ role: "receipt", terminal: "1" }}/>
			{columns.map(([role, dimension, group]) => Object.entries(group).map(([code, count]) => count > 0 &&
				<StatRow key={dimension + code} snapshot={snapshot} title={roleName(role) + " · " +
					(dimension === "stage" && code === "partial" ? tr("web.statPartialResult") : label(code))} count={count}
					params={{ role, [dimension]: code }}/>))}
			{(["invocation", "execution"] as const).map(role => Object.entries(role === "invocation" ? stats.requestOutcomes :
				stats.executionOutcomes).map(([state, count]) => count > 0 &&
				<StatRow key={role + state} title={roleName(role) + " · " + label(state)} count={count} snapshot={snapshot} params={{ role, state }}/>))}
			{stats.metrics.map(({ unit }) => stats.noTime[unit] > 0 && (filters.window ?
				<p className="note" key={unit}>{tr("web.statUntimedExcluded", { role: roleName(unit), count: stats.noTime[unit] })}</p> :
				<StatRow key={unit} title={tr("web.statUntimed", { role: roleName(unit) })}
					count={stats.noTime[unit]} snapshot={snapshot} params={{ role: unit, undated: "1" }}/>))}
		</details>
		<h3>{tr("web.statWork")}</h3>
		{stats.work.length ? stats.work.map(row => <div className="bar" key={row.clock}>
			<small>{row.clock}</small><i/>{tr("web.statClockWork", {
				work: duration(row.workMs), busy: duration(row.busyMs),
			})}
		</div>) : <p className="note">{tr("web.statNoWork")}</p>}
		<p className="note">{tr("web.statDurationCount", { requests: times.duration ?? 0, attempts: times.executionDuration ?? 0, reported: times.reportedDuration ?? 0 })}</p>
		<h3>{tr("web.statRecordedSpan", { clock: activity.clock })}</h3>
		<div className="numbers">
			{[[w("elapsed"), duration(activity.span)], [w("combinedIntervals"), duration(activity.merged)], [w("totalDuration"), duration(activity.sum)],
				[w("knownDuration"), number(activity.known) + " / " + number(stats.entities)]].map(([name, value]) =>
				<div key={name}><small>{name}</small><b>{value}</b></div>)}
		</div>
		<p className="note">{tr("web.statRawTiming")}</p>
		{filters.window && <p className="note">{tr("web.statWindow")}</p>}
		<h3>{tr("web.usageAndReadingsCount", { count: stats.readings.length })}</h3>
		{stats.readings.map((group, index) => {
			const key = JSON.stringify([group.source, group.scope, group.metric, group.mode, group.unit]);
			const metric = extensions?.metrics?.find(m => m.id === group.metric && m.unit === group.unit && m.mode === group.mode);
			const value = group.sum ?? group.last ?? group.max;
			const note = group.conflicts ? tr("web.statReadingConflict", { count: group.conflicts }) :
				value === undefined ? w("unknown") : number(value) + " " + group.unit;
			return <StatRow key={key} snapshot={snapshot} params={{ part: "readings", group: String(index) }} count={group.count}
				title={[metric?.title ?? group.metric, label(group.mode), group.scope].join(" · ")} note={note}/>;
		})}
		<button className="stretch" onClick={() => move({ view: "files" }, true)}>{w("fileHistory")}<i/>
			{tr("web.statFileCounts", { targets: files.targets, effects: stats.facts.effect, resources: files.resources, versions: files.revisions })}<ArrowRight/>
		</button>
	</>;
}
