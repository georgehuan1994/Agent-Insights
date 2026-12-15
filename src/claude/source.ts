import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ReadFailure } from "../shared/node/errors.js";
import { sourceStamp } from "../shared/node/source.js";

/** 已通过身份和版本校验的单文件内容 */
interface IContent {
	/** 通过来源验证的本机绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;

	/** 按物理行保存的未改写文本，不含换行符 */
	raw: string[];

	/** 各行首字节在 UTF-8 文件中的偏移量，数组下标从 0 开始 */
	offsets: number[];

	/** 事件中首个非空的客户端版本号，如 `2.1.287`，未提供时为空字符串 */
	version: string;

	/** 读取快照时的文件版本标记，如 `1:42:1024:1767323045000000000:1767323045000000000` */
	stamp: string;
}

/** 项目目录中会话文件的身份与位置 */
interface IFile {
	/**
	 * 枚举得到的 JSONL 文件绝对路径
	 * 子代理文件如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000\subagents\agent-demo01.jsonl`
	 */
	path: string;

	/** 文件归属的项目目录，如 `D:\.claude\projects\D--demo` */
	project: string;

	/** 所属主会话的 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	session: string;
}

/** 项目目录下以会话 UUID 命名的主文件 */
export interface IMainFile extends IFile {
	/** 主会话文件 */
	kind: "main";

	/** 主会话目录标识，与 `session` 相同 */
	id: string;
}

/** 主会话的 subagents 目录中的子代理文件 */
interface IAgentFile extends IFile {
	/** 子代理文件 */
	kind: "agent";

	/** 用 `~` 连接主会话 ID 和代理 ID 的目录标识，如 `123e4567-e89b-12d3-a456-426614174000~demo01` */
	id: `${string}~${string}`;

	/** 从子文件名提取的代理 ID，如 `agent-demo01.jsonl` 中的 `demo01` */
	agentId: string;
}

/** 从 Claude Code 项目目录枚举出的主会话或子代理文件 */
export type TClaudeFile = IMainFile | IAgentFile;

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

/** 打开主会话时的首个文件快照 */
interface IMainSource extends IContent {
	/** 主会话 */
	role: "main";

	/** 选定文件的短名 */
	label: "A";

	/** 会话 ID，取自 `sessionId`，如 `123e4567-e89b-12d3-a456-426614174000` */
	thread: string;
}

/** 子代理快照使用代理 ID 区分同一主会话下的多个任务 */
interface IAgentContent extends IContent {
	/** 代理 ID，取自 `agentId`，如 `demo01` */
	thread: string;
}

/** 直接从目录打开的子代理快照，无需主会话的派发证据 */
interface IStandaloneSource extends IAgentContent {
	/** 独立打开的子代理 */
	role: "standalone";

	/** 选定文件的短名 */
	label: "A";

	/** 经核验的派发元数据，文件缺失或内容无效时省略 */
	meta?: IMeta;
}

/** 通过主会话派发记录和元数据交叉核验的子代理快照 */
interface IAttachedSource extends IAgentContent {
	/** 随主会话加载的子代理 */
	role: "agent";

	/** 按派发顺序从 1 开始编号的文件短名，如 `S1` */
	label: `S${number}`;

	/** 由类型名和代理 ID 末六位组成的显示名称，如 `Explore · demo01` */
	agent: string;

