import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ReadFailure } from "../codex/rollout.js";
import { sourceStamp } from "../codex/source.js";

export interface IClaudeSource {
	/** 当前回放的短名，A 为选定文件，S1 起为关联子文件 */
	label: string;
	/** 通过来源验证的本机绝对路径 */
	path: string;
	/** 按物理行保存的未改写文本，不含换行符 */
	raw: string[];
	/** 从 0 开始的各行 UTF-8 字节位置，下标为行号减一 */
	offsets: number[];
	/** 主文件使用 sessionId，子文件使用 agentId */
	thread: string;
	/** 仅附属子文件设置此显示名称，单独打开时不设置 */
	agent?: string;
	/** 首个带有版本号的事件所报告的版本 */
	version: string;
	/** 与读取字节同一时点的文件标记 */
	stamp: string;
	/** 子代理元数据提供的派发 ID */
	toolUseId?: string;
	/** 参与关联的元数据文件路径 */
	metaPath?: string;
	/** 元数据读取时点的标记 */
	metaStamp?: string;
	/** 有明确用户中止证据时才记录 */
	stoppedByUser?: boolean;
}

export interface IClaudeFile {
	/** 目录中的逻辑 ID，子代理增加主会话命名空间 */
	id: string;
	/** 枚举得到的文件绝对路径 */
	path: string;
	/** 文件归属的项目目录 */
	project: string;
	/** 主文件名或子文件的上级会话目录名 */
	session: string;
	/** 子文件名中不含 agent- 前缀的 ID */
	agentId?: string;
}

interface IMeta {
	/** 只接受安全的短类型名，不取派发正文 */
	type?: string;
	/** 元数据关联的调用 ID */
	toolUseId: string;
	/** 已校验的元数据路径 */
	metaPath: string;
	/** 元数据读取时的文件标记 */
	metaStamp: string;
	/** 旁路元数据是否明确标记用户中止 */
	stoppedByUser?: boolean;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const agentFile = /^agent-([a-zA-Z0-9_-]{1,96})\.(jsonl|meta\.json)$/;
const maxBytes = 256 * 1024 * 1024;

/**
 * 仅访问真实目录，跳过符号链接、目录联接和正在删除的项目
 * @param path 固定层级的目录路径
 */
function list(path: string): Dirent[] {
	try {
		return lstatSync(path).isDirectory() ? readdirSync(path, { withFileTypes: true }) : [];
	} catch {
		return [];
	}
}

/**
 * 仅比较子目录身份与候选文件的元数据，捕获主流没有继续写入时新增的子代理或回补的关联文件
 * @param mainPath 目录已验证的主会话 JSONL 路径
 */
export function childStamp(mainPath: string): string {
	if (!mainPath.endsWith(".jsonl") || !uuid.test(basename(mainPath, ".jsonl"))) return "";
	const project = dirname(mainPath);
	const session = mainPath.slice(0, -6);
	const sub = join(session, "subagents");
	try {
		// 缓存存活期间，上级目录也可能被替换为联接
		for (const path of [dirname(project), project, session]) if (!lstatSync(path).isDirectory()) return "";
		const stat = lstatSync(sub, { bigint: true });
		if (!stat.isDirectory() || !lstatSync(mainPath).isFile()) return "";
		const entries = [stat.dev + ":" + stat.ino];
		for (const file of readdirSync(sub, { withFileTypes: true })) {
			if (!file.isFile() || !agentFile.test(file.name)) continue;
			entries.push(file.name + ":" + sourceStamp(join(sub, file.name)));
		}
		return createHash("sha256").update(entries.sort().join("\n")).digest("base64url");
	} catch {
		return "";
	}
}

/**
 * 按 Claude 项目目录的固定层级建立白名单，不递归进入工具结果和备份
 * @param home Claude Code 配置根目录
 */
export function scanClaude(home: string): IClaudeFile[] {
	const root = resolve(home, "projects");
	const files: IClaudeFile[] = [];
	for (const folder of list(root)) {
		if (!folder.isDirectory()) continue;
		const project = join(root, folder.name);
		for (const entry of list(project)) {
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const id = entry.name.slice(0, -6);
				if (uuid.test(id)) files.push({ id, path: join(project, entry.name), session: id, project });
			}
			if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
			const session = entry.name;
			const sub = join(project, session, "subagents");
			for (const child of list(sub)) {
				if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
				const agentId = agentFile.exec(child.name)?.[1];
				if (agentId) files.push({ id: session + "~" + agentId, path: join(sub, child.name), project, session, agentId });
			}
		}
	}
	return files;
}

