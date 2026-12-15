import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Dirent, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { sourceStamp } from "../shared/node/source.js";
import { protectLine } from "../shared/privacy.js";

/** 一个存储范围内会话文件变更索引的位置和更新时间 */
export interface IChangeIndex {
	/** 变更所属的 UED 会话 ID，不含后端前缀，如 `demo01` */
	session: string;

	/** 变更索引的绝对路径，索引缺失时指向清单，如 `D:\Universe Editor\session-changes\global\manifest.json` */
	path: string;

	/** 来源文件最后修改的时间戳，单位为毫秒 */
	updated: number;
}

/** UED 记录的一批文件补丁及其工具关联信息 */
export interface IChangeBatch {
	/** 批次在原始 batches 数组中的下标，从 0 开始 */
	batchIndex: number;

	/** 宿主记录的变更标识，无效时为空字符串，工具调用如 `call_demo01`，派生文档如 `explore-result-demo01` */
	toolCallId: string;

	/** 包含变更坐标和已过滤文本的补丁段列表，段内的 `lines` 如 `["-old","+new"]` */
	hunks: unknown[];

	/** 该批次是否创建文件 */
	created?: boolean;

	/** 批次是否含被遮盖的内容或被省略的无效补丁段 */
	masked?: boolean;
}

/** 已成功解析的变更索引中的一个文件，文件项自身仍可能有告警 */
interface IIndexedFile {
	/** 已确认索引版本和会话身份 */
	available: true;

	/** 工作区文件路径，仅用于展示和比对，如 `D:\Projects\demo\app.ts` */
	path: string;

	/**
	 * 索引文件的绝对路径
	 * 分片索引如 `D:\Universe Editor\session-changes\global\sessions\a2fe121620c72cf2ceb0780753168023\index.json`
	 */
	indexPath: string;

	/** 文件在原始 files 数组中的下标，从 0 开始 */
	fileIndex: number;

	/** 变更来源，文件监听为 `watched`，工具操作为 `agent`，无法识别时为 `unknown` */
	origin: "agent" | "watched" | "unknown";

	/** 基线状态，区分存在文本、明确为空和未声明 */
	baseline?: "text" | "null";

	/** 宿主声明的基线来源，取值为 `reported` 或 `git` */
	baselineSource?: "reported" | "git";

	/** 宿主是否将文件标记为新建 */
	created?: boolean;

	/** 宿主是否已忽略该监听项 */
	ignored?: boolean;

	/** 索引声明的批次数，可能与实际读取的数量不同 */
	batchCount: number;

	/** 批次分片或单文件索引的绝对路径，分片相对索引目录的部分如 `files\0fd3fe479b5749ef35c143d3dee893cf.g7.json` */
	batchPath?: string;

	/** 按原始顺序保留的可读取批次 */
	batches: IChangeBatch[];

	/** 读取文件变更时发现的异常说明 */
	warning?: string;
}

/** 版本 2 索引分别引用基线和批次分片 */
interface IShardedFile extends IIndexedFile {
	/** 分片存储版本 */
	schemaVersion: 2;

	/** 文本基线分片的绝对路径，相对索引目录的部分如 `baselines\0fd3fe479b5749ef35c143d3dee893cf.b2.json` */
	baselinePath?: string;

	/** 基线分片的版本标识，独立于批次版本，如 `b2` */
	baselineGen?: string;

	/** 批次分片的版本标识，如 `g7` */
	gen?: string;
}

/** 版本 3 索引将基线和批次内嵌在同一文件中 */
interface IInlineFile extends IIndexedFile {
	/** 单文件存储版本 */
	schemaVersion: 3;
}

/** 文件变更条目或无法读取整个索引时的告警 */
export type TChangeFile = IShardedFile | IInlineFile | {
	/** 缺少可用的会话变更索引 */
	available: false;

	/** 不可用的索引文件路径，索引缺失时指向声明它的清单 */
	indexPath: string;

	/** 无法定位到单个文件时保留的特殊下标 */
	fileIndex: -1;

	/** 提示索引不可用的原因 */
	warning: string;
};

/** 变更清单或索引中尚未校验各字段的 JSON 对象 */
type TRow = Record<string, unknown>;

/** 一次枚举或会话读取可用的剩余容量 */
interface IBudget {
	/** 还可解码的字节数 */
	bytes: number;

	/** 还可展开的文件项数 */
	files: number;
}

/** 单个 JSON 文件的最大读取字节数 */
const maxDocument = 16 * 1024 * 1024;

/** 分片版本标识允许的字符和长度 */
const generation = /^[0-9a-z]{1,32}$/;

