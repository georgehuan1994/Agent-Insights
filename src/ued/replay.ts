import { isDeepStrictEqual } from "node:util";
import { win32 } from "node:path";
import { sourceStamp } from "../codex/source.js";
import { ReadFailure } from "../codex/rollout.js";
import type { IEntry, IRecordLine, IReplay, IRound } from "../replay/model.js";
import { protectLine } from "../replay/privacy.js";
import { readChanges } from "./changes.js";
import { coverage } from "./coverage.js";
import { windowFrames, type IHostSources } from "./catalog.js";
import { addSource, appendWindow, jump, type IObservation } from "./observations.js";
import { nativeIndex, readNative, type INativeMatch } from "./native.js";

type TBackend = "claude" | "codex";

interface IProjection {
	/** 宿主自己的观察分组 */
	view: IReplay;
	/** 带作用域的关联线索 */
	observations: IObservation[];
	/** 同一 JSON 文件中每份投影独立编号 */
	positions: Map<string, number>;
}

/**
 * 结构化文件的数组坐标与物理日志行号分开，拒绝通过任意下标重新打开原件
 * @param result 当前宿主投影
 * @param path 可信枚举的文件路径
 * @param session 所属宿主会话
 * @param location 原记录数组位置
 * @param label 页签名
 * @param value 已筛选的证据字段
 */
function field(result: IProjection, path: string, session: string, location: string, label: string, value: unknown): IRecordLine {
	const line = (result.positions.get(path) ?? 0) + 1;
	result.positions.set(path, line);
	const source = addSource(result.view, { label: "F" + result.positions.size, path, thread: session, first: 1, last: line });
	return { source, line, location, offset: 0, projected: true, label, ...protectLine(JSON.stringify(value)) };
}

/**
 * 工作区索引同键时保留各自的位置，不把它们合为同一条记录
 * @param context 已限定的本机目录范围
 * @param target 所选目录键
 * @param result 当前投影
 * @param stamps 文件版本
 */
function appendHistory(context: IHostSources, target: string, result: IProjection, stamps: Map<string, string>): void {
	for (const row of context.history) {
		if (row.id !== target) continue;
		if (sourceStamp(row.path) !== row.stamp) throw new ReadFailure("changed");
		stamps.set(row.path, row.stamp);
		const tab = field(result, row.path, target, "acp.sessionHistory.entries[" + row.index + "]", "索引",
			{ sessionIdOnAgent: target.split("~")[1], title: row.name, cwd: row.cwd, lastUsedAt: row.updated, transcriptPath: row.transcript });
		const item: IEntry = { key: tab.source + "-history-" + row.index, title: row.name || "宿主会话", text: row.cwd || target,
			kind: "ued_session", time: row.updated || undefined, lines: [tab], note: "历史索引只证明宿主保存过入口。执行记录以原生来源为准。" };
		result.view.rounds.push({ source: tab.source!, id: item.key, title: "工作区历史", kind: "session", entries: [item] });
	}
}

/**
 * 规范化只用于相同调用内验证路径，不用来定位磁盘文件
 * @param a 宿主中的路径
 * @param b 原生记录中的路径
 */