/**
 * 旁路文件只用于验证工具归属，不从 description 等字段还原用户消息
 * @param file 已枚举的子代理文件
 */
export function agentMeta(file: IClaudeFile): IMeta | undefined {
	if (!file.agentId) return undefined;
	const metaPath = file.path.slice(0, -6) + ".meta.json";
	const metaStamp = sourceStamp(metaPath);
	if (!metaStamp) return undefined;
	try {
		if (lstatSync(metaPath).size > 64 * 1024) return undefined;
		const value = JSON.parse(readFileSync(metaPath, "utf8"));
		if (sourceStamp(metaPath) !== metaStamp || typeof value?.toolUseId !== "string" || !value.toolUseId) return undefined;
		const type = typeof value.agentType === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(value.agentType)
			? value.agentType : undefined;
		return { type, toolUseId: value.toolUseId, metaPath, metaStamp, stoppedByUser: value.stoppedByUser === true || undefined };
	} catch {
		return undefined;
	}
}

interface IDispatch {
	/** 用于与 sourceToolAssistantUUID 交叉验证的派发消息 ID */
	assistant?: string;
	/** 回执中的子代理 ID，异步未返回或用户中断时可能不存在 */
	result?: string;
}

type TCalls = Map<string, IDispatch | null>;

/**
 * 在一次解码中收集关联依据，结果到达顺序不参与配对
 * @param index 仅属于当前主文件的调用索引
 * @param value 解码后的事件
 */
function dispatch(index: TCalls, value: Record<string, unknown>): void {
	const { message, toolUseResult } = value;
	if (!message || typeof message !== "object" || !("content" in message) || !Array.isArray(message.content)) return;
	for (const part of message.content) {
		if (value.type === "assistant" && part?.type === "tool_use" && typeof part.id === "string") {
			// 其他工具占用过同一个键或回执先于派发时也不能关联子代理
			const assistant = typeof value.uuid === "string" ? value.uuid : undefined;
			index.set(part.id, part.name === "Agent" && !index.has(part.id) ? { assistant } : null);
		}
		if (value.type === "user" && part?.type === "tool_result" && typeof part.tool_use_id === "string") {
			const call = index.get(part.tool_use_id);
			if (!call || call.result !== undefined || (call.assistant && value.sourceToolAssistantUUID
				&& call.assistant !== value.sourceToolAssistantUUID)) {
				index.set(part.tool_use_id, null);
				continue;
			}
			// 空值表示回执存在但没有提供 agentId，例如用户中止任务
			call.result = toolUseResult && typeof toolUseResult === "object" && "agentId" in toolUseResult
				&& typeof toolUseResult.agentId === "string" ? toolUseResult.agentId : "";
		}
	}
}

/**
 * 从同一批字节恢复行文本和字节位置，拒绝错误流归属
 * @param file 目录白名单中的文件
 * @param data 已读取的 UTF-8 字节
 * @param stamp 读取前后的相同标记
 * @param calls 主文件需要收集派发关系时提供
 */