/** 索引文件名中的 32 位十六进制摘要格式 */
const shard = /^[a-f0-9]{32}$/;

/** 可用于查找变更记录的会话 ID 格式 */
const sessionId = /^[a-zA-Z0-9_-]{1,140}$/;

/**
 * 将 JSON 值作为字段表读取，非对象或数组返回空表
 * @param value JSON 解析值
 */
function row(value: unknown): TRow {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TRow : {};
}

/**
 * 校验可用于展示或关联的文本，无效时返回空字符串
 * @param value 候选文件路径、会话标识或工具标识
 * @param limit 允许的最大 UTF-16 码元数
 */
function label(value: unknown, limit: number): string {
	// 拒绝空值、超长文本以及含控制字符或方向控制符的字符串
	if (typeof value !== "string" || !value.length || value.length > limit || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) return "";

	// 检出敏感内容时舍弃整个字段，避免用被遮盖的值做关联
	return protectLine(JSON.stringify({ value })).masked ? "" : value;
}

/**
 * 计算定位变更索引或分片所需的 32 位十六进制摘要
 * @param key 用于计算摘要的原始标识，路径键如 `file:///D:/Projects/demo/app.ts`，会话 ID 如 `demo01`
 * @returns SHA-256 摘要的前 32 个十六进制字符，`demo01` 对应 `a2fe121620c72cf2ceb0780753168023`
 */
function digest(key: string): string {
	// 按原始 UTF-8 字节计算摘要，保留大小写和路径分隔符的差异
	return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/**
 * 检查目录是否存在并校验其真实路径
 * @param path 已由固定层级和受限文件名拼出的绝对路径
 * @returns 目录存在且路径合法时返回 true，目录缺失时返回 false，路径非法时抛出异常
 */
function directory(path: string): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return false;

	// realpath 同时展开每一层父目录，不能只核对最后一级目录的类型
	// Windows 临时目录有时以 8.3 短名提供，原生结果不一致时再逐级解析联接
	if (!stat.isDirectory() || relative(path, realpathSync.native(path)) && relative(path, realpathSync(path))) {
		throw new Error("invalid-directory");
	}
	return true;
}

/**
 * 列出存储目录的直接子项，不可访问时返回空数组
 * @param path 固定范围目录
 */
function children(path: string): Dirent[] {
	try {
		return directory(path) ? readdirSync(path, { withFileTypes: true }) : [];
	} catch {
		// 单个目录访问失败时继续处理其他工作区
		return [];
	}
}

/**
 * 读取并校验普通文件的元数据，路径不存在时返回 undefined
 * @param path 受限文件路径
 */
function metadata(path: string): Stats | undefined {
	if (!directory(dirname(path))) return;
	const stat = lstatSync(path, { throwIfNoEntry: false });

	// 目录、符号链接和具有多个硬链接的文件都不能作为来源
	if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("invalid-source");
	return stat;
}

/**
 * 读取文件元数据并登记快照版本
 * @param path 待检查的索引或分片路径
 * @param stamps 当前快照的变更检测表
 */
function observe(path: string, stamps?: Map<string, string>): Stats | undefined {
	const stat = metadata(path);

	// 为缺失的分片保留空标记，文件回补后也能触发刷新
	if (stamps) stamps.set(path, stat ? sourceStamp(path) : "");
	return stat;
}

/**
 * 在剩余容量内读取并解析一份变更记录 JSON 文件
 * @param path 待读取的清单、索引或分片路径
 * @param budget 单次读取剩余容量
 * @param stamps 可选的快照变更检测表
 */
function document(path: string, budget: IBudget, stamps?: Map<string, string>): TRow {
	// 记录读取前的文件版本，包括尚未出现的分片
	const stat = metadata(path);
	const stamp = stat ? sourceStamp(path) : "";
	stamps?.set(path, stamp);

	// 同时检查单文件大小和本次读取的总额度
	if (!stat || !stamp || stat.size > maxDocument || stat.size > budget.bytes) throw new Error("missing-or-large");
	budget.bytes -= stat.size;
	const fd = openSync(path, "r");
	try {
		// 核对已打开文件的设备号、文件号、链接数和大小，防止读取被替换的文件
		const opened = fstatSync(fd);
		if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size) {
			throw new Error("changed");
		}

		// 按原始大小分次填满缓冲区，提前到达文件末尾视为文件已变化
		const bytes = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!n) throw new Error("changed");
			offset += n;
		}

		// 读取完成后再次核对文件版本，并拒绝无效的 UTF-8 数据
		if (!metadata(path) || sourceStamp(path) !== stamp) throw new Error("changed");
		return row(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} finally {
		closeSync(fd);
	}
}

