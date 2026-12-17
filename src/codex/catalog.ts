import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { byActivity, type TCodexCatalog, type TCodexSession, type IFileBranch, type TSessionClient } from "../shared/catalog.js";
import { sourceStamp } from "../shared/node/source.js";
import { readRolloutHeader, rolloutFilename } from "./rollout.js";
import { scanRollouts } from "./source.js";

/** 名称索引中单个线程的最新有效记录 */
interface IIndexEntry {
	/** 最近一次有效的会话名称 */
	name: string;

	/** 名称更新时间戳，单位为毫秒，无法解析时为 0 */
	updated: number;
}

/** 以列名为键的 SQLite 线程查询结果行 */
type TRow = Record<string, SQLOutputValue>;

/** 从 Codex 状态库读取的线程信息和父子关系 */
interface IState {
	/** 按线程 ID 索引的目录元数据 */
	threads: Map<string, TRow>;

	/** 子线程 ID 到直属父线程 ID 的映射 */
	parents: Map<string, string>;
}

/** 上一次目录采样的客户端标记，仅保留文件版本与标准名称 */
interface IClientSample {
	/** 采样时的物理文件版本 */
	stamp: string;

	/** 从首行辨认的客户端，缺少可靠依据时省略 */
	client?: TSessionClient;
}

let previousSamples = new Map<string, IClientSample>();

/**
 * 早期 Codex 用 STATE_DB_VERSION 拼出 state_<版本>.sqlite
 * 在 SQLite 功能还没稳定时，开发者可以提高编号，让 Codex 换一个库并从会话日志重新回填，不必为每次变化兼容旧库。见 PR #10623 https://github.com/openai/codex/pull/10623
 *
 * 2026 年 2 月，PR #11581 把编号从 4 改成了 5，但没有公开说明这次递增的具体原因。
 * 2026 年 5 月，PR #21847 移除了靠换文件名重建数据库的机制，保留 state_5.sqlite 作为固定名称，后续改用原地迁移。
 */
const STATE_DB_NAME = "state_5.sqlite";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * 判断路径是否指向普通文件
 * @param path 待检查的数据库或名称索引路径，如 `D:\.codex\state_5.sqlite`
 */
