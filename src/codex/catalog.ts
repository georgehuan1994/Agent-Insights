import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { rolloutFilename } from "./rollout.js";
import { scanRollouts } from "./source.js";

export interface IBranch {
	/** 文件名最后的物理 ID，必要时与线程 ID 不同 */
	id: string;
	/** 服务端已枚举的绝对路径，不接受客户端指定路径 */
	path: string;
}

export interface ISessionInfo {
	/** 逻辑线程 ID */
	id: string;
	/** 有长度限制的列表标题 */
	name: string;
	/** 归一化工作目录，缺失时为空 */
	cwd: string;
	/** 最近活动时间，毫秒 */
	updated: number;
	/** 线程是否归档 */
	archived: boolean;
	/** 独立子代理和内部审查线程不混入主会话列表 */
	child: boolean;
	/** 可核对的直属父线程 ID */
	parent?: string;
	/** 可唯一定位的物理分支，缺失或冲突时可为空 */
	branches: IBranch[];
	/** 唯一来源或数据库指向的物理 ID，不按修改时间推测 */
	preferred?: string;
}

export interface ICatalog {
	/** 主会话、归档和子代理合并去重后的列表 */
	items: ISessionInfo[];
	/** 状态数据库无法读取，工作目录和父子关系可能不完整 */
	degraded: boolean;
}

interface IIndexEntry {
	/** 最近写入的会话名称 */
	name: string;
	/** 名称索引的更新时间，毫秒 */
	updated: number;
}

type TRow = Record<string, SQLOutputValue>;

interface IState {
	/** 只含列表所需的元数据 */
	threads: Map<string, TRow>;
	/** 已登记的子代理父子关系 */
	parents: Map<string, string>;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * 不读取指向其他目录的数据库和索引链接
 * @param path 固定文件路径
 */
function regular(path: string): boolean {
	try {
		return lstatSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * 只在标题栏显示短文本，阻断控制符和疑似凭据
 * @param value 名称或标题候选
 */
function caption(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (/(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}|(?:api[_-]?key|password|access_token)\s*[:=]|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(text)) return "";
	return text.length > 100 ? text.slice(0, 99) + "…" : text;
}

/**
 * 读取名称索引的最后一条有效标题，允许末行尚在写入
 * @param home 当前用户的 Codex 根目录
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
	for (const line of text.split("\n")) {
		try {
			const entry = JSON.parse(line);
			const name = caption(entry?.thread_name);
			if (name && typeof entry.id === "string" && uuid.test(entry.id)) {
				names.set(entry.id, { name, updated: Date.parse(entry.updated_at) || 0 });
			}
		} catch {
			continue;
		}
	}
	return names;
}

/**
 * 只读打开状态库，查询字段限于列表必需的名称、工作区、关系和路径提示
 * @param home 当前用户的 Codex 根目录
 */
function readState(home: string): IState | undefined {
	const path = join(home, "state_5.sqlite");
	if (!regular(path)) return undefined;
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;");
		const fields = new Set<SQLOutputValue>();
		for (const row of db.prepare("PRAGMA table_info(threads)").all()) if (row.name) fields.add(row.name);
		if (!fields.has("id")) return undefined;
		const selected = ["id"];
		for (const key of ["name", "cwd", "archived", "rollout_path", "source", "thread_source", "agent_path",
			"recency_at_ms", "updated_at_ms", "updated_at"]) {
			if (fields.has(key)) selected.push(key);
		}
		// title 有时包含整个提问，仅在缺少名称时使用其短前缀
		if (fields.has("title")) selected.push("substr(title, 1, 160) AS title");
		const threads = new Map<string, TRow>();
		for (const row of db.prepare("SELECT " + selected.join(", ") + " FROM threads").all()) {
			if (typeof row.id === "string" && uuid.test(row.id)) threads.set(row.id, row);
		}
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
 * 某些审查线程没有父子边，只有来源标记
 * @param row 对应的线程元数据
 */
function childSource(row: TRow): boolean {
	if (row.thread_source === "subagent" || row.thread_source === "guardian_review") return true;
	if (typeof row.agent_path === "string" && row.agent_path && row.agent_path !== "/root") return true;
	if (row.source === "subagent") return true;
	if (typeof row.source !== "string" || !row.source.startsWith("{")) return false;
	try {
		return Object.hasOwn(JSON.parse(row.source), "subagent");
	} catch {
		return false;
	}
}

/**
 * 归一化 Windows 扩展前缀，避免同一目录被拆成多个分组
 * @param value 库中记录的 cwd
 */
function workspace(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
		.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

/**
 * 数据库内的旧路径只能提示文件名，不能直接用于打开文件
 * @param path 数据库路径或已经枚举的实际路径
 */
function physicalName(path: string): string {
	return basename(path.replaceAll("\\", "/")).replace(/\.zst$/i, "").toLowerCase();
}

/**
 * 把优先级限定为唯一物理来源或精确匹配的数据库指向
 * @param branches 可用分支候选
 * @param hint 库中记录的路径
 */
function preferredBranch(branches: IBranch[], hint: unknown): string | undefined {
	if (branches.length === 1) return branches[0]?.id;
	if (typeof hint === "string") {
		const name = physicalName(hint);
		for (const branch of branches) if (physicalName(branch.path) === name) return branch.id;
	}
	return undefined;
}

/**
 * 文件回退仅检查时间戳，避免读取会话正文
 * @param paths 该线程所含的物理文件
 */
function modified(paths: string[]): number {
	let updated = 0;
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
 * 按最近活动时间降序排列，同一时刻使用 ID 稳定排序
 * @param left 第一条会话
 * @param right 第二条会话
 */
function byActivity(left: ISessionInfo, right: ISessionInfo): number {
	return right.updated - left.updated || left.id.localeCompare(right.id);
}

/**
 * 从线程、文件名及名称索引合并列表，不打开任何 rollout 正文
 * @param home CODEX_HOME 或用户目录下的 .codex
 */
export function readCatalog(home: string): ICatalog {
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
		let archived = paths.length > 0;
		for (const path of paths) {
			if (!files.archived.has(path)) archived = false;
			const physical = rolloutFilename.exec(basename(path))?.[2] ?? id;
			// 相同物理 ID 的冲突文件不可通过仅含 ID 的请求区分
			if (files.physical.get(physical)?.length === 1) branches.push({ id: physical, path });
		}
		const updated = Number(row.recency_at_ms) || Number(row.updated_at_ms) || Number(row.updated_at) * 1000
			|| modified(paths) || index?.updated || 0;
		items.push({
			id, name: caption(row.name) || index?.name || caption(row.title) || "Codex · " + id.slice(0, 8),
			cwd: workspace(row.cwd), updated, archived: row.archived == null ? archived : row.archived === 1,
			child: !!parent || childSource(row), parent, branches, preferred: preferredBranch(branches, row.rollout_path),
		});
	}
	return { items: items.sort(byActivity), degraded: !state };
}
