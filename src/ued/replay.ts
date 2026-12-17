import { isDeepStrictEqual } from "node:util";
import { win32 } from "node:path";
import type { TBackend } from "../shared/provider.js";
import { sourceStamp } from "../shared/node/source.js";
import { ReadFailure } from "../shared/node/errors.js";
import type { TEntry, THostReplay, TNativeReplay, TRecordLine, TRound } from "../shared/replay.js";
import { protectLine } from "../shared/privacy.js";
import { readChanges } from "./changes.js";
import { coverage } from "./coverage.js";
import { windowFrames, type IHostSources } from "./catalog.js";
import { addSource, appendWindow, jump, type IToolObservation, type TObservation } from "./observations.js";
import { nativeIndex, readNative, type TNativeMatch } from "./native.js";

/** 从宿主数据构建的回放及其原生关联信息 */
interface IProjection {
	/** 按轮次分组的宿主回放 */
	view: THostReplay;

	/** 可与原生记录匹配的宿主事件 */
	observations: TObservation[];

	/** 查看文件批次的诊断目录键，如 `claude~demo01` 或仅有文件追踪时的 `changes~demo01` */
	changesKey: string;

	/** 各 JSON 来源文件已分配的最后一个展示行号 */
	positions: Map<string, number>;
}

/**
 * 将筛选后的结构化字段转换为可定位的回放来源记录
 * @param result 正在构建的宿主回放
 * @param path 从可信目录枚举出的文件路径
 * @param session 来源所属的宿主标识，历史记录用目录键如 `claude~demo01`，文件变更用外层会话 ID 如 `demo01`
 * @param location 字段在原 JSON 中的位置，内嵌批次如 `data.files[2].batches[0]`，分片批次如 `data.batches[0]`
 * @param label 来源页签的名称，如 `批次 1`
 * @param value 已筛选的记录内容
 */
function field(result: IProjection, path: string, session: string, location: string, label: string, value: unknown): TRecordLine {
	// 为每个文件独立分配展示行号，原始数组位置另存于 location
	const line = (result.positions.get(path) ?? 0) + 1;
	result.positions.set(path, line);
	const source = addSource(result.view, { role: "structured", label: "F" + result.positions.size, path, key: session, first: 1, last: line });

	// 只保存经过遮盖的字段副本，避免根据数组下标重新读取原件
	return { sourceKind: "structured", source, line, location, offset: 0, projected: true, label, ...protectLine(JSON.stringify(value)) };
}

/**
 * 将选中会话的宿主历史记录追加到回放
 * @param context 所选会话的宿主数据来源
 * @param target 所选目录键，如 `claude~demo01`
 * @param result 正在构建的宿主回放
 * @param stamps 快照引用的文件版本表
 */
function appendHistory(context: IHostSources, target: string, result: IProjection, stamps: Map<string, string>): void {
	for (const row of context.history) {
		if (row.id !== target) continue;

		// 在使用目录缓存前复核状态文件版本，防止混用不同快照
		if (sourceStamp(row.path) !== row.stamp) throw new ReadFailure("changed");
		stamps.set(row.path, row.stamp);

		// 同一会话可能出现在多个工作区，按文件和原数组下标分别保留
		const tab = field(result, row.path, target, "acp.sessionHistory.entries[" + row.index + "]", "索引",
			{ sessionIdOnAgent: target.split("~")[1], title: row.name, cwd: row.cwd, lastUsedAt: row.updated, transcriptPath: row.transcript });
		const item: TEntry = { origin: "history", key: tab.source + "-history-" + row.index, title: row.name || "宿主会话", text: row.cwd || target,
			kind: "ued_session", time: row.updated || undefined, lines: [tab], note: "历史索引只证明宿主保存过入口。执行记录以原生来源为准。" };
		result.view.rounds.push({ role: "host", source: tab.source!, id: item.key, title: "工作区历史", kind: "session", entries: [item] });
	}
}

/**
 * 按 Windows 路径规则比较两个文件路径
 * @param a 宿主中的路径
 * @param b 原生记录中的路径
 */
