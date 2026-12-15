import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ReadFailure } from "../shared/node/errors.js";
import { sourceStamp } from "../shared/node/source.js";

/** 已校验的 Claude Code 会话文件快照，包含原文、位置和关联元数据 */
export interface IClaudeSource {
	/** 回放中的文件短名，选定文件为 `A`，附属子代理按派发顺序编号，如 `S1` */
	label: string;

	/** 通过来源验证的本机绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;

	/** 按物理行保存的未改写文本，不含换行符 */
	raw: string[];

	/** 各行首字节在 UTF-8 文件中的偏移量，数组下标从 0 开始 */
	offsets: number[];

	/**
	 * 回放中的线程标识
	 * 主文件取 `sessionId`，如 `123e4567-e89b-12d3-a456-426614174000`
	 * 子文件取 `agentId`，如 `demo01`
	 */
	thread: string;

	/** 由类型名和代理 ID 末六位组成的显示名称，如 `Explore · demo01`，单独打开子文件时省略 */
	agent?: string;

	/** 事件中首个非空的客户端版本号，如 `2.1.287`，未提供时为空字符串 */
	version: string;

	/** 读取快照时的文件版本标记，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamp: string;

	/** 子代理元数据中指向主会话 Agent 调用的 ID，如 `call_demo01` */
	toolUseId?: string;

	/** 子代理元数据文件的绝对路径，文件名如 `agent-demo01.meta.json` */
	metaPath?: string;

	/** 元数据文件的版本标记，格式与 `stamp` 相同 */
	metaStamp?: string;

	/** 是否有用户主动停止子代理的明确记录 */
	stoppedByUser?: boolean;
}

/** 从 Claude Code 项目目录枚举出的主会话或子代理文件 */
export interface IClaudeFile {
	/** 目录条目的逻辑 ID，子代理以 `~` 连接主会话 ID 和代理 ID，如 `123e4567-e89b-12d3-a456-426614174000~demo01` */
	id: string;

	/**
	 * 枚举得到的 JSONL 文件绝对路径
	 * 子代理文件如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000\subagents\agent-demo01.jsonl`
	 */
	path: string;

	/** 文件归属的项目目录，如 `D:\.claude\projects\D--demo` */
	project: string;

	/** 所属主会话的 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	session: string;

	/** 从子文件名提取的代理 ID，如 `agent-demo01.jsonl` 中的 `demo01` */
	agentId?: string;
}

/** 子代理元数据文件中的派发信息和文件版本 */
interface IMeta {
	/** 子代理的简短类型名称，如 `Explore` */
	type?: string;

	/** 元数据关联的 Agent 调用 ID，如 `call_demo01` */
	toolUseId: string;

	/** 已校验的元数据绝对路径，文件名如 `agent-demo01.meta.json` */
	metaPath: string;

	/** 读取元数据时由 `sourceStamp` 生成的文件版本标记 */
	metaStamp: string;

