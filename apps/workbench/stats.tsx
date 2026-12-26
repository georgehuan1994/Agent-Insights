import { useEffect, useState } from "react";
import type { IDecodedContributions, TFact } from "@agent-insights/sdk";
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
		case "invocation": return tr("web.statInvocation", "工具请求", "Tool requests");
		case "execution": return w("executionEndpoint");
		case "observation": return tr("web.statObservation", "宿主观察", "Host observations");
		case "receipt": return tr("web.statReceipt", "回执", "Receipts");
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
		case "running": return tr("web.statRunning", "运行中", "Running");
		case "unresolved": return tr("web.statUnresolved", "身份未决", "Unresolved identity");
		case "partial": return tr("web.statPartial", "部分覆盖", "Partial");
		case "observable": return tr("web.statObservable", "可观察", "Observable");
		case "unavailable": return tr("web.statUnavailable", "不可观察", "Unavailable");
		case "command": return w("command");
		case "tool": return w("tool");
		case "task": return tr("web.statTask", "任务", "Task");
		case "other": return tr("web.statOther", "其他", "Other");
		case "submit": return tr("web.statSubmit", "提交", "Submitted");
		case "poll": return tr("web.statPoll", "轮询", "Poll");
		case "input": return tr("web.statInput", "追加输入", "Input");
		case "cancel": return tr("web.statCancel", "取消请求", "Cancel request");
		case "control": return tr("web.statControl", "控制", "Control");
		case "live": return tr("web.statLive", "实时", "Live");
		case "replay": return tr("web.statReplay", "重放", "Replay");
		case "restore": return tr("web.statRestore", "恢复", "Restored");
		case "accepted": return tr("web.statAccepted", "已受理", "Accepted");
		case "progress": return tr("web.statProgress", "进度", "Progress");
		case "completed": return tr("web.statCompleted", "已完成", "Completed");
		case "delta": return tr("web.statDelta", "增量", "Delta");
		case "cumulative": return tr("web.statCumulative", "累计", "Cumulative");
		case "gauge": return tr("web.statGauge", "即时值", "Gauge");
		case "estimate": return tr("web.statEstimate", "估算", "Estimate");
		case "model": return w("model");
		case "read": return w("read");
		case "create": return tr("web.statCreate", "创建", "Created");
		case "modify": return tr("web.statModify", "修改", "Modified");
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
	const percent = rate.value === null ? tr("web.statNoData", "无可用数据", "No data") : new Intl.NumberFormat(getLocale(), {
		style: "percent", maximumFractionDigits: 1,
	}).format(rate.value);
	return <details className="rate-row">
		<Summary><span>{title}</span><i/><small>{label(rate.coverage)}</small>
			<span className="mono">{number(rate.numerator)} / {number(rate.denominator)}</span><b>{percent}</b>
		</Summary>
		<StatRow title={tr("web.statNumerator", "分子", "Numerator")} count={rate.numerator} snapshot={snapshot} params={{ ...params, portion: "numerator" }}/>
		<StatRow title={tr("web.statDenominator", "分母", "Denominator")} count={rate.denominator} snapshot={snapshot} params={{ ...params, portion: "denominator" }}/>
		{Object.entries(rate.excluded).map(([portion, count]) => count > 0 &&
			<StatRow key={portion} title={tr("web.statExcluded", "排除 · {reason}", "Excluded · {reason}", { reason: label(portion) })}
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
	extensions?: IDecodedContributions;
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
			<small>{tr("web.statMessages", "发言 {count}", "Messages {count}", { count: stats.messages })}</small>
			<i/><small>{quantity("actors", Object.keys(stats.byActor).length)}</small></div>
		<div className="facts-grid">
			{stats.metrics.map(({ unit, value, coverage, disputed }) => <StatRow key={unit} snapshot={snapshot} params={{ role: unit }}
				title={roleName(unit)} count={value ?? 0} note={value === null ? w("unknown") :
					disputed ? tr("web.statDisputed", "争议 {n}", "Disputed {n}", { n: disputed }) : label(coverage)}/>)}
		</div>
		{!stats.facts.execution && <p className="note">{tr("web.executionUnavailable", "执行次数未知。当前范围没有独立的执行证据。", "Execution count unknown. No independent execution evidence is available in this scope.")}</p>}
		<p className="note">{tr("web.statOperations", "根操作 {roots} · 子操作 {children} · 证据不完整的条目 {partial} · 推断观察关联 {pairs}",
			"Root operations {roots} · Child operations {children} · Partial evidence {partial} · Inferred observation links {pairs}",
			{ roots: stats.operations.roots, children: stats.operations.children, partial: stats.operations.partial,
				pairs: stats.relations.kinds.observes?.inferred ?? 0 })}</p>
		{breakdown.length > 0 && <details className="stat-breakdown">
			<Summary>{tr("web.statParticipants", "参与者小计", "By participant")}</Summary>
			<p className="note">{tr("web.statParticipantsNote", "跨参与者共享的事实在合计中只计一次。", "Shared facts count once in the overall totals.")}</p>
			{breakdown.map(([id, facts]) => <details className="rate-row" key={id === undefined ? "unknown" : "actor:" + id}>
				<Summary>{id === undefined ? tr("web.statUnassigned", "归属未决", "Unassigned") : names.get(id) ?? id}</Summary>
				{stats.metrics.map(({ unit }) => facts[unit] > 0 && <StatRow key={unit} title={roleName(unit)} count={facts[unit]}
					snapshot={snapshot} params={id === undefined ? { role: unit, unassigned: "1" } : { role: unit, participant: id }}/>)}
			</details>)}
		</details>}
		<h3>{tr("web.statRates", "覆盖率与成功率", "Coverage and success rates")}</h3>
		<Rate title={tr("web.statRequestCoverage", "请求终回执覆盖率", "Request receipt coverage")} snapshot={snapshot}
			params={{ role: "invocation", rate: "coverage" }} rate={stats.requestCoverage}/>
		<Rate title={tr("web.statModelCoverage", "模型结果覆盖率", "Model result coverage")} snapshot={snapshot}
			params={{ role: "proposal", rate: "coverage" }} rate={stats.modelCoverage}/>
		<Rate title={tr("web.statRequestSuccess", "请求成功率", "Request success rate")} snapshot={snapshot}
			params={{ role: "invocation", rate: "success" }} rate={stats.requestSuccess}/>
		{Object.entries(stats.executionSuccess).map(([attempt, rate]) => stats.units[attempt as keyof typeof stats.units] > 0 &&
			<Rate key={attempt} title={tr("web.statExecutionSuccess", "{unit}执行成功率", "{unit} execution success rate", { unit: label(attempt) })}
				snapshot={snapshot} params={{ role: "execution", rate: "success", attempt }} rate={rate}/>)}
		<p className="note">{tr("web.statRateHelp", "成功率只计成功和失败。确认重试 · 请求 {requests}，执行 {attempts}。展开查看分母与排除项。",
			"Success rates include only success and failure. Confirmed retries · Requests {requests}, attempts {attempts}. Expand for denominators and exclusions.",
			{ requests: stats.retries.invocation, attempts: stats.retries.execution })}</p>
		<details className="stat-breakdown"><Summary>{w("activityBreakdown")}</Summary>
			<StatRow snapshot={snapshot} title={tr("web.statAnswered", "有回执的请求", "Requests with receipts")}
				count={stats.requestsWithReceipt} params={{ role: "invocation", answered: "1" }}/>
			<StatRow snapshot={snapshot} title={tr("web.statTerminal", "终回执", "Terminal receipts")}
				count={stats.terminalReceipts} params={{ role: "receipt", terminal: "1" }}/>
			{columns.map(([role, dimension, group]) => Object.entries(group).map(([code, count]) => count > 0 &&
				<StatRow key={dimension + code} snapshot={snapshot} title={roleName(role) + " · " +
					(dimension === "stage" && code === "partial" ? tr("web.statPartialResult", "部分结果", "Partial result") : label(code))} count={count}
					params={{ role, [dimension]: code }}/>))}
			{(["invocation", "execution"] as const).map(role => Object.entries(role === "invocation" ? stats.requestOutcomes :
				stats.executionOutcomes).map(([state, count]) => count > 0 &&
				<StatRow key={role + state} title={roleName(role) + " · " + label(state)} count={count} snapshot={snapshot} params={{ role, state }}/>))}
			{stats.metrics.map(({ unit }) => stats.noTime[unit] > 0 && (filters.window ?
				<p className="note" key={unit}>{tr("web.statUntimedExcluded", "无时点，未计入窗口 · {role} {count}",
					"No timestamp, excluded from window · {role} {count}", { role: roleName(unit), count: stats.noTime[unit] })}</p> :
				<StatRow key={unit} title={tr("web.statUntimed", "无时点 · {role}", "No timestamp · {role}", { role: roleName(unit) })}
					count={stats.noTime[unit]} snapshot={snapshot} params={{ role: unit, undated: "1" }}/>))}
		</details>
		<h3>{tr("web.statWork", "执行工时与忙碌时间", "Execution work and busy time")}</h3>
		{stats.work.length ? stats.work.map(row => <div className="bar" key={row.clock}>
			<small>{row.clock}</small><i/>{tr("web.statClockWork", "工时 {work} · 忙碌 {busy}", "Work {work} · Busy {busy}", {
				work: duration(row.workMs), busy: duration(row.busyMs),
			})}
		</div>) : <p className="note">{tr("web.statNoWork", "没有同钟起止时间完整的执行尝试", "No execution has both endpoints on the same clock.")}</p>}
		<p className="note">{tr("web.statDurationCount", "独立计时 · 请求响应 {requests}，执行 {attempts}，来源上报 {reported}",
			"Separate timings · Responses {requests}, executions {attempts}, reported values {reported}",
			{ requests: times.duration ?? 0, attempts: times.executionDuration ?? 0, reported: times.reportedDuration ?? 0 })}</p>
		<h3>{tr("web.statRecordedSpan", "原始记录跨度 · {clock}", "Record spans · {clock}", { clock: activity.clock })}</h3>
		<div className="numbers">
			{[[w("elapsed"), duration(activity.span)], [w("combinedIntervals"), duration(activity.merged)], [w("totalDuration"), duration(activity.sum)],
				[w("knownDuration"), number(activity.known) + " / " + number(stats.entities)]].map(([name, value]) =>
				<div key={name}><small>{name}</small><b>{value}</b></div>)}
		</div>
		<p className="note">{tr("web.statRawTiming", "原始记录包含嵌套区间和宿主观察，不能用于估计执行次数。", "Record spans include nested intervals and host observations and do not establish execution counts.")}</p>
		{filters.window && <p className="note">{tr("web.statWindow", "仅计时点位于选区内的事实，跨界回执仍可确认窗口内的请求。", "Only facts dated within the window count. A receipt outside it may still resolve a request inside it.")}</p>}
		<h3>{tr("web.usageAndReadingsCount", "用量与读数 · {count}", "Usage and readings · {count}", { count: stats.readings.length })}</h3>
		{stats.readings.map((group, index) => {
			const key = JSON.stringify([group.source, group.scope, group.metric, group.mode, group.unit]);
			const metric = extensions?.metrics?.find(m => m.id === group.metric && m.unit === group.unit && m.mode === group.mode);
			const value = group.sum ?? group.last ?? group.max;
			const note = group.conflicts ? tr("web.statReadingConflict", "冲突 {count}", "Conflicts {count}", { count: group.conflicts }) :
				value === undefined ? w("unknown") : number(value) + " " + group.unit;
			return <StatRow key={key} snapshot={snapshot} params={{ part: "readings", group: String(index) }} count={group.count}
				title={[metric?.title ?? group.metric, label(group.mode), group.scope].join(" · ")} note={note}/>;
		})}
		<button className="stretch" onClick={() => move({ view: "files" }, true)}>{w("fileHistory")}<i/>
			{tr("web.statFileCounts", "目标 {targets} · 确认影响 {effects} · 受影响资源 {resources} · 版本 {versions}",
				"Targets {targets} · Confirmed effects {effects} · Affected resources {resources} · Versions {versions}",
				{ targets: files.targets, effects: stats.facts.effect, resources: files.resources, versions: files.revisions })}<ArrowRight/>
		</button>
	</>;
}