function regular(path: string): boolean {
	try {
		// 只检查路径自身，避免跟随符号链接读取其他位置的文件
		return lstatSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * 将候选文本转换为可供 Codex 会话列表展示的简短标题
 * @param value 候选名称或标题
 * @returns 处理后的标题，内容不可用时返回空字符串
 */
function caption(value: unknown): string {
	// 非字符串内容无法作为会话标题
	if (typeof value !== "string") return "";

	// 将控制字符、方向控制符和连续空白合并为单个空格，并去除首尾空白
	const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();

	// 过滤疑似访问令牌、口令或私钥的文本
	if (/(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}|(?:api[_-]?key|password|access_token)\s*[:=]|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(text)) return "";

	// 超出长度限制时截取前 99 个 UTF-16 码元，并在末尾添加省略号
	return text.length > 100 ? text.slice(0, 99) + "…" : text;
}

/**
 * 按线程 ID 读取会话名称索引
 * @param home 当前用户的 Codex 根目录
 * @returns 各线程的名称和更新时间，索引不可读时返回空映射
 */
function indexNames(home: string): Map<string, IIndexEntry> {
	const path = join(home, "session_index.jsonl");
	const names = new Map<string, IIndexEntry>();
	if (!regular(path)) return names;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return names;
	}

	// 按写入顺序覆盖同一线程的名称，保留最后一条有效记录
	for (const line of text.split("\n")) {
		try {
			const entry = JSON.parse(line);
			const name = caption(entry?.thread_name);
			if (name && typeof entry.id === "string" && uuid.test(entry.id)) {
				names.set(entry.id, { name, updated: Date.parse(entry.updated_at) || 0 });
			}
		} catch {
			// 跳过损坏的行或仍在写入的末行，保留其他可用名称
			continue;
		}
	}
	return names;
}

/**
 * 从 Codex 状态库读取会话目录所需的线程信息和父子关系
 * @param home 当前用户的 Codex 根目录
 * @returns 线程元数据和父子索引，状态库不可用时返回 undefined
 */
function readState(home: string): IState | undefined {
	const path = join(home, STATE_DB_NAME);
	if (!regular(path)) return undefined;
	let db: DatabaseSync | undefined;
	try {
		// 以只读方式查询本机状态库，避免修改运行中的 Codex 数据
		db = new DatabaseSync(path, { readOnly: true });
		db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;");

		// 各版本的线程表字段不同，只查询实际存在的目录字段
		const fields = new Set<SQLOutputValue>();
		for (const row of db.prepare("PRAGMA table_info(threads)").all()) if (row.name) fields.add(row.name);
		if (!fields.has("id")) return undefined;
		const selected = ["id"];
		for (const key of ["name", "cwd", "archived", "rollout_path", "source", "originator", "thread_source", "agent_path",
			"recency_at_ms", "updated_at_ms", "updated_at"]) {
			if (fields.has(key)) selected.push(key);
		}

		// title 可能含完整提问，只取短前缀作为缺少名称时的备选标题
		if (fields.has("title")) selected.push("substr(title, 1, 160) AS title");
		const threads = new Map<string, TRow>();
		for (const row of db.prepare("SELECT " + selected.join(", ") + " FROM threads").all()) {
			if (typeof row.id === "string" && uuid.test(row.id)) threads.set(row.id, row);
		}

		// 部分状态库没有单独记录子代理的父子关系
		const parents = new Map<string, string>();
		if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_spawn_edges'").get()) {
			for (const edge of db.prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges").all()) {
				const { parent_thread_id: parent, child_thread_id: child } = edge;
				if (typeof parent === "string" && typeof child === "string" && uuid.test(parent)) parents.set(child, parent);
			}
		}
		return { threads, parents };
	} catch {
		// 数据库正忙或格式不完整时仍能通过文件目录和名称索引查看
		return undefined;
	} finally {
		db?.close();
	}
}

/**
 * 判断线程来源是否属于子代理或内部审查
 * @param row 对应的线程元数据
 */
function childSource(row: TRow): boolean {
	// 部分子代理和内部审查线程没有父子关系记录，需结合来源类型和代理路径识别
	if (row.thread_source === "subagent" || row.thread_source === "guardian_review") return true;
	if (typeof row.agent_path === "string" && row.agent_path && row.agent_path !== "/root") return true;

	// 兼容纯文本和 JSON 两种来源标记
	if (row.source === "subagent") return true;
	if (typeof row.source !== "string" || !row.source.startsWith("{")) return false;
	try {
		return Object.hasOwn(JSON.parse(row.source), "subagent");
	} catch {
		return false;
	}
}

/**
 * 只将明确的 Codex 发起方标识转换成可公开的客户端名称
 * @param originator 线程表或 session_meta 里的发起方，如 `codex_cli_rs`
 * @param source 会话来源类别，如 `cli` 或 `vscode`
 */
function clientName(originator: unknown, source?: unknown): TSessionClient | undefined {
	// Desktop、VS Code 和 ACP 都可能报告 vscode，不能单靠这一类别区分入口
	if (typeof originator === "string" && originator.trim()) {
		switch (originator.trim().toLowerCase()) {
			case "codex desktop":
			case "codex_desktop":
			case "codex_work_desktop": return "Codex Desktop";
			case "codex_cli_rs":
			case "codex-cli":
			case "codex-tui": return "Codex CLI";
			case "codex_vscode": return "VS Code";
			case "codex_exec": return "Codex Exec";
			case "codex_sdk_ts":
			case "codex-app-server-sdk": return "Codex SDK";
			case "@agentclientprotocol/codex-acp":
			case "codex-acp": return "Codex ACP";
			case "universe-editor": return "UED";
		}
		return;
	}

	// 早期记录可能只包含入口类别，保留能明确辨认的两种终端模式
	if (source === "cli") return "Codex CLI";
	if (source === "exec") return "Codex Exec";
}

