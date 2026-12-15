import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Dirent, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { sourceStamp } from "../codex/source.js";
import { protectLine } from "../replay/privacy.js";

export interface IChangeIndex {
	/** UED 所属会话，跨工作区出现的同一 ID 仍保留各自的索引位置 */
	session: string;
	/** v2 索引、内嵌 v3 负载的单文件或指向缺失索引的清单 */
	path: string;
	/** 来源文件的最后修改时间，单位毫秒 */
	updated: number;
}

export interface IChangeBatch {
	/** 原 batches 数组下标，从 0 开始 */
	batchIndex: number;
	/** 宿主批次 ID，可能指向原生工具、FileChange 或派生产物 */
	toolCallId: string;
	/** 只保留坐标与遮盖后的补丁行 */
	hunks: unknown[];
	/** UED 标记的创建操作，允许没有任何 hunk */
	created?: boolean;
	/** 展示的补丁含被遮盖的行或省略的无效段 */
	masked?: boolean;
}

export interface IChangeFile {
	/** 被跟踪的工作文件名，仅用于展示或比对，绝不用它读取工作区 */
	path: string;
	/** 所属物理索引的绝对路径，索引缺失时为声明它的清单 */
	indexPath: string;
	/** 原 files 数组下标，从 0 开始，索引本身损坏时为 -1 */
	fileIndex: number;
	/** 监听候选 watched、工具变更 agent 或未知 */
	origin: string;
	/** 负载版本，不采用 manifest 中的条目版本号 */
	schemaVersion?: 2 | 3;
	/** 基线有文本或显式为空，字段缺失时不猜测 */
	baseline?: "text" | "null";
	/** reported 或 git，只采纳宿主明确给出的值 */
	baselineSource?: string;
	/** v2 基线引用，仅检查元数据 */
	baselinePath?: string;
	/** 基线文本的独立代次 */
	baselineGen?: string;
	/** 文件级创建标记 */
	created?: boolean;
	/** 已在宿主中忽略的监听项 */
	ignored?: boolean;
	/** 索引声明的批次数，允许大于现存批次数 */
	batchCount: number;
	/** v2 批次分片或 v3 单文件路径 */
	batchPath?: string;
	/** 批次分片代次 */
	gen?: string;
	/** 可验证的批次投影，保留物理顺序 */
	batches: IChangeBatch[];
	/** 部分字段或分片不可用，不把缺少证据解释为没有变更 */
	warning?: string;
}

type TRow = Record<string, unknown>;

interface IBudget {
	/** 单次枚举或读会话允许解码的剩余字节 */
	bytes: number;
	/** 单次选择允许展开的文件项数 */
	files: number;
}

const maxDocument = 16 * 1024 * 1024;
const generation = /^[0-9a-z]{1,32}$/;
const shard = /^[a-f0-9]{32}$/;
const sessionId = /^[a-zA-Z0-9_-]{1,140}$/;

/**
 * 只提取预期对象中的已知字段
 * @param value JSON 解析值
 */
function row(value: unknown): TRow {
	return value && typeof value === "object" && !Array.isArray(value) ? value as TRow : {};
}

/**
 * 避免将控制字符、超长值和已知敏感文本用作路径或关联 ID
 * @param value 待显示的字符串
 * @param limit 允许的最大字符数
 */
function label(value: unknown, limit: number): string {
	if (typeof value !== "string" || !value.length || value.length > limit || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) return "";
	return protectLine(JSON.stringify({ value })).masked ? "" : value;
}

/**
 * 路径键与会话 ID 都按原始 UTF-8 字节取摘要，不能先改大小写或路径分隔符
 * @param key 索引原值
 */