/**
 * 列出全局和各工作区的变更存储目录
 * @param home UED 配置根目录
 */
function scopes(home: string): string[] {
	const root = resolve(home, "session-changes");
	const paths: string[] = [];

	// 只接受实际枚举到的合法目录名，避免把会话标识当作相对路径
	for (const entry of children(root)) {
		if (entry.isDirectory() && /^[\w-]{1,128}$/.test(entry.name)) paths.push(join(root, entry.name));
	}
	return paths;
}

/**
 * 从清单建立会话 ID 摘要到原始 ID 的映射
 * @param scope 当前 UED 变更存储目录，如 `D:\Universe Editor\session-changes\global`
 * @param budget 本次枚举共享的读取额度
 */
function manifest(scope: string, budget: IBudget): Map<string, string> {
	const sessions = new Map<string, string>();
	try {
		const data = row(document(join(scope, "manifest.json"), budget).manifest);

		// 只处理版本受支持且会话数未超限的清单
		if (data.schemaVersion === 1 && Array.isArray(data.sessions) && data.sessions.length <= 10000) {
			for (const entry of data.sessions) {
				// 以有效 ID 的摘要为键，与磁盘上的索引文件名对应
				const session = label(row(entry).sessionId, 1024);
				if (sessionId.test(session)) sessions.set(digest(session), session);
			}
		}
	} catch {
		// 目录元数据可能在新索引写入后才更新，损坏时退回已验证的索引
	}
	return sessions;
}

/**
 * 根据会话 ID 的摘要查找变更索引路径
 * @param root 当前范围的会话索引目录，如 `D:\Universe Editor\session-changes\global\sessions`
 * @param hash 会话 ID 摘要，如 `a2fe121620c72cf2ceb0780753168023`
 * @param stamps 跟踪索引位置和版本变化的快照标记表
 * @returns 已找到的索引路径，两种布局都不存在时返回 undefined
 */
function candidate(root: string, hash: string, stamps?: Map<string, string>): string | undefined {
	if (!directory(root)) return;

	// 优先选取分片索引，即使后续解析失败也不改读旧的单文件
	const index = join(root, hash, "index.json");
	if (observe(index, stamps)) return index;

	// 仅在分片索引缺失时尝试旧布局
	const legacy = join(root, hash + ".json");
	if (observe(legacy, stamps)) return legacy;
}

/**
 * 列出所有存储范围中可定位的会话变更索引
 * @param home UED 数据根目录，如 `D:\Universe Editor`
 */
export function listChanges(home: string): IChangeIndex[] {
	const result: IChangeIndex[] = [];
	const budget: IBudget = { bytes: maxDocument * 4, files: 0 };

	// 各工作区分别枚举，相同会话 ID 在不同工作区的索引都要保留
	for (const scope of scopes(home)) {
		const root = join(scope, "sessions");
		const sessions = manifest(scope, budget);

		// 合并清单和实际目录中的摘要，补上尚未写入清单的会话
		const hashes = new Set(sessions.keys());
		for (const child of children(root)) {
			const hash = child.isDirectory() ? child.name : child.isFile() && child.name.endsWith(".json") ? child.name.slice(0, -5) : "";
			if (shard.test(hash)) hashes.add(hash);
		}
		for (const hash of hashes) {
			try {
				// 仅有清单引用时使用真实的清单路径，避免虚构一份 v2 索引
				const path = candidate(root, hash) ?? (sessions.has(hash) ? join(scope, "manifest.json") : undefined);
				if (!path) continue;

				// 仅在清单缺少 ID 时读取索引，并核对其摘要与文件名是否一致
				const session = sessions.get(hash) ?? label(row(document(path, budget).data).sessionId, 1024);
				const stat = metadata(path);
				if (stat && sessionId.test(session) && digest(session) === hash) result.push({ session, path, updated: Math.floor(stat.mtimeMs) });
			} catch {
				// 单个索引损坏不阻断其它来源的会话目录
				continue;
			}
		}
	}
	return result;
}

/**
 * 为文件追加一条不重复的告警
 * @param file 所属文件项
 * @param reason 可公开的固定提示
 */
function warn(file: IIndexedFile, reason: string): void {
	if (!file.warning?.includes(reason)) file.warning = file.warning ? file.warning + "、" + reason : reason;
}

/**
 * 校验并过滤一个补丁段，再将其添加到批次
 * @param value 原始补丁段
 * @param batch 需要记录遮盖状态的批次
 * @returns 补丁段是否已加入批次，整段遮盖仍算成功
 */
