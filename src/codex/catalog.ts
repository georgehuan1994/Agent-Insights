import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { rolloutFilename } from "./rollout.js";
import { scanRollouts } from "./source.js";

/** 会话目录中可单独打开的分支 */
export interface IBranch {
	/** 分支标识，Codex 使用文件名中的物理 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	id: string;

	/**
	 * 服务端定位分支所用的本机文件路径或宿主目录键
	 * 本机文件路径如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl`
	 * 宿主目录键如 `claude~demo01`
	 */
	path: string;
}

/** 列表展示和打开会话所需的目录信息 */
export interface ISessionInfo {
	/**
	 * 会话目录中的条目标识
	 * Codex 逻辑线程和 Claude Code 主会话如 `123e4567-e89b-12d3-a456-426614174000`
	 * Claude Code 子代理如 `123e4567-e89b-12d3-a456-426614174000~demo01`
	 * UED 会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3`
	 */
	id: string;

	/** 会话列表中的显示标题 */
	name: string;

	/**
	 * 用于列表分组的工作目录或 UED 启动时间，缺失时为空字符串
	 * 工作目录如 `D:\Projects\demo`，UED 窗口的启动时间如 `20260102T030405`
	 */
	cwd: string;

	/** 最近活动时间戳，单位为毫秒 */
	updated: number;

	/** 是否已归档 */
	archived: boolean;

	/** 是否单独列入子代理或宿主窗口分组 */
	child: boolean;

	/** 直属父线程或 Claude Code 主会话的 ID，如 `123e4567-e89b-12d3-a456-426614174000` */
	parent?: string;

	/** 可唯一定位的分支列表，来源缺失或冲突时可为空 */
	branches: IBranch[];

	/** 默认打开的分支标识，无法确定时省略，Codex 物理分支如 `123e4567-e89b-12d3-a456-426614174001` */
	preferred?: string;
}

/** 本机会话目录及其加载状态 */
export interface ICatalog {
	/** 按最近活动时间排序的会话条目 */
	items: ISessionInfo[];

	/** 是否因 Codex 状态库不可用而降级加载 */
	degraded: boolean;
}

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
	const path = join(home, "state_5.sqlite");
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
		for (const key of ["name", "cwd", "archived", "rollout_path", "source", "thread_source", "agent_path",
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
 * 选择会话默认打开的物理分支
 * @param branches 可用分支候选
 * @param hint 状态库中的 `rollout_path`，可能仍指向迁移前的文件
 * @returns 默认分支的物理 ID，缺少明确依据时返回 undefined
 */
function preferredBranch(branches: IBranch[], hint: unknown): string | undefined {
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
 * 按最近活动时间降序比较两条会话，时间相同时按 ID 升序比较
 * @param left 第一条会话
 * @param right 第二条会话
 */
function byActivity(left: ISessionInfo, right: ISessionInfo): number {
	return right.updated - left.updated || left.id.localeCompare(right.id);
}

/**
 * 汇总本机 Codex 会话并生成按最近活动时间排序的目录
 * @param home Codex 根目录，取自 `CODEX_HOME` 或用户目录下的 `.codex`，如 `D:\.codex`
 */
export function readCatalog(home: string): ICatalog {
	// 合并文件目录、状态库和名称索引中的线程，即使文件缺失也保留目录条目
	const files = scanRollouts(join(home, "sessions"));
	const state = readState(home);
	const names = indexNames(home);
	const ids = new Set([...files.threads.keys(), ...names.keys(), ...(state?.threads.keys() ?? [])]);
	const items: ISessionInfo[] = [];
	for (const id of ids) {
		const row = state?.threads.get(id) ?? {};
		const index = names.get(id);
		const parent = state?.parents.get(id);
		const paths = files.threads.get(id) ?? [];
		const branches: IBranch[] = [];

		// 状态库未标明归档情况时，只有找到文件且全部位于归档目录才视为已归档
		let archived = paths.length > 0;
		for (const path of paths) {
			if (!files.archived.has(path)) archived = false;
			const physical = rolloutFilename.exec(basename(path))?.[2] ?? id;

			// 相同物理 ID 的冲突文件不可通过仅含 ID 的请求区分
			if (files.physical.get(physical)?.length === 1) branches.push({ id: physical, path });
		}

		// 优先采用状态库的活动时间，缺失时依次使用文件修改时间和名称更新时间
		const updated = Number(row.recency_at_ms) || Number(row.updated_at_ms) || Number(row.updated_at) * 1000
			|| modified(paths) || index?.updated || 0;

		// 优先展示可用的会话名称，再尝试标题，最后用线程 ID 前缀区分会话
		items.push({
			id, name: caption(row.name) || index?.name || caption(row.title) || "Codex · " + id.slice(0, 8),
			cwd: workspace(row.cwd), updated, archived: row.archived == null ? archived : row.archived === 1,
			child: !!parent || childSource(row), parent, branches, preferred: preferredBranch(branches, row.rollout_path),
		});
	}
	return { items: items.sort(byActivity), degraded: !state };
}