function digest(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/**
 * 从文件系统根到目标逐层检查，禁止将上级联接或符号链接当作工作目录
 * @param path 已由固定层级和受限文件名拼出的绝对路径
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
 * 无法访问的范围不影响其他工作区
 * @param path 固定范围目录
 */
function children(path: string): Dirent[] {
	try {
		return directory(path) ? readdirSync(path, { withFileTypes: true }) : [];
	} catch {
		return [];
	}
}

/**
 * 只接受普通单链接文件，缺失与非法路径分别处理
 * @param path 受限文件路径
 */
function metadata(path: string): Stats | undefined {
	if (!directory(dirname(path))) return;
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("invalid-source");
	return stat;
}

/**
 * 给缺失的分片保留空标记，文件回补后也能触发刷新
 * @param path 已验证父目录链的文件
 * @param stamps 当前快照的变更检测表
 */
function observe(path: string, stamps?: Map<string, string>): Stats | undefined {
	const stat = metadata(path);
	if (stamps) stamps.set(path, stat ? sourceStamp(path) : "");
	return stat;
}

/**
 * 按读取前的长度限制打开文件，读前核对文件身份，读后校验版本
 * @param path 目录或索引给出的安全文件名
 * @param budget 单次读取剩余容量
 * @param stamps 可选的快照变更检测表
 */
function document(path: string, budget: IBudget, stamps?: Map<string, string>): TRow {
	const stat = metadata(path);
	const stamp = stat ? sourceStamp(path) : "";
	stamps?.set(path, stamp);
	if (!stat || !stamp || stat.size > maxDocument || stat.size > budget.bytes) throw new Error("missing-or-large");
	budget.bytes -= stat.size;
	const fd = openSync(path, "r");
	try {
		const opened = fstatSync(fd);
		if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size) {
			throw new Error("changed");
		}
		const bytes = Buffer.allocUnsafe(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!n) throw new Error("changed");
			offset += n;
		}
		if (!metadata(path) || sourceStamp(path) !== stamp) throw new Error("changed");
		return row(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} finally {
		closeSync(fd);
	}
}

/**
 * 全局与工作区分别枚举，不把清单里的会话标识当相对路径
 * @param home UED 配置根目录
 */
function scopes(home: string): string[] {
	const root = resolve(home, "session-changes");
	const paths: string[] = [];
	for (const entry of children(root)) {
		if (entry.isDirectory() && /^[\w-]{1,128}$/.test(entry.name)) paths.push(join(root, entry.name));
	}
	return paths;
}

/**
 * 清单仅提供身份候选，索引失效时仍可独立发现没有列入清单的会话
 * @param scope 当前 UED 存储范围
 * @param budget 本次枚举剩余字节
 */
