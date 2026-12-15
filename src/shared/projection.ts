import type { TDisplayEntry, TDisplayLine, TDisplayOrigin, TDisplayReplay, TDisplayRound,
	TEntry, TOrigin, TRecordLine, TReplay, TRound } from "./replay.js";

/**
 * 将内部记录转换成浏览器可见的原生行或宿主投影
 * @param ref 时间线引用或按行读取的正文
 */
export function projectLine(ref: TRecordLine): TDisplayLine {
	const { source, line, label, raw, masked } = ref;
	const base = { source, line, label, raw, masked };
	switch (ref.sourceKind) {
		case "codex": return { ...base, offset: ref.offset, ordinal: ref.ordinal };
		case "claude": return { ...base, offset: ref.offset, block: ref.block };
		case "window": return { ...base, offset: ref.offset, projected: true };
		case "structured": return { ...base, offset: 0, projected: true, location: ref.location };
	}
}

/**
 * 按事件来源保留可展示的时间、状态与导航信息
 * @param item 时间线中的单个事件
 */
function projectEntry(item: TEntry): TDisplayEntry {
	const { key, kind, title, text, note, links, status } = item;
	const base = { key, kind, title, text, note, links, status, lines: item.lines.map(projectLine) };
	switch (item.origin) {
		case "native": return { ...base, peer: item.peer, time: item.time, duration: item.duration };
		case "window": return { ...base, clock: item.clock, duration: item.duration };
		case "history": return { ...base, time: item.time };
		case "files":
		case "gap": return base;
	}
}

/**
 * 仅在宿主视角输出分组类别和标题
 * @param round 原生轮次或宿主事件分组
 */
function projectRound(round: TRound): TDisplayRound {
	const group = { id: round.id, source: round.source, entries: round.entries.map(projectEntry) };
	return round.role === "host" ? { ...group, kind: round.kind, title: round.title } : group;
}

/**
 * 将各类来源的定位标识映射回既有的 thread 字段
 * @param file 已分配短名的回放来源
 */
function projectOrigin(file: TOrigin): TDisplayOrigin {
	const { label, path, first, last } = file;
	const base = { label, path, first, last };
	switch (file.role) {
		case "window": return { ...base, thread: file.window };
		case "structured": return { ...base, thread: file.key };
		case "agent": return { ...base, thread: file.thread, agent: file.agent };
		case "main":
		case "standalone":
		case "evidence": return { ...base, thread: file.thread };
	}
}

/**
 * 生成 HTTP 与离线页面共用的回放数据，保留 Codex 省略产品标识的约定
 * @param replay 已完成跨来源关联的内部回放
 */
export function projectReplay(replay: TReplay): TDisplayReplay {
	const data = { created: replay.created, files: replay.files.map(projectOrigin), rounds: replay.rounds.map(projectRound) };
	switch (replay.provider) {
		case "codex": return { ...data, version: replay.version };
		case "claude": return { ...data, version: replay.version, provider: "claude", standaloneAgent: replay.standaloneAgent };
		case "ued": return { ...data, version: replay.version, provider: "ued" };
	}
}