function hunk(value: unknown, batch: IChangeBatch): boolean {
	const { oldStart, oldLines, newStart, newLines, lines } = row(value);

	// 补丁两侧的起始行和行数都必须是非负安全整数
	for (const n of [oldStart, oldLines, newStart, newLines]) {
		if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return false;
	}
	if (!Array.isArray(lines) || lines.length > 250000) return false;

	// 凭据字段在补丁里只是普通字符串，遇到多行私钥或凭据赋值时整段遮盖
	const sensitive = /-----[A-Z ]*PRIVATE KEY-----|(?:password|authorization|cookie|api[_-]?key|access_token|refresh_token)["']?\s*[:=]/i;
	let redact = false;
	for (const line of lines) {
		if (typeof line !== "string") return false;
		if (sensitive.test(line)) redact = true;
	}

	// 整段遮盖时保留坐标，便于定位变更范围
	if (redact) {
		batch.masked = true;
		batch.hunks.push({ oldStart, oldLines, newStart, newLines, lines: ["〔补丁内容已遮盖〕"] });
		return true;
	}

	// 只将坐标和补丁行交给通用遮盖逻辑，丢弃原对象中的额外字段
	const cleaned = protectLine(JSON.stringify({ oldStart, oldLines, newStart, newLines, lines }));
	if (cleaned.masked) batch.masked = true;
	batch.hunks.push(JSON.parse(cleaned.raw));
	return true;
}

/**
 * 按原始顺序解析并收集文件的变更批次
 * @param file 已验证的索引项
 * @param source 分片或单文件中的批次数组
 */
function batches(file: IIndexedFile, source: unknown): void {
	// 数组缺失或超限时停止展开，数量不符时仍保留现有批次
	if (!Array.isArray(source)) return warn(file, "缺少批次数组");
	if (source.length > 10000) return warn(file, "批次过多");
	if (source.length !== file.batchCount) warn(file, "批次数量不符");
	for (const [batchIndex, entry] of source.entries()) {
		const data = row(entry);
		if (!Array.isArray(data.hunks) || data.hunks.length > 10000) {
			warn(file, "批次格式无效");
			continue;
		}

		// 缺少工具 ID 时保留批次下标，不根据相邻批次推断关联
		const batch: IChangeBatch = { batchIndex, toolCallId: label(data.toolCallId, 1024), hunks: [] };
		if (!batch.toolCallId) warn(file, "缺少可用的工具 ID");
		if (typeof data.created === "boolean") batch.created = data.created;
		for (const block of data.hunks) {
			if (!hunk(block, batch)) {
				// 仅余部分片段时不允许与其它来源做完整相等比对
				batch.masked = true;
				warn(file, "补丁格式无效");
			}
		}

		// 创建空文件时可以没有补丁内容
		if (!batch.hunks.length && !batch.created) warn(file, "缺少补丁内容");
		file.batches.push(batch);
	}
}

/**
 * 读取分片索引中文件的基线信息和补丁批次
 * @param file UED 文件来源及展示结果
 * @param item 当前 files 下标的原始索引项
 * @param budget 本次读取剩余的字节数和文件数
 * @param stamps 本次会话的文件元数据标记
 */
function fragments(file: IShardedFile, item: TRow, budget: IBudget, stamps: Map<string, string>): void {
	// 先验证路径键，再用原值的摘要构造分片名
	if (typeof item.key !== "string" || !item.key || item.key.length > 8192 || item.key.includes("\0")) {
		return warn(file, "路径键无效");
	}
	const root = dirname(file.indexPath);
	const prefix = digest(item.key) + ".";
	if (item.baseline === "text" || item.baseline === "null") file.baseline = item.baseline;
	else if (item.baseline !== undefined) warn(file, "基线类型无效");

	// 只核验文本基线的独立版本和文件元数据，不读取基线正文
	if (file.baseline === "text") {
		if (typeof item.baselineGen !== "string" || !generation.test(item.baselineGen)) warn(file, "基线代次无效");
		else {
			file.baselineGen = item.baselineGen;
			file.baselinePath = join(root, "baselines", prefix + item.baselineGen + ".json");
			try {
				if (!observe(file.baselinePath, stamps)) warn(file, "基线分片缺失");
			} catch {
				file.baselinePath = undefined;
				warn(file, "基线分片不可访问");
			}
		}
	} else if (item.baselineGen !== undefined) warn(file, "基线代次与类型不符");

	// 批次分片使用自己的版本标识，与基线分开定位
	if (typeof item.gen !== "string" || !generation.test(item.gen)) return warn(file, "批次代次无效");
	file.gen = item.gen;
	const path = join(root, "files", prefix + item.gen + ".json");
	try {
		const source = row(document(path, budget, stamps).data);

		// 分片中声明的路径键和版本必须与索引一致
		if (source.key !== undefined && source.key !== item.key || source.gen !== undefined && source.gen !== item.gen) {
			return warn(file, "批次分片身份冲突");
		}
		file.batchPath = path;
		batches(file, source.batches);
	} catch {
		warn(file, "批次分片缺失、损坏或超限");
	}
}

/**
 * 将一个会话索引解析为文件变更列表
 * @param path 已选中的索引路径，单文件布局的文件名如 `a2fe121620c72cf2ceb0780753168023.json`
 * @param session 已由目录确定的 UED 会话 ID，如 `demo01`
 * @param budget 整个会话共享的解码上限
 * @param stamps 参与原文展示的来源标记
 */
function readIndex(path: string, session: string, budget: IBudget, stamps: Map<string, string>): TChangeFile[] {
	const data = row(document(path, budget, stamps).data);

	// 根据磁盘布局确定预期版本，同时核对会话 ID 和文件数组
	const schemaVersion = basename(path) === "index.json" ? 2 : 3;
	if (data.sessionId !== session || data.schemaVersion !== schemaVersion || !Array.isArray(data.files)) {
		throw new Error("invalid-index");
	}

	// 所有存储范围共享文件项上限
	if (data.files.length > budget.files) throw new Error("oversize");
	budget.files -= data.files.length;
	const files: TChangeFile[] = [];

	// 保留原始文件下标，使损坏项也能定位到索引中的记录
	for (const [fileIndex, value] of data.files.entries()) {
		const item = row(value);
		const origin = item.origin === "agent" || item.origin === "watched" ? item.origin : "unknown";
		const file: IShardedFile | IInlineFile = { available: true, indexPath: path, fileIndex, schemaVersion, path: label(item.path, 8192),
			origin, batchCount: 0, batches: [] };
		if (typeof item.created === "boolean") file.created = item.created;
		if (typeof item.ignored === "boolean") file.ignored = item.ignored;
		if (item.baselineSource === "reported" || item.baselineSource === "git") file.baselineSource = item.baselineSource;
		if (typeof item.batchCount === "number" && Number.isSafeInteger(item.batchCount) && item.batchCount >= 0) {
			file.batchCount = item.batchCount;
		} else warn(file, "批次数无效");

		// 路径或来源无效时保留告警，其余记录按存储版本展开批次
		if (!file.path || origin === "unknown") warn(file, "缺少路径或文件来源");
		else if (file.schemaVersion === 2) fragments(file, item, budget, stamps);
		else {
			// 单文件格式内嵌基线和批次，只记录基线状态
			file.batchPath = path;
			if (typeof item.baseline === "string") file.baseline = "text";
			if (item.baseline === null) file.baseline = "null";
			batches(file, item.batches);
		}
		files.push(file);
	}
	return files;
}

/**
 * 汇总指定会话在各个存储范围内的文件变更
 * @param home UED 数据根目录，如 `D:\Universe Editor`
 * @param session 计算索引文件名摘要所用的原始会话 ID，如 `demo01`
 * @param stamps 从文件路径到版本标记的快照来源表，空字符串表示文件缺失或无法取得版本
 */
export function readChanges(home: string, session: string, stamps: Map<string, string>): TChangeFile[] {
	const files: TChangeFile[] = [];

	// 用经过校验的会话 ID 生成摘要，不接受外部传入的索引路径
	if (!sessionId.test(session) || !label(session, 140)) return files;
	const hash = digest(session);
	const budget: IBudget = { bytes: maxDocument * 4, files: 10000 };

	// 逐个存储范围读取同一会话，保留不同工作区的独立记录
	for (const scope of scopes(home)) {
		const root = join(scope, "sessions");
		let path: string | undefined;
		try {
			path = candidate(root, hash, stamps);
			if (path) {
				files.push(...readIndex(path, session, budget, stamps));
				continue;
			}

			// 索引缺失但清单仍引用该会话时，登记清单作为告警来源
			if (!manifest(scope, budget).has(hash)) continue;
			path = join(scope, "manifest.json");
			observe(path, stamps);
		} catch {
			// 非法目录不向浏览器暴露实际路径，单个工作区异常不影响其他范围
			if (!path) continue;
		}

		// 用特殊下标表示索引不可用，避免把读取失败误判为没有变更
		files.push({ available: false, indexPath: path, fileIndex: -1,
			warning: "变更索引缺失、损坏、身份冲突或超限" });
	}
	return files;
}
