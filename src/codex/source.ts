import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { history, localStart } from "./reconstruct.js";
import { ReadFailure, readSnapshot, rolloutFilename, type IRollout } from "./rollout.js";

/** 回放中单个会话来源的文件信息和逐行原文 */
export interface ISourceFile {
	/** 文件来源标签，主分支按历史顺序编号，如 `A`、`B`，直属子代理如 `S1`、`S2` */
	label: string;

	/**
	 * 来源文件的本机绝对路径
	 * 主分支文件如 `D:\.codex\sessions\2026\01\02\rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl`
	 */
	path: string;

	/** 会话记录和历史边界，父级文件只包含选定分支引用的前缀 */
	file: IRollout;

	/** 去除行结束符的原文列表，第 n 行对应下标 n - 1 */
	raw: string[];

	/** 读取时的文件版本标识，供服务端检测磁盘变更，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamp?: string;
}

/** 按物理文件、逻辑线程和归档状态组织的本机会话索引 */
interface IFileIndex {
	/** 物理文件 ID 到所有候选路径的映射，键取文件名中的最后一个 UUID */
	physical: Map<string, string[]>;

	/** 逻辑线程 ID 到各分支路径的映射，键取文件名中的第一个 UUID */
	threads: Map<string, string[]>;

	/** 归档目录下的会话文件路径集合 */
	archived: Set<string>;
}

/**
 * 递归扫描指定目录并将会话文件加入索引
 * @param root 当前扫描的目录，如 `D:\.codex\archived_sessions`
 * @param index 普通目录和归档目录共用的文件索引
 * @param archived 当前目录是否属于归档
 */
function scanDirectory(root: string, index: IFileIndex, archived: boolean): void {
	let entries: Dirent[];
	try {
		// 只遍历真实目录，避免跟随符号链接或 Windows 目录联接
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

		// 文件名只有一个 ID 时，线程 ID 同时用作物理文件 ID
		const thread = match[1];
		const id = match[2] ?? thread;
		index.physical.set(id, [...(index.physical.get(id) ?? []), path]);
		index.threads.set(thread, [...(index.threads.get(thread) ?? []), path]);
		if (archived) index.archived.add(path);
	}
}

/**
 * 建立本机 Codex 会话文件的路径索引
 * @param sessions 本机 Codex 的会话目录，如 `D:\.codex\sessions`，目录名为 `sessions` 时一并扫描同级归档目录
 */
export function scanRollouts(sessions: string): IFileIndex {
	const root = resolve(sessions);
	const index: IFileIndex = { physical: new Map(), threads: new Map(), archived: new Set() };
	scanDirectory(root, index, false);

	// 标准会话目录和归档目录可能互相引用，使用同一索引解析跨目录的分支
	if (basename(root) === "sessions") {
		scanDirectory(join(dirname(root), "archived_sessions"), index, true);
	}
	return index;
}

/**
 * 获取唯一匹配的会话文件路径，缺失或存在多个候选时抛出读取异常
 * @param paths 指定 ID 的全部匹配路径
 */
function unique(paths?: string[]): string {
	if (!paths?.[0]) throw new ReadFailure("missing-rollout");

	// 多份文件命中同一 ID 时，修改时间无法证明哪一份属于目标分支
	if (paths.length !== 1) throw new ReadFailure("duplicate-rollout");
	return paths[0];
}

/**
 * 根据逻辑线程 ID 查找唯一匹配的本机会话文件路径
 * @param sessions 本机 Codex 的会话目录，如 `D:\.codex\sessions`
 * @param id 逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 */
export function findRollout(sessions: string, id: string): string {
	return unique(scanRollouts(sessions).threads.get(id));
}

/**
 * 根据磁盘文件的身份和元数据生成版本标识
 * @param path 待检查的本机文件路径
 * @returns 由设备号、inode、字节数、修改时间和状态变更时间组成的版本标识，两个时间均以纳秒为单位
 * 普通文件如 `1:42:1024:1767323045000000000:1767323045000000000`，路径不可访问或指向非常规文件时返回空字符串
 */
export function sourceStamp(path: string): string {
	try {
		// 只检查磁盘元数据，轮询时无需读取或解压会话正文
		const st = lstatSync(path, { bigint: true });
		if (st.isFile()) return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
	} catch {
		return "";
	}
	return "";
}

/**
 * 读取会话来源并按记录的字节偏移提取逐行原文
 * @param path 本机绝对路径
 * @param end 父级文件解压后要保留的前缀字节数，省略时读取全文件
 */
function readSource(path: string, end?: number): ISourceFile {
	// 核对读取前后的文件版本，防止关联到同名替换文件
	const stamp = sourceStamp(path);
	if (!stamp) throw new ReadFailure("missing-rollout");
	const { file, raw } = readSnapshot(path, end);
	if (sourceStamp(path) !== stamp) throw new ReadFailure("changed");

	// 只提取成功解码的行，保留原始空白并跳过末尾不完整的记录
	const lines: string[] = [];
	let start = 0;
	for (const row of file.rows) {
		lines.push(raw.toString("utf8", start, row.end).replace(/\r?\n$/, ""));
		start = row.end;
	}
	return { label: "", path, file, raw: lines, stamp };
}

/**
 * 按主分支中的活动顺序逐个读取直属子代理的会话文件
 * @param main 按分支顺序排列的文件
 * @param threads 逻辑线程到文件路径的候选表
 */
function* children(main: ISourceFile[], threads: Map<string, string[]>): Generator<ISourceFile> {
	let count = 0;
	const seen = new Set<string>();

	// 主分支之间的交互不能让已截断的父文件再次被整份读入
	for (const { file } of main) seen.add(file.thread);
	for (const { file } of main) {
		// 只检查各文件的本地活动，避免重复加载继承历史中提到的代理
		for (const row of file.rows.slice(localStart(file))) {
			if (!row.peer || (row.owner && row.owner !== file.thread) || seen.has(row.peer)) continue;
			const paths = threads.get(row.peer);
			if (!paths?.[0] || paths.length !== 1) continue;
			let child: ISourceFile;
			try {
				child = readSource(paths[0]);
			} catch (error) {
				// 保留主文件中的活动条目，单个子文件损坏不妨碍主线程阅读
				if (error instanceof ReadFailure) continue;
				throw error;
			}

			// 交互对象也可能是兄弟线程，必须由子文件首行确认直属关系
			if (child.file.parent !== file.thread) continue;
			seen.add(row.peer);
			child.label = "S" + (++count);
			yield child;
		}
	}
}

/**
 * 将主分支中的文件序号转换为字母标签
 * @param position 从 1 开始的分支顺序
 * @returns 从 `A` 开始的标签，第 26 个为 `Z`，第 27 个为 `AA`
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
 * 按历史顺序生成主分支文件，再逐个提供直属子代理文件
 * @param path 用户选定的末端 rollout 路径
 * @param files 父级物理文件与子代理候选表
 */
function* assemble(path: string, files: IFileIndex): Generator<ISourceFile> {
	const tip = readSource(path);
	const { physical, threads } = files;
	const sources = new Map<string, ISourceFile>();
	const index = new Map<string, IRollout[]>();
	let current = tip;

	// 沿物理引用反向读取父文件，仅保留当前分支继承的字节范围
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
	const main: ISourceFile[] = [];
	for (const { file, length } of segments) {
		const source = sources.get(file.id);
		if (!source || source.raw.length !== length) throw new ReadFailure("invalid-history");
		source.label = label(main.length + 1);
		main.push(source);
	}

	// 主链全部通过校验后再交给调用方，子文件按需读取以减少同时驻留的历史数据
	yield* main;
	yield* children(main, threads);
}

/**
 * 加载离线导出所需的主分支和直属子代理文件
 * @param path 用户指定的末端文件路径
 * 相对路径如 `rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl`
 * @param sessions 查找父级文件和子代理的会话目录，如 `D:\.codex\sessions`
 */
export function loadSession(path: string, sessions: string): ISourceFile[] {
	// 离线导出允许指定目录外的末端文件，父级和子代理仍从本机目录索引中查找
	return [...assemble(resolve(path), scanRollouts(sessions))];
}

/**
 * 为 Web 回放获取本机目录中所选分支的会话文件迭代器
 * @param path 服务端从目录索引选定的分支绝对路径
 * 未压缩文件如 `D:\.codex\sessions\2026\01\02\rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl`
 * @param sessions 本机 Codex 的会话目录，如 `D:\.codex\sessions`
 */
export function iterateLocalSession(path: string, sessions: string): Iterable<ISourceFile> {
	// 重新扫描本机目录，确认物理 ID 仍唯一且路径与服务端选中的文件一致
	const files = scanRollouts(sessions);
	const match = rolloutFilename.exec(basename(path));
	const id = match?.[2] ?? match?.[1];
	if (!id || unique(files.physical.get(id)) !== path) throw new ReadFailure("missing-rollout");
	return assemble(path, files);
}