/**
 * 仅在缺少状态库来源时采样默认分支，刷新目录时复用版本未变的结果
 * @param path 从文件扫描结果选出的唯一分支路径
 * @param thread 逻辑线程 ID
 * @param samples 本次目录仍在使用的首行采样
 */
function sampleClient(path: string, thread: string, samples: Map<string, IClientSample>): TSessionClient | undefined {
	const stamp = sourceStamp(path);
	if (!stamp) return;
	let sample = previousSamples.get(path);
	if (sample?.stamp !== stamp) {
		try {
			const meta = readRolloutHeader(path, thread);
			sample = { stamp, client: clientName(meta?.originator, meta?.source) };
		} catch {
			// 文件移动、残行或损坏的压缩帧不妨碍保留目录标题和分支
			return;
		}
	}
	samples.set(path, sample);
	return sample.client;
}

/**
 * 将工作目录转换为会话列表的分组路径
 * @param value 状态库中记录的工作目录，如 `\\?\D:\Projects\demo`
 * @returns 去除扩展路径前缀和控制字符后的分组路径，如 `D:\Projects\demo`，非字符串返回空字符串
 */
function workspace(value: unknown): string {
	if (typeof value !== "string") return "";

	// 移除 Windows 扩展路径前缀并清除控制字符，避免同一路径被重复分组
	return value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
		.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

/**
 * 提取用于比对物理分支的规范文件名
 * @param path 状态库中的路径或已枚举的文件路径
 * @returns 去除压缩后缀的小写文件名，如 `rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl`
 */
function physicalName(path: string): string {
	// 统一路径分隔符和大小写，忽略压缩后缀以匹配归档前的文件名
	return basename(path.replaceAll("\\", "/")).replace(/\.zst$/i, "").toLowerCase();
}

/**
 * 确认目录项至少有一个可选的物理分支
 * @param branches 已排除物理 ID 冲突的候选
 */
function hasBranches(branches: IFileBranch[]): branches is [IFileBranch, ...IFileBranch[]] {
	return branches.length > 0;
}

/**
 * 选择会话默认打开的物理分支
 * @param branches 可用分支候选
 * @param hint 状态库中的 `rollout_path`，可能仍指向迁移前的文件
 * @returns 默认分支的物理 ID，缺少明确依据时返回 undefined
 */
function preferredBranch(branches: IFileBranch[], hint: unknown): string | undefined {
	if (branches.length === 1) return branches[0]?.id;

	// 多分支时只用库中旧路径的文件名匹配已枚举的文件，不按修改时间猜测
	if (typeof hint === "string") {
		const name = physicalName(hint);
		for (const branch of branches) if (physicalName(branch.path) === name) return branch.id;
	}
	return undefined;
}

/**
 * 获取线程所有可访问文件中最近的修改时间
 * @param paths 该线程所含的物理文件
 * @returns 毫秒时间戳，没有可用的修改时间时返回 0
 */
function modified(paths: string[]): number {
	let updated = 0;

	// 只读取文件元数据，避免为会话列表打开正文
	for (const path of paths) {
		try {
			updated = Math.max(updated, Math.floor(lstatSync(path).mtimeMs));
		} catch {
			continue;
		}
	}
	return updated;
}

/**
 * 汇总本机 Codex 会话并生成按最近活动时间排序的目录
 * @param home Codex 根目录，取自 `CODEX_HOME` 或用户目录下的 `.codex`，如 `D:\.codex`
 */
export function readCatalog(home: string): TCodexCatalog {
	const items: TCodexSession[] = [];
	const samples = new Map<string, IClientSample>();
	const codexCatalog: TCodexCatalog = { provider: "codex", items: [], degraded: false };

	// 只扫描 sessions/ 和同级 archived_sessions/ 中的 rollout-*.jsonl[.zst] 文件名，不读取日志正文
	// 按第一个 UUID 归入逻辑线程；物理文件 ID 取第二个 UUID，没有时复用线程 ID
	const fileIndex = scanRollouts(join(home, "sessions"));

	// 打开根目录下的 state_5.sqlite，先看 threads 实际有哪些列，再查询所需字段
	// 如果存在 thread_spawn_edges，还建立「子线程 ID → 父线程 ID」的表
	const state = readState(home);

	// 逐行读 session_index.jsonl 建立名称索引，用于补充会话名称和更新时间
	const names = indexNames(home);

	// 取三个来源的线程 ID 并集，保留只见于日志、状态库或名称索引的线程
	const threadIds = new Set([...fileIndex.threads.keys(), ...names.keys(), ...(state?.threads.keys() ?? [])]);
	for (const threadId of threadIds) {
		const row = state?.threads.get(threadId) ?? {};
		const index = names.get(threadId);
		const parent = state?.parents.get(threadId);

		// paths 是按线程分组的候选路径，fileBranches 只收录可用物理 ID 唯一定位的分支路径
		const paths = fileIndex.threads.get(threadId) ?? [];
		const fileBranches: IFileBranch[] = [];

		// 状态库未标明归档情况时，按全部候选路径判断，不因物理 ID 冲突而忽略文件所在目录
		let archived = paths.length > 0;
		for (const path of paths) {
			if (!fileIndex.archived.has(path)) archived = false;
			const physical = rolloutFilename.exec(basename(path))?.[2] ?? threadId;

			// 只有物理 ID 唯一的文件才会被加入分支列表
			// 相同物理 ID 的冲突文件不可通过仅含 ID 的请求区分，例如未压缩文件和压缩副本同时存在并共用 B，项目不会擅自选一个，B 整个从可选列表排除
			if (fileIndex.physical.get(physical)?.length === 1) fileBranches.push({ kind: "file", id: physical, path });
		}

		// 线程表保留逻辑会话的发起方，缺少时只检查可确定的首选文件，不跟随库中的任意路径
		const preferred = preferredBranch(fileBranches, row.rollout_path);
		let client = clientName(row.originator);
		if (!client) {
			const path = fileBranches.find(file => file.id === preferred)?.path;
			if (path) client = sampleClient(path, threadId, samples);
			client ??= clientName(row.originator, row.source);
		}

		// 优先采用状态库的活动时间，缺失时依次使用文件修改时间和名称更新时间
		const updated = Number(row.recency_at_ms) || Number(row.updated_at_ms) || Number(row.updated_at) * 1000
			|| modified(paths) || index?.updated || 0;

		// 优先展示可用的会话名称，再尝试标题，最后用线程 ID 前缀区分会话
		const item = {
			provider: "codex" as const, id: threadId,
			...(client && { client }),
			name: caption(row.name) || index?.name || caption(row.title) || "Codex · " + threadId.slice(0, 8),
			cwd: workspace(row.cwd), updated, archived: row.archived == null ? archived : row.archived === 1,
			...(parent || childSource(row) ? { child: true, parent } as const : { child: false } as const),
		};

		// 没有可选分支时保留目录项，不提供首选分支
		items.push(hasBranches(fileBranches)
			? { ...item, branches: fileBranches, preferred }
			: { ...item, branches: [] });
	}
	previousSamples = samples;

	// 只从状态库确认的直属父线程继承原生标记，避免目录遍历顺序影响多层子线程
	const clients = new Map(items.map(item => [item.id, item.client]));
	for (const item of items) {
		if (item.client || !item.parent) continue;
		const client = clients.get(item.parent);
		if (client) item.client = client;
	}

	// 按活动时间排序会话列表
	codexCatalog.items = items.sort(byActivity);
	codexCatalog.degraded = !state;
	return codexCatalog;
}