	/** 与主会话中的唯一调用对应的派发元数据 */
	meta: IMeta;
}

/** 已校验的 Claude Code 会话文件快照 */
export type TClaudeSource = IMainSource | IStandaloneSource | IAttachedSource;

/** 一次加载只返回一个独立子代理，或主会话及其直接子代理 */
type TClaudeSources = readonly [IStandaloneSource] | readonly [IMainSource, ...IAttachedSource[]];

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
export function scanClaude(home: string): TClaudeFile[] {
	const root = resolve(home, "projects");
	const files: TClaudeFile[] = [];
	for (const folder of list(root)) {
		if (!folder.isDirectory()) continue;
		const project = join(root, folder.name);
		for (const entry of list(project)) {
			// 主会话只接受项目目录下以 UUID 命名的文件
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const id = entry.name.slice(0, -6);
				if (uuid.test(id)) files.push({ kind: "main", id, path: join(project, entry.name), session: id, project });
			}

			// 仅进入会话目录下的 subagents，避免将工具输出或备份纳入回放
			if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
			const session = entry.name;
			const sub = join(project, session, "subagents");
			for (const child of list(sub)) {
				if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
				const agentId = agentFile.exec(child.name)?.[1];
				if (agentId) files.push({ kind: "agent", id: `${session}~${agentId}`, path: join(sub, child.name),
					project, session, agentId });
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
export function agentMeta(file: IAgentFile): IMeta | undefined {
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

/** 读取主文件时收集派发关系，读取子文件时复核已有的元数据 */
type TReadFile = (IMainFile & {
	/** 仅属于当前主文件的派发索引 */
	calls: TCalls;
}) | (IAgentFile & {
	/** 读取正文前已校验的元数据，单独打开时可缺失 */
	meta?: IMeta;
});

/** 具有派发凭据、待与主会话调用匹配的子文件 */
interface ICandidate extends IAgentFile {
	/** 关联派发调用所需的元数据 */
	meta: IMeta;
}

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
 */
function decode(file: TReadFile, data: Buffer, stamp: string): IContent {
	const raw: string[] = [];
	const offsets: number[] = [];
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	const agentId = file.kind === "agent" ? file.agentId : undefined;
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
		const history = file.kind === "main" && (event.type === "file-history-delta" || event.type === "file-history-snapshot");
		if ((event.sessionId !== file.session && !(history && event.sessionId === undefined)) || event.agentId !== agentId) {
			throw new ReadFailure("identity-conflict", line);
		}
		if (event.sessionId === file.session) identified = true;
		if (!version && typeof event.version === "string") version = event.version;
		if (file.kind === "main") dispatch(file.calls, event);
		raw.push(text);
		offsets.push(begin);
		begin = end + 1;
	}

	// 至少一条记录须明确给出所属会话，避免仅凭文件名确认归属
	if (!identified) throw new ReadFailure(raw.length ? "identity-conflict" : "empty");
	return { path: file.path, raw, offsets, version, stamp };
}

/**
 * 读取会话文件，确认正文和关联元数据在读取期间没有改写
 * @param file 目录中已验证的文件及对应的派发索引或元数据
 */
function read(file: TReadFile): IContent {
	const stamp = sourceStamp(file.path);
	if (!stamp) throw new ReadFailure("missing-rollout");
	try {
		// 限制读取大小，并核对读取前后的文件版本以排除并发改写
		if (lstatSync(file.path).size > maxBytes) throw new ReadFailure("size");
		const bytes = readFileSync(file.path);
		if (sourceStamp(file.path) !== stamp) throw new ReadFailure("changed");
		const parsed = decode(file, bytes, stamp);

		// 元数据早于正文读取，合并前再次核对版本
		if (file.kind === "agent" && file.meta && sourceStamp(file.meta.metaPath) !== file.meta.metaStamp) {
			throw new ReadFailure("changed");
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
export function loadClaudeSession(home: string, id: string, path: string): TClaudeSources {
	// 重新枚举并核对目录标识和路径，防止选中重复或已变更的来源
	const all = scanClaude(home);
	const ids = new Map<string, TClaudeFile | null>();
	for (const file of all) ids.set(file.id, ids.has(file.id) ? null : file);
	const selected = ids.get(id);
	if (!selected || selected.path !== path) throw new ReadFailure("missing-rollout");

	// 独立打开子代理时无需读取父会话
	if (selected.kind === "agent") {
		const meta = agentMeta(selected);
		const content = read({ ...selected, meta });
		return [{ ...content, role: "standalone", label: "A", thread: selected.agentId, ...(meta && { meta }) }];
	}

	// 主会话先建立派发索引，再按派发顺序追加子代理
	const calls: TCalls = new Map();
	const content = read({ ...selected, calls });
	const main: IMainSource = { ...content, role: "main", label: "A", thread: selected.session };
	const unique = new Map<string, ICandidate | null>();

	// 只保留同一项目和主会话下的候选子文件，多个文件共用派发 ID 时标记冲突
	for (const file of all) {
		if (file.kind !== "agent" || selected.project !== file.project || selected.session !== file.session
			|| !ids.get(file.id)) continue;
		const meta = agentMeta(file);
		if (!meta) continue;
		unique.set(meta.toolUseId, unique.has(meta.toolUseId) ? null : { ...file, meta });
	}

	// 按主会话调用顺序关联唯一的子文件，有回执 ID 时再与文件名交叉核对
	const children: IAttachedSource[] = [];
	for (const [key, call] of calls) {
		const file = unique.get(key);
		if (!file || !call || (call.result && call.result !== file.agentId)) continue;
		try {
			const agent = (file.meta.type ?? "Agent") + " · " + file.agentId.slice(-6);
			children.push({ ...read(file), role: "agent", label: `S${children.length + 1}`,
				thread: file.agentId, agent, meta: file.meta });
		} catch (error) {
			// 独立损坏的子文件不应阻止用户回看主会话
			if (!(error instanceof ReadFailure)) throw error;
		}
	}
	return [main, ...children];
}
