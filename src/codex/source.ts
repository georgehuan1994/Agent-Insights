import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { history, localStart } from "./reconstruct.js";
import { ReadFailure, readSnapshot, rolloutFilename, type Rollout } from "./rollout.js";

export interface SourceFile {
	/** 主分支按顺序标为 A、B 等，直属子代理标为 S1、S2 等 */
	label: string;
	/** 用于定位原件的本机绝对路径 */
	path: string;
	/** 主分支仅含所选分叉前缀，子文件保留原始行号和继承边界 */
	file: Rollout;
	/** 第 n 行对应下标 n - 1，保留原始空白并去除行结束符 */
	raw: string[];
	/** 文件读取前后保持一致的元数据，仅供服务端检测磁盘变更 */
	stamp?: string;
}

interface FileIndex {
	/** history_base 引用的物理文件 ID，保留冲突候选 */
	physical: Map<string, string[]>;
	/** 线程 ID 可能对应多个物理文件 */
	threads: Map<string, string[]>;
	/** DB 不可用时可由所属目录判断归档状态 */
	archived: Set<string>;
}

/**
 * 逐层枚举真实目录下的普通文件，不跟随符号链接或 Windows 目录联接
 * @param root 文件根目录
 * @param index 两个来源共用的物理索引
 * @param archived 当前目录是否属于归档
 */
function scanDirectory(root: string, index: FileIndex, archived: boolean): void {
	let entries: Dirent[];
	try {
		if (!lstatSync(root).isDirectory()) return;
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		// 某个日期目录可能刚被移走或不可访问，不应丢掉其他目录
		return;
	}
	for (const entry of entries) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) scanDirectory(path, index, archived);
		if (!entry.isFile()) continue;
		const match = rolloutFilename.exec(entry.name);
		if (!match?.[1]) continue;
		const thread = match[1];
		const id = match[2] ?? thread;
		index.physical.set(id, [...(index.physical.get(id) ?? []), path]);
		index.threads.set(thread, [...(index.threads.get(thread) ?? []), path]);
		if (archived) index.archived.add(path);
	}
}

/**
 * 只读文件名，兼顾普通目录和归档目录之间的跨文件引用
 * @param sessions 本机 Codex 的 sessions 目录
 */
export function scanRollouts(sessions: string): FileIndex {
	const root = resolve(sessions);
	const index: FileIndex = { physical: new Map(), threads: new Map(), archived: new Set() };
	scanDirectory(root, index, false);
	if (basename(root) === "sessions") {
		scanDirectory(join(dirname(root), "archived_sessions"), index, true);
	}
	return index;
}

/**
 * 缺失或冲突时禁止按最近修改时间猜测分支
 * @param paths 指定 ID 的全部匹配路径
 */
function unique(paths?: string[]): string {
	if (!paths?.[0]) throw new ReadFailure("missing-rollout");
	if (paths.length !== 1) throw new ReadFailure("duplicate-rollout");
	return paths[0];
}

/**
 * 从当前线程 ID 查找唯一的本机文件
 * @param sessions 本机 Codex 的 sessions 目录
 * @param id 逻辑线程 ID
 */
export function findRollout(sessions: string, id: string): string {
	return unique(scanRollouts(sessions).threads.get(id));
}

/**
 * 只检查未解压的磁盘文件元数据，文件移走、非常规文件或不可访问时返回空值
 * @param path 经过目录匹配的本机文件
 */
export function sourceStamp(path: string): string {
	try {
		const st = lstatSync(path, { bigint: true });
		if (st.isFile()) return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
	} catch {
		return "";
	}
	return "";
}

/**
 * 只从已成功解码的行提取原文，忽略未完成的末行
 * @param path 本机绝对路径
 * @param end 父级分支排他字节偏移
 */
function readSource(path: string, end?: number): SourceFile {
	const stamp = sourceStamp(path);
	if (!stamp) throw new ReadFailure("missing-rollout");
	const { file, raw } = readSnapshot(path, end);
	if (sourceStamp(path) !== stamp) throw new ReadFailure("changed");
	const lines: string[] = [];
	let start = 0;
	for (const row of file.rows) {
		lines.push(raw.toString("utf8", start, row.end).replace(/\r?\n$/, ""));
		start = row.end;
	}
	return { label: "", path, file, raw: lines, stamp };
}