function samePath(a: string, b: string): boolean {
	// 规范化结果仅用于核对同一调用中的路径，不用于读取磁盘文件
	return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

/**
 * 将宿主跟踪的文件和变更批次追加到回放，并关联对应的工具调用
 * @param context 包含变更数据根目录的宿主来源
 * @param target 所选会话目录键，如 `claude~demo01` 或 `changes~demo01`
 * @param outer 持有变更索引的外层会话 ID，如 `demo01`
 * @param result 正在构建的宿主回放
 * @param stamps 快照监测的文件版本表
 */
function appendFiles(context: IHostSources, target: string, outer: string, result: IProjection, stamps: Map<string, string>): void {
	const [backend, selected] = target.split("~");

	// 仅按当前外层会话的工具 ID 建立候选表
	const calls = new Map<string, IToolObservation[]>();
	for (const o of result.observations) {
		if (o.outer === outer && o.kind === "tool") calls.set(o.id, [...(calls.get(o.id) ?? []), o]);
	}
	let round: TRound | undefined;
	for (const file of readChanges(context.home, outer, stamps)) {
		// 从内层会话查看外层索引时，只展示能通过调用 ID 关联的文件
		if (outer !== selected && (!file.available || !file.batches.some((b) => calls.has(b.toolCallId)))) continue;

		// 保留原数组位置和旧版告警的展示字段，索引不可用时不构造虚假文件项
		const { fileIndex, warning } = file;
		const { path = "", origin = "unknown", batchCount = 0, baseline, baselineSource, created, ignored } = file.available ? file : {};
		const { gen, baselineGen } = file.available && file.schemaVersion === 2 ? file : {};
		const watched = origin === "watched";
		const location = file.available ? "data.files[" + fileIndex + "]" : "索引不可用";
		const index = field(result, file.indexPath, outer, location, "文件索引",
			{ path, origin, baseline, baselineSource, created, ignored, batchCount, gen, baselineGen, warning });

		// 每个物理索引单独分组，避免将不同工作区的批次混在一起
		if (!round || round.source !== index.source) {
			round = { role: "host", source: index.source!, kind: "files", id: index.source + "-files", title: "文件追踪 · " + outer.slice(0, 8), entries: [] };
			result.view.rounds.push(round);
		}

		// 区分文件监听和工具变更，监听记录无法证明实际写入者
		const reason = watched ? "文件监听可能同时分发给多个会话，无法证明实际写入者。"
			: "文件批次反映宿主保留的变更范围，不能证明当前磁盘内容或完整撤销效果。";
		const entry: TEntry = { origin: "files", key: index.source + "-file-" + fileIndex,
			kind: warning ? "ued_gap" : watched ? "ued_watch" : "ued_change",
			title: watched ? "监听候选" : !file.available ? "索引缺失" : "文件批次 · " + file.batches.length + " / " + batchCount,
			text: path, lines: [index], status: "基线 " + (baselineSource || "未报告") + (baseline === "null" ? " · 空值" : ""),
			note: (warning ? warning + "。" : "") + reason };
		round.entries.push(entry);
		if (!file.available) continue;
		for (const batch of file.batches) {
			// 批次按实际文件和原始下标定位，内层视图还需逐批核对工具 ID
			if (!file.batchPath || outer !== selected && !calls.has(batch.toolCallId)) continue;
			const pos = (file.schemaVersion === 3 ? location : "data") + ".batches[" + batch.batchIndex + "]";
			const tab = field(result, file.batchPath, outer, pos, "批次 " + (batch.batchIndex + 1), batch);
			tab.masked ||= !!batch.masked;
			entry.lines.push(tab);

			// 文件监听和缺少工具 ID 的批次仅用于展示
			const id = batch.toolCallId;
			if (!id || watched) continue;

			// Explore 派生文档不计作原生写入调用
			if (id.startsWith("explore-result-")) {
				entry.title = "Explore 派生文档";
				entry.note = "宿主整理出的子代理结果，不计为原生 Write。";
				continue;
			}

			// 同一调用 ID 指向多个内层会话时停止关联
			const related = calls.get(id) ?? [];
			const scopes = new Set(related.map((o) => o.session));
			if (scopes.size > 1) {
				entry.note = "同一外层键出现多个内层会话，无法唯一关联。";
				continue;
			}

			// 核对路径后追加批次记录，仅在未遮盖的非空补丁完全一致时标明吻合
			for (const o of related) {
				if (o.path && !samePath(o.path, path)) continue;
				o.item.lines.push({ ...tab, label: "变更批次" });
				o.related = [...(o.related ?? []), index];
				if (o.patch && !batch.masked && isDeepStrictEqual(o.patch, batch.hunks) && batch.hunks.length) {
					o.item.note = (o.item.note ?? "") + "宿主通知与保存的批次补丁吻合。";
				}
			}

			// 逐批保留与原生文件变更关联的线索，列表中的同一文件共享展示条目
			result.observations.push({ kind: "change", host: backend + "~" + outer, source: index.source!, outer,
				session: related[0]?.session ?? outer, id, item: { ...entry, lines: [index, tab] }, path,
				patch: batch.masked ? undefined : batch.hunks, init: related[0]?.init, fileEntry: entry });
		}
	}
}

/**
 * 根据宿主记录构建指定会话或独立窗口的回放
 * @param context 目标相关的历史记录、窗口和变更来源
 * @param target 宿主目录键，如 `claude~demo01` 或 `window~20260102T030405~window-3`
 * @param stamps 快照引用的文件版本表
 */
function project(context: IHostSources, target: string, stamps: Map<string, string>): IProjection {
	const view: THostReplay = { provider: "ued", version: "ACP", created: Date.now(), rounds: [], files: [] };
	const result: IProjection = { view, observations: [], changesKey: target, positions: new Map() };

	// 先组织宿主历史和协议事件，使回放可独立于原生文件查看
	appendHistory(context, target, result, stamps);
	for (const log of context.logs) {
		try {
			const frames = windowFrames(context.home, log);
			stamps.set(log.path, log.stamp);
			appendWindow(view, log, frames, target, result.observations);
			if (frames.length || log.id !== target) continue;
		} catch (cause) {
			// 文件版本变化时终止本次快照，其他读取错误仅影响当前窗口
			if (cause instanceof ReadFailure && cause.message === "changed") throw cause;
		}

		// 日志不可读或所选窗口为空时，保留缺少记录的原因
		const tab = field(result, log.path, target, "日志", "缺口", { available: false });
		view.rounds.push({ role: "host", source: tab.source!, kind: "window", title: "窗口日志", id: log.id, entries: [
			{ origin: "gap", key: log.id, kind: "ued_gap", title: "暂无可读的完整记录", text: "窗口为空、超限或日志不可用", lines: [tab] },
		] });
	}

	// 仅会话视图需要文件批次，同时检查目标会话及其关联的外层会话
	if (!target.startsWith("window~")) {
		const session = target.split("~")[1]!;
		const ids = new Set(result.observations.map((o) => o.outer));
		ids.add(session);

		// 窗口和历史均未收录该会话时，宿主目录只提供独立的文件追踪入口
		if (!context.logs.length && !context.history.length) result.changesKey = "changes~" + session;
		for (const outer of ids) if (context.changes.includes(outer)) appendFiles(context, target, outer, result, stamps);
	}
	return result;
}

/**
 * 为一条宿主事件查找唯一且信息一致的原生记录
 * @param index 已限定会话范围的原生候选索引
 * @param o 待匹配的宿主事件
 * @param backend 所属原生产品
 * @returns 通过核对的唯一候选，没有明确匹配时返回 undefined
 */
function match(index: Map<string, TNativeMatch[]>, o: TObservation, backend: TBackend): TNativeMatch | undefined {
	// Codex 文件变更按变更 ID 查找，Claude Code 文件变更按工具 ID 查找
	const kind = o.kind === "message" ? "message" : o.kind === "change" && backend === "codex" ? "change" : "tool";
	const candidates = index.get(kind + ":" + o.id) ?? [];

	// 同键出现多个候选时放弃匹配，避免依据时间或位置猜测
	if (candidates.length !== 1) return;
	const found = candidates[0]!;

	// 复核工具名称、文件路径和消息全文，拒绝标识相同但内容冲突的记录
	if (o.kind !== "change" && o.name && found.backend === "claude" && found.name && o.name !== found.name) return;
	const path = o.kind === "permission" ? undefined : o.path;
	if (path && (o.kind === "change" || found.paths.length) && !found.paths.some((p) => samePath(p, path))) return;
	if (o.kind === "message" && found.item.text !== o.item.text) return;
	return found;
}

/**
 * 将尚未收录的来源记录附加到回放条目
 * @param item 选中的条目
 * @param line 要追加的原始来源
 */
function attach(item: TEntry, line: TRecordLine): void {
	// 按来源、行号和块号去重，保留内容相同但物理位置不同的记录
	if (!item.lines.some((v) => v.source === line.source && v.line === line.line && v.block === line.block)) item.lines.push({ ...line });
}

/**
 * 在宿主回放和原生回放之间建立关联并补充跳转链接
 * @param projection 宿主回放及可关联的事件
 * @param native 原生会话快照
 * @param backend 来源类型
 * @param session 经原生文件核验的主会话或逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @param fromHost 是否向宿主回放添加原生记录，为假时向原生回放添加宿主记录
 */
function connect(projection: IProjection, native: TNativeReplay, backend: TBackend, session: string, fromHost: boolean): void {
	const index = nativeIndex(native, session);
	const host = projection.view;
	const files = new Map(host.files.map((f) => [f.label, f]));
	for (const o of projection.observations) {
		// 在已确定的后端和会话内匹配宿主事件
		if (o.session !== session || !o.host.startsWith(backend + "~")) continue;
		const n = match(index, o, backend);
		if (!n) continue;

		// 将证据添加到当前浏览的一侧，宿主文件条目汇总各批次信息
		const item = fromHost ? (o.kind === "change" ? o.fileEntry : o.item) : n.item;
		const related = o.kind === "tool" ? o.related ?? [] : [];

		// 区分同会话和 SDK 映射的跨会话关联，并记录匹配依据
		const segmented = o.outer !== session;
		const reason = segmented ? "SDK 初始化限定的跨会话候选" : "同会话";
		const by = o.kind === "message" ? "消息 ID 与拼接文本" : o.kind === "change" ? "变更键与文件路径" : "工具 ID";
		const equal = n.backend === "claude" && o.kind !== "permission" && o.patch?.length && isDeepStrictEqual(n.patch, o.patch) ? "，非空补丁一致" : "";
		let why = reason + " · " + by + equal + "。";

		// 对 Codex 批次额外核对它覆盖了原生补丁的哪一段
		if (backend === "codex" && o.kind === "change" && o.path && o.patch) {
			const detail = coverage(n.item, o.path, o.patch);
			if (detail) why += (fromHost ? "原生 L" + n.item.lines[0]!.line : win32.basename(o.path)) + " 的" + detail;
		}
		if (!item.note?.includes(why)) item.note = (item.note ?? "") + why;
		if (fromHost) {
			// 在宿主回放中登记原生文件并附上对应记录
			const { path, thread, first, last } = n.source;
			const source = addSource(host, { role: "evidence", label: "N" + (host.files.length + 1), path, thread, first, last });
			for (const line of n.item.lines) attach(item, { ...line, source, label: "原生" + line.label });

			// Claude Code 子代理使用独立入口，定位时保留物理行和内容块下标
			const ref = n.item.lines[0]!;
			const target = backend === "claude" && n.source.agent ? session + "~" + n.source.thread : session;
			const where = (backend === "claude" && n.source.agent ? "A" : n.source.label) + ":" + ref.line;
			jump(item, (backend === "claude" ? "Claude" : "Codex") + " · " + where, target,
				where + (ref.block !== undefined ? "[" + ref.block + "]" : ""), backend);

			// 同时附上 SDK 初始化映射和相关索引，便于核对跨来源关联
			if (o.init) attach(item, o.init);
			for (const tab of related) attach(item, tab);
		} else {
			// 原生回放只补充宿主来源记录和链接，保留原有执行状态
			const history = o.kind !== "change" && o.history;
			const refs = [...o.item.lines, ...related];
			if (o.init) refs.push(o.init);
			for (const tab of refs) {
				const file = files.get(tab.source || o.source);
				if (!file) continue;
				const source = addSource(native, file);
				attach(item, { ...tab, source, label: (history ? "历史 " : "UED ") + tab.label });
			}

			// 文件观察依次保存索引和批次，分片存储时批次还可能来自另一份文件
			const ref = o.item.lines[o.kind === "change" ? 1 : 0]!;
			const at = (ref.source ?? o.source) + ":" + ref.line;

			// 同一原生条目只在首个入口显示完整提示，后续链接按事件和位置区分
			const prefix = item.links?.length ? "" : "查看 UED 诊断 · ";
			const label = history ? "历史回放 " : o.kind === "change" ? "文件批次 " : o.kind === "permission" ? "权限 " : "";
			jump(item, prefix + label + at, o.kind === "change" ? projection.changesKey : o.host, at);
		}
	}
}

/**
 * 构建 UED 会话或窗口回放，并为支持的会话补充原生记录
 * @param context 可供当前回放使用的宿主数据来源
 * @param target 已枚举的宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3`
 * @param sessions Codex 原生会话根目录，如 `D:\.codex\sessions`
 * @param claudeHome 可选的 Claude Code 根目录，如 `D:\.claude`
 * @param stamps 快照引用的文件版本表
 */
export function buildHostReplay(context: IHostSources, target: string, sessions: string, claudeHome: string | undefined,
	stamps: Map<string, string>): THostReplay {
	const result = project(context, target, stamps);
	const [backend, outer] = target.split("~");

	// 独立窗口和仅有文件追踪的入口直接返回宿主记录
	if (!outer || (backend !== "claude" && backend !== "codex")) return result.view;

	// 优先核验所选会话，再补查内层会话，单次最多核验四个
	const candidates = new Set([outer, ...result.observations.map((o) => o.session)]);
	if (candidates.size > 4) {
		const first = result.view.rounds[0]?.entries[0];
		if (first) first.note = (first.note ?? "") + "本次仅核验前 4 个原生会话，其他会话保留宿主观察。";
	}
	for (const session of [...candidates].slice(0, 4)) {
		const first = result.view.rounds[0]?.entries[0];
		try {
			// 仅使用同后端、同会话的历史路径提示核对原生文件名
			const hints = context.history.filter((r) => r.id === backend + "~" + session && r.transcript).map((r) => r.transcript!);
			const native = readNative(backend, session, sessions, claudeHome, hints, stamps);
			if (!native) {
				if (first) first.note = (first.note ?? "") + "未找到可核验的原生来源。";
				continue;
			}
			if (first) jump(first, "打开原生会话", session, "", backend);
			connect(result, native, backend, session, true);
		} catch (cause) {
			// 版本变化时中止快照，其他冲突只隔离该原生来源并保留宿主记录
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
 * 为已构建的原生回放补充同一会话的宿主记录
 * @param replay 原生时间线
 * @param context 该会话相关的窗口及宿主清单
 * @param backend 原生会话所属的后端
 * @param id 原生会话目录 ID，Claude Code 子代理如 `123e4567-e89b-12d3-a456-426614174000~demo01`
 * @param stamps 快照引用的文件版本表
 */
export function observeNative(replay: TNativeReplay, context: IHostSources, backend: TBackend, id: string, stamps: Map<string, string>): void {
	// 原生子代理沿用主会话的宿主记录
	const session = id.split("~")[0]!;

	// 缺少相关日志和文件变更时直接保留原生回放
	if (!context.logs.length && !context.changes.includes(session)) return;
	const result = project(context, backend + "~" + session, stamps);
	connect(result, replay, backend, session, false);
}