function samePath(a: string, b: string): boolean {
	return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

/**
 * 同一文件的多个批次按真实索引位置保留，监听观察不得生成工具调用
 * @param context 变更数据根
 * @param target 所选目录键
 * @param outer 持有变更索引的外层会话
 * @param result 当前宿主投影
 * @param stamps 实际打开的文件版本
 */
function appendFiles(context: IHostSources, target: string, outer: string, result: IProjection, stamps: Map<string, string>): void {
	const [backend, selected] = target.split("~");
	const calls = new Map<string, IObservation[]>();
	for (const o of result.observations) {
		if (o.outer === outer && o.kind === "tool") calls.set(o.id, [...(calls.get(o.id) ?? []), o]);
	}
	let round: IRound | undefined;
	for (const file of readChanges(context.home, outer, stamps)) {
		const { path, fileIndex, origin, baseline, baselineSource, batchCount, warning, gen, baselineGen, created, ignored } = file;
		const watched = origin === "watched";
		if (outer !== selected && !file.batches.some((b) => calls.has(b.toolCallId))) continue;
		const location = fileIndex < 0 ? "索引不可用" : "data.files[" + fileIndex + "]";
		const index = field(result, file.indexPath, outer, location, "文件索引",
			{ path, origin, baseline, baselineSource, created, ignored, batchCount, gen, baselineGen, warning });
		if (!round || round.source !== index.source) {
			round = { source: index.source!, kind: "files", id: index.source + "-files", title: "文件追踪 · " + outer.slice(0, 8), entries: [] };
			result.view.rounds.push(round);
		}
		const reason = watched ? "文件监听可能同时分发给多个会话，无法证明实际写入者。"
			: "文件批次反映宿主保留的变更范围，不能证明当前磁盘内容或完整撤销效果。";
		const entry: IEntry = { key: index.source + "-file-" + fileIndex,
			kind: warning ? "ued_gap" : watched ? "ued_watch" : "ued_change",
			title: watched ? "监听候选" : fileIndex < 0 ? "索引缺失" : "文件批次 · " + file.batches.length + " / " + batchCount,
			text: path, lines: [index], status: "基线 " + (baselineSource || "未报告") + (baseline === "null" ? " · 空值" : ""),
			note: (warning ? warning + "。" : "") + reason };
		round.entries.push(entry);
		for (const batch of file.batches) {
			if (!file.batchPath || outer !== selected && !calls.has(batch.toolCallId)) continue;
			const pos = (file.schemaVersion === 3 ? location : "data") + ".batches[" + batch.batchIndex + "]";
			const tab = field(result, file.batchPath, outer, pos, "批次 " + (batch.batchIndex + 1), batch);
			tab.masked ||= !!batch.masked;
			entry.lines.push(tab);
			const id = batch.toolCallId;
			if (!id || watched) continue;
			if (id.startsWith("explore-result-")) {
				entry.title = "Explore 派生文档";
				entry.note = "宿主整理出的子代理结果，不计为原生 Write。";
				continue;
			}
			const related = calls.get(id) ?? [];
			const scopes = new Set(related.map((o) => o.session));
			if (scopes.size > 1) {
				entry.note = "同一外层键出现多个内层会话，无法唯一关联。";
				continue;
			}
			for (const o of related) {
				if (o.path && !samePath(o.path, path)) continue;
				o.item.lines.push({ ...tab, label: "变更批次" });
				o.related = [...(o.related ?? []), index];
				if (o.patch && !batch.masked && isDeepStrictEqual(o.patch, batch.hunks) && batch.hunks.length) {
					o.item.note = (o.item.note ?? "") + "宿主通知与保存的批次补丁吻合。";
				}
			}
			result.observations.push({ kind: "change", host: backend + "~" + outer, source: index.source!, outer,
				session: related[0]?.session ?? outer, id, item: { ...entry, lines: [index, tab] }, path,
				patch: batch.masked ? undefined : batch.hunks, init: related[0]?.init, fileEntry: entry });
		}
	}
}

/**
 * 组装单个会话或独立窗口的投影。即使原生文件不可读，也保留宿主观察
 * @param context 受限目录与候选窗口
 * @param target 宿主目录键
 * @param stamps 消费过的物理版本
 */
function project(context: IHostSources, target: string, stamps: Map<string, string>): IProjection {
	const view: IReplay = { provider: "ued", version: "ACP", created: Date.now(), rounds: [], files: [] };
	const result: IProjection = { view, observations: [], positions: new Map() };
	appendHistory(context, target, result, stamps);
	for (const log of context.logs) {
		try {
			const frames = windowFrames(context.home, log);
			stamps.set(log.path, log.stamp);
			appendWindow(view, log, frames, target, result.observations);
			if (frames.length || log.id !== target) continue;
		} catch (cause) {
			if (cause instanceof ReadFailure && cause.message === "changed") throw cause;
		}
		const tab = field(result, log.path, target, "日志", "缺口", { available: false });
		view.rounds.push({ source: tab.source!, kind: "window", title: "窗口日志", id: log.id, entries: [
			{ key: log.id, kind: "ued_gap", title: "暂无可读的完整记录", text: "窗口为空、超限或日志不可用", lines: [tab] },
		] });
	}
	if (!target.startsWith("window~")) {
		const ids = new Set(result.observations.map((o) => o.outer));
		ids.add(target.split("~")[1]!);
		for (const outer of ids) if (context.changes.includes(outer)) appendFiles(context, target, outer, result, stamps);
	}
	return result;
}

/**
 * 先按对象种类和 ID 缩小范围，文件批次还要验证路径，绝不按邻近度选候选
 * @param index 原生身份范围内的多值索引
 * @param o 一次宿主观察
 * @param backend 所属原生产品
 */
function match(index: Map<string, INativeMatch[]>, o: IObservation, backend: TBackend): INativeMatch | undefined {
	const kind = o.kind === "message" ? "message" : o.kind === "change" && backend === "codex" ? "change" : "tool";
	const candidates = index.get(kind + ":" + o.id) ?? [];
	if (candidates.length !== 1) return;
	const found = candidates[0]!;
	if (o.name && found.name && backend === "claude" && o.name !== found.name) return;
	if (o.path && (o.kind === "change" || found.paths.length) && !found.paths.some((p) => samePath(p, o.path!))) return;
	if (o.kind === "message" && found.item.text !== o.item.text) return;
	return found;
}

/**
 * 来自多个视角的记录使用来源加位置去重，同一文件相同内容的不同物理行仍各自可查
 * @param item 选中的条目
 * @param line 要追加的原始来源
 */
function attach(item: IEntry, line: IRecordLine): void {
	if (!item.lines.some((v) => v.source === line.source && v.line === line.line && v.block === line.block)) item.lines.push({ ...line });
}

/**
 * 为跨来源关联提供双向入口和可解释的证据，同一次回放不会把原生状态覆盖掉
 * @param projection 只读宿主观察
 * @param native 原生会话快照
 * @param backend 来源类型
 * @param session 经过原生文件身份验证的完整会话号
 * @param fromHost 在宿主页内显示原生行，否则在原生回放旁挂接宿主记录
 */
function connect(projection: IProjection, native: IReplay, backend: TBackend, session: string, fromHost: boolean): void {
	const index = nativeIndex(native, backend, session);
	const host = projection.view;
	const files = new Map(host.files.map((f) => [f.label, f]));
	for (const o of projection.observations) {
		if (o.session !== session || !o.host.startsWith(backend + "~")) continue;
		const n = match(index, o, backend);
		if (!n) continue;
		const item = fromHost ? o.fileEntry ?? o.item : n.item;
		const segmented = o.outer !== session;
		const reason = segmented ? "SDK 初始化限定的跨会话候选" : "同会话";
		const by = o.kind === "message" ? "消息 ID 与拼接文本" : o.kind === "change" ? "变更键与文件路径" : "工具 ID";
		const equal = o.patch?.length && isDeepStrictEqual(n.patch, o.patch) ? "，非空补丁一致" : "";
		let why = reason + " · " + by + equal + "。";
		if (backend === "codex" && o.kind === "change" && o.path && o.patch) {
			const detail = coverage(n.item, o.path, o.patch);
			if (detail) why += (fromHost ? "原生 L" + n.item.lines[0]!.line : win32.basename(o.path)) + " 的" + detail;
		}
		if (!item.note?.includes(why)) item.note = (item.note ?? "") + why;
		if (fromHost) {
			const source = addSource(host, { ...n.source, label: "N" + (host.files.length + 1), agent: undefined });
			for (const line of n.item.lines) attach(item, { ...line, source, label: "原生" + line.label });
			const ref = n.item.lines[0]!;
			const target = backend === "claude" && n.source.agent ? session + "~" + n.source.thread : session;
			const where = (backend === "claude" && n.source.agent ? "A" : n.source.label) + ":" + ref.line;
			jump(item, (backend === "claude" ? "Claude" : "Codex") + " · " + where, target,
				where + (ref.block !== undefined ? "[" + ref.block + "]" : ""), backend);
			if (o.init) attach(item, o.init);
			for (const tab of o.related ?? []) attach(item, tab);
		} else {
			const refs = [...o.item.lines, ...(o.related ?? [])];
			if (o.init) refs.push(o.init);
			for (const tab of refs) {
				const file = files.get(tab.source || o.source);
				if (!file) continue;
				const source = addSource(native, file);
				attach(item, { ...tab, source, label: (o.history ? "历史 " : "UED ") + tab.label });
			}
			const first = o.item.lines[0]!;
			jump(item, "UED · " + (o.history ? "历史回放" : o.kind === "change" ? "文件批次" : o.source),
				o.kind === "change" ? backend + "~" + session : o.host, o.source + ":" + first.line);
		}
	}
}

/**
 * 从 UED 入口打开单个会话，原生来源不唯一时仍允许核对宿主自身的记录
 * @param context 候选库
 * @param target 目录中已枚举的宿主键
 * @param sessions Codex 原生根目录
 * @param claudeHome 可选 Claude 根目录
 * @param stamps 文件元数据
 */
export function buildHostReplay(context: IHostSources, target: string, sessions: string, claudeHome: string | undefined,
	stamps: Map<string, string>): IReplay {
	const result = project(context, target, stamps);
	const [backend, outer] = target.split("~");
	if (!outer || (backend !== "claude" && backend !== "codex")) return result.view;
	const candidates = new Set([outer, ...result.observations.map((o) => o.session)]);
	if (candidates.size > 4) {
		const first = result.view.rounds[0]?.entries[0];
		if (first) first.note = (first.note ?? "") + "本次仅核验前 4 个原生会话，其他会话保留宿主观察。";
	}
	for (const session of [...candidates].slice(0, 4)) {
		const first = result.view.rounds[0]?.entries[0];
		try {
			const hints = context.history.filter((r) => r.id === backend + "~" + session && r.transcript).map((r) => r.transcript!);
			const native = readNative(backend, session, sessions, claudeHome, hints, stamps);
			if (!native) {
				if (first) first.note = (first.note ?? "") + "未找到可核验的原生来源。";
				continue;
			}
			if (first) jump(first, "打开原生会话", session, "", backend);
			connect(result, native, backend, session, true);
		} catch (cause) {
			if (cause instanceof ReadFailure && cause.message === "changed") throw cause;
			if (first) {
				first.kind = "ued_gap";
				first.note = (first.note ?? "") + "原生文件身份冲突、损坏或超过读取上限，已隔离，保留宿主观察。";
			}
		}
	}
	return result.view;
}

/**
 * 原生时间线先独立重建，再按调用对象补充 UED 观察，缺少宿主时不影响原生回放
 * @param replay 原生时间线
 * @param context 该会话相关的窗口及宿主清单
 * @param backend 原生来源
 * @param id 主线程或子流目录 ID
 * @param stamps 快照消费的原件版本
 */
export function observeNative(replay: IReplay, context: IHostSources, backend: TBackend, id: string, stamps: Map<string, string>): void {
	const session = id.split("~")[0]!;
	if (!context.logs.length && !context.changes.includes(session)) return;
	const result = project(context, backend + "~" + session, stamps);
	connect(result, replay, backend, session, false);
}