/**
 * 只接纳首行确认直属关系的子代理，交互对象可能是兄弟线程
 * @param main 按分支顺序排列的文件
 * @param threads 逻辑线程到文件路径的候选表
 */
function* children(main: SourceFile[], threads: Map<string, string[]>): Generator<SourceFile> {
	let count = 0;
	const seen = new Set<string>();
	// 主分支之间的交互不能让已截断的父文件再次被整份读入
	for (const { file } of main) seen.add(file.thread);
	for (const { file } of main) {
		for (const row of file.rows.slice(localStart(file))) {
			if (!row.peer || (row.owner && row.owner !== file.thread) || seen.has(row.peer)) continue;
			const paths = threads.get(row.peer);
			if (!paths?.[0] || paths.length !== 1) continue;
			let child: SourceFile;
			try {
				child = readSource(paths[0]);
			} catch (error) {
				// 保留主文件中的活动条目，单个子文件损坏不妨碍主线程阅读
				if (error instanceof ReadFailure) continue;
				throw error;
			}
			if (child.file.parent !== file.thread) continue;
			seen.add(row.peer);
			child.label = "S" + (++count);
			yield child;
		}
	}
}

/**
 * 为较长的分叉链继续分配 AA、AB 等可读标识
 * @param position 从 1 开始的分支顺序
 */
function label(position: number): string {
	let value = "";
	while (position > 0) {
		position--;
		value = String.fromCharCode(65 + position % 26) + value;
		position = Math.floor(position / 26);
	}
	return value;
}

/**
 * 以同一份目录快照装配指定分支与有直接证据的子代理
 * @param path 用户选定的末端 rollout 路径
 * @param files 父级物理文件与子代理候选表
 */
function* assemble(path: string, files: FileIndex): Generator<SourceFile> {
	const tip = readSource(path);
	const { physical, threads } = files;
	const sources = new Map<string, SourceFile>();
	const index = new Map<string, Rollout[]>();
	let current = tip;
	for (;;) {
		sources.set(current.file.id, current);
		index.set(current.file.id, [current.file]);
		const base = current.file.base;
		if (!base || sources.has(base.source)) break;
		current = readSource(unique(physical.get(base.source)), base.offset);
	}
	// 除字节边界外，还必须核对父子文件两侧的 ordinal、物理 ID 及引用环
	const segments = history(tip.file, index);
	if (!segments) throw new ReadFailure("invalid-history");
	const main: SourceFile[] = [];
	for (const { file, length } of segments) {
		const source = sources.get(file.id);
		if (!source || source.raw.length !== length) throw new ReadFailure("invalid-history");
		source.label = label(main.length + 1);
		main.push(source);
	}
	// 先完整校验主链，再逐个提供子文件，解析大量子代理时不同时持有全部历史前缀
	yield* main;
	yield* children(main, threads);
}

/**
 * 离线导出允许用户显式指定目录外的末端文件
 * @param path 用户指定的末端文件路径
 * @param sessions 父级物理文件与子代理所在的 sessions 目录
 */
export function loadSession(path: string, sessions: string): SourceFile[] {
	return [...assemble(resolve(path), scanRollouts(sessions))];
}

/**
 * Web 端仅接收来自本机目录白名单且物理 ID 唯一的末端，解析前重新核验
 * @param path 服务端根据目录索引找到的文件路径
 * @param sessions 当前 Codex 的 sessions 根目录
 */
export function iterateLocalSession(path: string, sessions: string): Iterable<SourceFile> {
	const files = scanRollouts(sessions);
	const match = rolloutFilename.exec(basename(path));
	const id = match?.[2] ?? match?.[1];
	if (!id || unique(files.physical.get(id)) !== path) throw new ReadFailure("missing-rollout");
	return assemble(path, files);
}

/**
 * 完整装配需要同时查看所有来源的调用方所需的数据
 * @param path 服务端根据目录索引找到的文件路径
 * @param sessions 当前 Codex 的 sessions 根目录
 */
export function loadLocalSession(path: string, sessions: string): SourceFile[] {
	return [...iterateLocalSession(path, sessions)];
}