function decode(file: IClaudeFile, data: Buffer, stamp: string, calls?: TCalls): IClaudeSource {
	const raw: string[] = [];
	const offsets: number[] = [];
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	let version = "";
	let identified = false;
	for (let begin = 0; begin < data.length;) {
		const line = raw.length + 1;
		const lf = data.indexOf(10, begin);
		const end = lf < 0 ? data.length : lf;
		let text: string;
		let value: unknown;
		try {
			text = utf8.decode(data.subarray(begin, end - (data[end - 1] === 13 ? 1 : 0)));
			value = JSON.parse(text);
		} catch {
			// 写入中的残行没有结束符，完整坏行则不能跳过
			if (lf < 0 && raw.length > 0) break;
			throw new ReadFailure("json", line);
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReadFailure("shape", line);
		const event = value as Record<string, unknown>;
		if (typeof event.type !== "string" || !event.type) throw new ReadFailure("shape", line);
		// 本机主流的文件历史条目未记录 sessionId，只能依赖文件归属
		const history = !file.agentId && (event.type === "file-history-delta" || event.type === "file-history-snapshot");
		if ((event.sessionId !== file.session && !(history && event.sessionId === undefined)) || event.agentId !== file.agentId) {
			throw new ReadFailure("identity-conflict", line);
		}
		if (event.sessionId === file.session) identified = true;
		if (!version && typeof event.version === "string") version = event.version;
		if (calls) dispatch(calls, event);
		raw.push(text);
		offsets.push(begin);
		begin = end + 1;
	}
	if (!identified) throw new ReadFailure(raw.length ? "identity-conflict" : "empty");
	return { label: "A", path: file.path, raw, offsets, thread: file.agentId ?? file.session, version, stamp };
}

/**
 * 只读取稳定快照，系统异常不携带原始文件名和正文
 * @param file 已验证来源
 * @param calls 主流派发索引
 * @param meta 关联子代理时使用的元数据
 */
function read(file: IClaudeFile, calls?: TCalls, meta?: IMeta): IClaudeSource {
	const stamp = sourceStamp(file.path);
	if (!stamp) throw new ReadFailure("missing-rollout");
	try {
		if (lstatSync(file.path).size > maxBytes) throw new ReadFailure("size");
		const bytes = readFileSync(file.path);
		if (sourceStamp(file.path) !== stamp) throw new ReadFailure("changed");
		const parsed = decode(file, bytes, stamp, calls);
		if (meta) {
			if (sourceStamp(meta.metaPath) !== meta.metaStamp) throw new ReadFailure("changed");
			parsed.toolUseId = meta.toolUseId;
			parsed.metaPath = meta.metaPath;
			parsed.metaStamp = meta.metaStamp;
			parsed.stoppedByUser = meta.stoppedByUser;
		}
		return parsed;
	} catch (error) {
		if (error instanceof ReadFailure) throw error;
		throw new ReadFailure("read-or-decompress");
	}
}

/**
 * 同一主流只通过唯一的工具调用键连接子文件，回执存在时再核对 agentId
 * @param home Claude Code 配置根目录
 * @param id 逻辑目录 ID
 * @param path 服务端从目录选定的物理路径
 */
export function loadClaudeSession(home: string, id: string, path: string): IClaudeSource[] {
	const all = scanClaude(home);
	const ids = new Map<string, IClaudeFile | null>();
	for (const file of all) ids.set(file.id, ids.has(file.id) ? null : file);
	const selected = ids.get(id);
	if (!selected || selected.path !== path) throw new ReadFailure("missing-rollout");
	if (selected.agentId) return [read(selected, undefined, agentMeta(selected))];

	const calls: TCalls = new Map();
	const sources = [read(selected, calls)];
	const unique = new Map<string, IClaudeFile | null>();
	const metadata = new Map<string, IMeta>();
	for (const file of all) {
		if (!file.agentId || selected.project !== file.project || selected.session !== file.session || !ids.get(file.id)) continue;
		const meta = agentMeta(file);
		if (!meta) continue;
		unique.set(meta.toolUseId, unique.has(meta.toolUseId) ? null : file);
		metadata.set(meta.toolUseId, meta);
	}
	for (const [key, call] of calls) {
		const file = unique.get(key);
		const meta = metadata.get(key);
		if (!file || !meta || !call || (call.result && call.result !== file.agentId)) continue;
		try {
			const child = read(file, undefined, meta);
			child.label = "S" + sources.length;
			child.agent = (meta.type ?? "Agent") + " · " + child.thread.slice(-6);
			sources.push(child);
		} catch (error) {
			// 独立损坏的子文件不应阻止用户回看主会话
			if (!(error instanceof ReadFailure)) throw error;
		}
	}
	return sources;
}