	/** 是否在元数据中明确记录了用户中止 */
	stoppedByUser?: boolean;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const agentFile = /^agent-([a-zA-Z0-9_-]{1,96})\.(jsonl|meta\.json)$/;
const maxBytes = 256 * 1024 * 1024;

/**
 * 列出指定目录下的文件和子目录
 * @param path 固定层级的目录路径
 * @returns 目录条目，路径无效或读取失败时返回空数组
 */
function list(path: string): Dirent[] {
	try {
		// 只枚举真实目录，跳过符号链接和目录联接
		return lstatSync(path).isDirectory() ? readdirSync(path, { withFileTypes: true }) : [];
	} catch {
		return [];
	}
}

/**
 * 计算主会话对应的子代理目录版本标记
 * @param mainPath 主会话文件的绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl`
 * @returns 目录与候选文件的 SHA-256 摘要，无法核验目录时返回空字符串
 * 摘要以 Base64URL 编码，如 `HURrUmq-vDX3JqaiHCX_rb32viFrbmoph3yVslwaH1E`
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

		// 主文件即使没有继续写入，也要能检测到新增的子代理和补写的元数据
		const entries = [stat.dev + ":" + stat.ino];
		for (const file of readdirSync(sub, { withFileTypes: true })) {
			if (!file.isFile() || !agentFile.test(file.name)) continue;
			entries.push(file.name + ":" + sourceStamp(join(sub, file.name)));
		}

		// 排序后再计算摘要，避免目录枚举顺序影响版本
		return createHash("sha256").update(entries.sort().join("\n")).digest("base64url");
	} catch {
		return "";
	}
}

/**
 * 枚举 Claude Code 主会话和子代理的 JSONL 文件
 * @param home Claude Code 配置根目录，如 `D:\.claude`
 */
export function scanClaude(home: string): IClaudeFile[] {
	const root = resolve(home, "projects");
	const files: IClaudeFile[] = [];
	for (const folder of list(root)) {
		if (!folder.isDirectory()) continue;
		const project = join(root, folder.name);
		for (const entry of list(project)) {
			// 主会话只接受项目目录下以 UUID 命名的文件
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const id = entry.name.slice(0, -6);
				if (uuid.test(id)) files.push({ id, path: join(project, entry.name), session: id, project });
			}

			// 仅进入会话目录下的 subagents，避免将工具输出或备份纳入回放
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
 * 读取并校验子代理文件对应的派发元数据
 * @param file 已枚举的子代理文件
 * @returns 可用于关联调用的元数据，缺失或无效时返回 undefined
 */
export function agentMeta(file: IClaudeFile): IMeta | undefined {
	if (!file.agentId) return undefined;
	const metaPath = file.path.slice(0, -6) + ".meta.json";
	const metaStamp = sourceStamp(metaPath);
	if (!metaStamp) return undefined;
	try {
		// 限制旁路文件大小，读取后再次核对版本和派发 ID
		if (lstatSync(metaPath).size > 64 * 1024) return undefined;
		const value = JSON.parse(readFileSync(metaPath, "utf8"));
		if (sourceStamp(metaPath) !== metaStamp || typeof value?.toolUseId !== "string" || !value.toolUseId) return undefined;

		// 展示名称只取受限的短类型名，避免泄露任务描述
		const type = typeof value.agentType === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(value.agentType)
			? value.agentType : undefined;
		return { type, toolUseId: value.toolUseId, metaPath, metaStamp, stoppedByUser: value.stoppedByUser === true || undefined };
	} catch {
		return undefined;
	}
}

/** 主会话中一次子代理派发的调用与回执信息 */
interface IDispatch {
	/** 发起派发的助手消息 UUID，如 `123e4567-e89b-12d3-a456-426614174001` */
	assistant?: string;

	/** 回执中的子代理 ID，如 `demo01`，空字符串表示回执未提供 ID，缺失表示尚未收到回执 */
	result?: string;
}

/** 子代理派发索引，键为工具调用 ID，如 `call_demo01`，值为 null 时无法唯一确认派发关系 */
type TCalls = Map<string, IDispatch | null>;

/**
 * 将消息中的子代理调用和回执登记到主会话的派发索引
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

			// 回执必须对应尚未收到结果的调用，双方提供的助手消息 UUID 也必须相同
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
 * 将会话文件解码为带原文和字节偏移的快照
 * @param file 目录白名单中的文件
 * @param data 已读取的 UTF-8 字节
 * @param stamp 读取前后核对一致的文件版本标记
 * @param calls 用于收集主会话派发关系的可选索引
 */
function decode(file: IClaudeFile, data: Buffer, stamp: string, calls?: TCalls): IClaudeSource {
	const raw: string[] = [];
	const offsets: number[] = [];
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	let version = "";
	let identified = false;

	// 按原始字节查找换行符，确保多字节字符不会改变行首偏移
	for (let begin = 0; begin < data.length;) {
		const line = raw.length + 1;
		const lf = data.indexOf(10, begin);
		const end = lf < 0 ? data.length : lf;
		let text: string;
		let value: unknown;
		try {
			// 兼容 LF 和 CRLF，保留换行符以外的原始文本
			text = utf8.decode(data.subarray(begin, end - (data[end - 1] === 13 ? 1 : 0)));
			value = JSON.parse(text);
		} catch {
			// 已有有效记录时允许末行尚未写完，完整坏行仍需报告物理行号
			if (lf < 0 && raw.length > 0) break;
			throw new ReadFailure("json", line);
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReadFailure("shape", line);
		const event = value as Record<string, unknown>;
		if (typeof event.type !== "string" || !event.type) throw new ReadFailure("shape", line);

		// 主会话的文件历史记录可以省略 sessionId，其余记录须与文件身份一致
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

	// 至少一条记录须明确给出所属会话，避免仅凭文件名确认归属
	if (!identified) throw new ReadFailure(raw.length ? "identity-conflict" : "empty");
	return { label: "A", path: file.path, raw, offsets, thread: file.agentId ?? file.session, version, stamp };
}

/**
 * 读取会话文件并将已核验的子代理元数据附加到快照
 * @param file 已验证来源
 * @param calls 用于收集主会话派发关系的调用索引
 * @param meta 关联子代理时使用的元数据
 */
function read(file: IClaudeFile, calls?: TCalls, meta?: IMeta): IClaudeSource {
	const stamp = sourceStamp(file.path);
	if (!stamp) throw new ReadFailure("missing-rollout");
	try {
		// 限制读取大小，并核对读取前后的文件版本以排除并发改写
		if (lstatSync(file.path).size > maxBytes) throw new ReadFailure("size");
		const bytes = readFileSync(file.path);
		if (sourceStamp(file.path) !== stamp) throw new ReadFailure("changed");
		const parsed = decode(file, bytes, stamp, calls);
		if (meta) {
			// 合并派发信息前再次确认元数据未变
			if (sourceStamp(meta.metaPath) !== meta.metaStamp) throw new ReadFailure("changed");
			parsed.toolUseId = meta.toolUseId;
			parsed.metaPath = meta.metaPath;
			parsed.metaStamp = meta.metaStamp;
			parsed.stoppedByUser = meta.stoppedByUser;
		}
		return parsed;
	} catch (error) {
		// 保留可识别的读取错误，避免底层异常暴露本机路径或正文
		if (error instanceof ReadFailure) throw error;
		throw new ReadFailure("read-or-decompress");
	}
}

/**
 * 加载选定的 Claude Code 会话文件及其可验证的直接子代理
 * @param home Claude Code 配置根目录，如 `D:\.claude`
 * @param id 主会话 ID 或子代理组合 ID，子代理如 `123e4567-e89b-12d3-a456-426614174000~demo01`
 * @param path 目录中与 ID 对应的文件路径
 * 子代理文件如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000\subagents\agent-demo01.jsonl`
 * @returns 以选定文件开头的快照列表，独立打开子代理时仅含该文件
 */
export function loadClaudeSession(home: string, id: string, path: string): IClaudeSource[] {
	// 重新枚举并核对目录标识和路径，防止选中重复或已变更的来源
	const all = scanClaude(home);
	const ids = new Map<string, IClaudeFile | null>();
	for (const file of all) ids.set(file.id, ids.has(file.id) ? null : file);
	const selected = ids.get(id);
	if (!selected || selected.path !== path) throw new ReadFailure("missing-rollout");

	// 独立打开子代理时无需读取父会话
	if (selected.agentId) return [read(selected, undefined, agentMeta(selected))];

	const calls: TCalls = new Map();
	const sources = [read(selected, calls)];
	const unique = new Map<string, IClaudeFile | null>();
	const metadata = new Map<string, IMeta>();

	// 只保留同一项目和主会话下的候选子文件，多个文件共用派发 ID 时标记冲突
	for (const file of all) {
		if (!file.agentId || selected.project !== file.project || selected.session !== file.session || !ids.get(file.id)) continue;
		const meta = agentMeta(file);
		if (!meta) continue;
		unique.set(meta.toolUseId, unique.has(meta.toolUseId) ? null : file);
		metadata.set(meta.toolUseId, meta);
	}

	// 按主会话调用顺序关联唯一的子文件，有回执 ID 时再与文件名交叉核对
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