function manifest(scope: string, budget: IBudget): Map<string, string> {
	const sessions = new Map<string, string>();
	try {
		const data = row(document(join(scope, "manifest.json"), budget).manifest);
		if (data.schemaVersion === 1 && Array.isArray(data.sessions) && data.sessions.length <= 10000) {
			for (const entry of data.sessions) {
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
 * 分片版索引优先，存在但损坏时不能悄悄改读旧的单文件
 * @param root 当前范围的 sessions 子目录
 * @param hash 会话 ID 摘要
 * @param stamps 选中会话后记录可能从旧布局迁入的新索引
 */
function candidate(root: string, hash: string, stamps?: Map<string, string>): string | undefined {
	if (!directory(root)) return;
	const index = join(root, hash, "index.json");
	if (observe(index, stamps)) return index;
	const legacy = join(root, hash + ".json");
	if (observe(legacy, stamps)) return legacy;
}

/**
 * 枚举会话目录，只在清单未覆盖时读取相应索引，不展开分片
 * @param home UED 配置根目录
 */
export function listChanges(home: string): IChangeIndex[] {
	const result: IChangeIndex[] = [];
	const budget: IBudget = { bytes: maxDocument * 4, files: 0 };
	for (const scope of scopes(home)) {
		const root = join(scope, "sessions");
		const sessions = manifest(scope, budget);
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
 * 合并异常原因，避免同一文件重复告警
 * @param file 所属文件项
 * @param reason 可公开的固定提示
 */
function warn(file: IChangeFile, reason: string): void {
	if (!file.warning?.includes(reason)) file.warning = file.warning ? file.warning + "、" + reason : reason;
}

/**
 * 仅保留坐标和经过遮盖的行数组，不透传原始对象内的其他内容
 * @param value 原始补丁段
 * @param batch 需要记录遮盖状态的批次
 */
function hunk(value: unknown, batch: IChangeBatch): boolean {
	const { oldStart, oldLines, newStart, newLines, lines } = row(value);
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
	if (redact) {
		batch.masked = true;
		batch.hunks.push({ oldStart, oldLines, newStart, newLines, lines: ["〔补丁内容已遮盖〕"] });
		return true;
	}
	const cleaned = protectLine(JSON.stringify({ oldStart, oldLines, newStart, newLines, lines }));
	if (cleaned.masked) batch.masked = true;
	batch.hunks.push(JSON.parse(cleaned.raw));
	return true;
}

/**
 * 关联键缺失时保留批次位置，禁止根据相邻位置猜测工具
 * @param file 已验证的索引项
 * @param source 分片或单文件中的批次数组
 */
function batches(file: IChangeFile, source: unknown): void {
	if (!Array.isArray(source)) return warn(file, "缺少批次数组");
	if (source.length > 10000) return warn(file, "批次过多");
	if (source.length !== file.batchCount) warn(file, "批次数量不符");
	for (const [batchIndex, entry] of source.entries()) {
		const data = row(entry);
		if (!Array.isArray(data.hunks) || data.hunks.length > 10000) {
			warn(file, "批次格式无效");
			continue;
		}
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
		if (!batch.hunks.length && !batch.created) warn(file, "缺少补丁内容");
		file.batches.push(batch);
	}
}

/**
 * 只读取以原始 key 摘要和受限代次命名的分片，基线只核验存在性
 * @param file UED 文件来源及展示结果
 * @param item 当前 files 下标的原始索引项
 * @param budget 本次读取剩余容量
 * @param stamps 本次会话的文件元数据标记
 */
function fragments(file: IChangeFile, item: TRow, budget: IBudget, stamps: Map<string, string>): void {
	if (typeof item.key !== "string" || !item.key || item.key.length > 8192 || item.key.includes("\0")) {
		return warn(file, "路径键无效");
	}
	const root = dirname(file.indexPath);
	const prefix = digest(item.key) + ".";
	if (item.baseline === "text" || item.baseline === "null") file.baseline = item.baseline;
	else if (item.baseline !== undefined) warn(file, "基线类型无效");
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
	if (typeof item.gen !== "string" || !generation.test(item.gen)) return warn(file, "批次代次无效");
	file.gen = item.gen;
	const path = join(root, "files", prefix + item.gen + ".json");
	try {
		const source = row(document(path, budget, stamps).data);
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
 * 校验物理布局和会话身份后分开读取每个文件项，保留坏项的原下标
 * @param path 选中的物理索引
 * @param session 已由目录确定的后端会话标识
 * @param budget 整个会话共享的解码上限
 * @param stamps 参与原文展示的来源标记
 */
function readIndex(path: string, session: string, budget: IBudget, stamps: Map<string, string>): IChangeFile[] {
	const data = row(document(path, budget, stamps).data);
	const schemaVersion = basename(path) === "index.json" ? 2 : 3;
	if (data.sessionId !== session || data.schemaVersion !== schemaVersion || !Array.isArray(data.files)) {
		throw new Error("invalid-index");
	}
	if (data.files.length > budget.files) throw new Error("oversize");
	budget.files -= data.files.length;
	const files: IChangeFile[] = [];
	for (const [fileIndex, value] of data.files.entries()) {
		const item = row(value);
		const origin = item.origin === "agent" || item.origin === "watched" ? item.origin : "unknown";
		const file: IChangeFile = { indexPath: path, fileIndex, schemaVersion, path: label(item.path, 8192),
			origin, batchCount: 0, batches: [] };
		if (typeof item.created === "boolean") file.created = item.created;
		if (typeof item.ignored === "boolean") file.ignored = item.ignored;
		if (item.baselineSource === "reported" || item.baselineSource === "git") file.baselineSource = item.baselineSource;
		if (typeof item.batchCount === "number" && Number.isSafeInteger(item.batchCount) && item.batchCount >= 0) {
			file.batchCount = item.batchCount;
		} else warn(file, "批次数无效");
		if (!file.path || origin === "unknown") warn(file, "缺少路径或文件来源");
		else if (schemaVersion === 2) fragments(file, item, budget, stamps);
		else {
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
 * 按会话摘要重新定位文件，保留每个工作区的独立证据，不接受外部文件路径
 * @param home UED 配置根目录
 * @param session 后端会话 ID
 * @param stamps 用于服务端轮询的快照来源表
 */
export function readChanges(home: string, session: string, stamps: Map<string, string>): IChangeFile[] {
	const files: IChangeFile[] = [];
	if (!sessionId.test(session) || !label(session, 140)) return files;
	const hash = digest(session);
	const budget: IBudget = { bytes: maxDocument * 4, files: 10000 };
	for (const scope of scopes(home)) {
		const root = join(scope, "sessions");
		let path: string | undefined;
		try {
			path = candidate(root, hash, stamps);
			if (path) {
				files.push(...readIndex(path, session, budget, stamps));
				continue;
			}
			if (!manifest(scope, budget).has(hash)) continue;
			path = join(scope, "manifest.json");
			observe(path, stamps);
		} catch {
			// 非法目录不向浏览器暴露实际路径，单个工作区异常不影响其他范围
			if (!path) continue;
		}
		files.push({ path: "", indexPath: path, fileIndex: -1, origin: "unknown", batchCount: 0, batches: [],
			warning: "变更索引缺失、损坏、身份冲突或超限" });
	}
	return files;
}
