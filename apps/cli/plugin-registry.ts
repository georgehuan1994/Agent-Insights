import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { valid } from "semver";
import type { IPlugin } from "@agent-insights/sdk";
import type { IInstallation } from "../../packages/engine/process.js";
import { tr } from "../../packages/i18n/index.js";
import { official, packageName, unsupportedPluginApi } from "./market.js";
import { checkId, digest } from "./plugin-package.js";
import { claim } from "./releases.js";

/** 插件版本及其授权绑定的代码摘要 */
export interface IPluginVersion {
	/** 发布版本，如 `1.2.0` */
	version: string;

	/** 待执行模块的 SHA-256 十六进制摘要 */
	digest: string;
}

/** 网页和 CLI 共用的安装状态，不向网页暴露宿主管理的模块路径 */
export interface IPluginInfo extends IPluginVersion {
	/** 稳定插件标识，如 `claude` */
	id: string;

	/** 完整发布包名称，如 `@demo/reader` */
	name: string;

	/** 经预装清单核对的官方产品名称 */
	product?: string;

	/** 官方插件、市场收录的第三方插件、手动 npm 安装或本地导入 */
	source: "official" | "market" | "npm" | "local";

	/** 是否显式启用 */
	enabled: boolean;

	/** 是否因模块缺失或摘要变化暂停加载 */
	broken: boolean;

	/** 运行主机上的数据根绝对路径 */
	root: string;

	/** 尚待确认的版本，省略时没有排队的替换 */
	pending?: IPluginVersion;

	/** 本次检查发现的更新版本，未检查或没有更新时省略 */
	update?: string;
}

/** 经过静态核验的插件副本，版本、来源和摘要共同确定授权对象 */
export interface IBuild extends IPluginVersion {
	/** 与安装包和运行声明一致的插件协议版本 */
	apiVersion: 2;

	/** 固定安装标识 */
	id: string;

	/** npm 完整包名，如 `@demo/reader` */
	name: string;

	/** 保留安装来源，禁止本地同名包冒充官方 */
	source: IPluginInfo["source"];

	/** 模块绝对路径，如 `D:\demo\plugins\reader-<摘要>.mjs` */
	module: string;

	/** 是否使用宿主随附的离线基线 */
	bundled?: boolean;
}

/** 独立安装记录，官方插件的卸载选择在应用升级后仍保留 */
export interface IRecordEntry extends IBuild {
	/** 是否启用当前版本 */
	enabled: boolean;

	/** 已授权版本的纯数据消息声明，待确认的构建不继承此目录 */
	messages?: IPlugin["messages"];

	/** 数据根的显式覆盖位置，官方默认路径按每次启动环境解析 */
	root?: string;

	/** 用户通过 CLI 显式绑定的命名根，不能通过网页添加 */
	roots?: Record<string, string>;

	/** 是否已卸载预装版本 */
	removed?: boolean;

	/** 待用户确认才可替换的第三方模块 */
	pending?: IBuild;
}

/**
 * 使用同目录临时文件原子替换内容
 * @param path 模块或清单文件绝对路径
 * @param data 完整目标内容
 */
export function publish(path: string, data: Uint8Array | string) {
	mkdirSync(dirname(path), { recursive: true });
	const temp = path + "." + randomUUID() + ".tmp";
	try {
		writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/**
 * 仅按已校验的标识和摘要定位受管文件
 * @param home 用户配置根
 * @param id 插件标识
 * @param hash 编译后的模块摘要
 */
export function modulePath(home: string, id: string, hash: string) {
	checkId(id, true);
	if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(tr("cli.plugin.hash", "插件摘要无效", "Invalid plugin digest."));
	return resolve(home, "plugins", id + "-" + hash + ".mjs");
}

/**
 * 根据应用随附的市场清单定位预装插件
 * @param id 官方插件标识
 */
export function bundled(id: string): IRecordEntry {
	const item = official.get(id);
	if (!item) throw new Error(tr("cli.plugin.official", "该插件不是预装插件", "Not a preinstalled plugin."));
	const name = id === "claude" ? "claude-code" : id;
	return {
		id, source: "official", name: item.package!, version: item.version, apiVersion: 2,
		module: fileURLToPath(new URL("./plugins/" + name + ".mjs", import.meta.url)),
		digest: "", enabled: true, bundled: true
	};
}

/**
 * 核验运行前内容，随包模块仅允许指向预装清单中的固定入口
 * @param home 用户配置根
 * @param item 要加载的版本
 */
export function verified(home: string, item: IBuild) {
	try {
		if (item.bundled) return official.has(item.id) && item.module === bundled(item.id).module && existsSync(item.module);
		return item.module === modulePath(home, item.id, item.digest) && digest(readFileSync(item.module)) === item.digest;
	} catch {
		return false;
	}
}

/**
 * 核验当前和待确认的安装记录，清单不完整时拒绝整次操作，避免误恢复已卸载的预装插件
 * @param home 用户配置根
 */
function registry(home: string): IRecordEntry[] {
	const file = join(home, "plugins.json");
	if (!existsSync(file)) return [];
	const invalid = tr("cli.plugin.registry", "插件清单无效，请修复或移开 plugins.json 后重新安装插件",
		"Invalid plugin list. Repair or move plugins.json aside and reinstall the plugins.");
	let entries: IRecordEntry[];
	try {
		entries = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) throw new Error(invalid);
		throw error;
	}

	// 主记录决定授权和安装来源，同一插件只能出现一次
	const seen = new Set<string>();
	if (!Array.isArray(entries)) throw new Error(invalid);
	for (const item of entries) {
		if (!item || seen.has(item.id) || typeof item.enabled !== "boolean"
			|| item.root !== undefined && (typeof item.root !== "string" || !isAbsolute(item.root))
			|| item.roots !== undefined && (!item.roots || typeof item.roots !== "object" || Array.isArray(item.roots)
				|| Object.values(item.roots).some(value => typeof value !== "string" || !isAbsolute(value)))
			|| !["official", "market", "npm", "local"].includes(item.source)
			|| (item.source === "official") !== official.has(item.id)
			|| item.source === "official" && item.name !== official.get(item.id)?.package
			|| item.removed !== undefined && (typeof item.removed !== "boolean" || item.source !== "official")) throw new Error(invalid);
		checkId(item.id, true);
		seen.add(item.id);

		// 待确认的制品必须与当前记录同源，缺少声明时禁止推断身份或继承授权
		for (const copy of item.pending === undefined ? [item] : [item, item.pending]) {
			if (!copy || copy.apiVersion !== 2 || copy.id !== item.id || copy.source !== item.source || copy.name !== item.name
				|| !packageName(copy.name) || !valid(copy.version) || typeof copy.module !== "string" || typeof copy.digest !== "string"
				|| copy.bundled !== undefined && (typeof copy.bundled !== "boolean" || copy.source !== "official")) throw new Error(invalid);
		}
	}
	return entries;
}

/**
 * 组合官方默认项、显式覆盖和外部插件，保留原有预装展示顺序
 * @param records 用户清单中的差量
 */
function merge(records: IRecordEntry[]) {
	const entries = new Map([...official.keys()].map(id => [id, bundled(id)]));
	for (const record of records) {
		if (record.removed) entries.delete(record.id);
		else if (record.bundled) entries.set(record.id, { ...bundled(record.id), enabled: record.enabled, root: record.root, roots: record.roots });
		else entries.set(record.id, record);
	}
	return [...entries.values()];
}

/**
 * 读取本次管理操作的安装快照
 * @param home 用户配置根
 */
export function records(home: string) {
	return merge(registry(home));
}

/**
 * 把一次管理操作提交到最新清单，在并发更新同一插件时拒绝覆盖
 * @param home 用户配置根
 * @param before 准备操作前的已安装记录，首次安装时为空
 * @param after 预期的新记录，删除或恢复默认时为空
 * @param code 新增的模块内容，修改开关时省略
 */
export function commit(home: string, before?: IRecordEntry, after?: IRecordEntry, code?: Uint8Array) {
	const id = (before ?? after)!.id;
	const conflict = tr("cli.plugin.conflict", "插件状态已变化或正在写入，请刷新后重试", "The plugin state changed or is being saved. Refresh and retry.");
	const release = claim(home, "plugins");
	if (!release) throw new Error(conflict);
	try {
		const entries = registry(home);
		const current = merge(entries).find(item => item.id === id);
		if (JSON.stringify(current) !== JSON.stringify(before)) throw new Error(conflict);
		const next = entries.filter(item => item.id !== id);
		if (after) next.push(after);

		// 先发布新模块再切换清单，写入失败时当前模块仍可用
		if (code) publish(modulePath(home, id, digest(code)), code);
		publish(join(home, "plugins.json"), JSON.stringify(next, null, 2) + "\n");

		// 只回收受管目录内已不再使用的副本，不删除用户原插件、样本或数据
		for (const old of [before, before?.pending]) {
			if (!old || old.bundled || old.module === after?.module || old.module === after?.pending?.module) continue;
			if (verified(home, old)) rmSync(old.module, { force: true });
		}
	} finally {
		release();
	}
}

/**
 * 运行时依据发行配置计算数据根，显式授权始终优先于预装默认值
 * @param home 用户配置根
 * @param item 要加载的版本
 * @param root 安装时指定的会话目录
 */
function locations(home: string, item: IBuild, root?: string) {
	const env = process.env;
	const settings = process.platform === "win32" ? env.APPDATA || join(homedir(), "AppData", "Roaming")
		: process.platform === "darwin" ? join(homedir(), "Library", "Application Support") : env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const roots = new Map([
		["codex", env.CODEX_HOME || join(homedir(), ".codex")],
		["claude", env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")],
		["copilot", env.COPILOT_HOME || join(homedir(), ".copilot")],
		["ued", env.UED_HOME || join(settings, "Universe Editor")]
	]);
	const primary = resolve(root ?? roots.get(item.id) ?? join(home, "data", item.id));
	const vscode = resolve(env.VSCODE_USER_HOME || join(settings, "Code", "User"));
	const dual = item.id === "copilot" && item.bundled && !root && primary !== vscode;
	return { root: primary, roots: dual ? { vscode } : undefined };
}

/**
 * 将受支持的安装记录转成 Worker 配置，命名根授权可显式清空
 * @param home 当前用户的安装目录
 * @param item 已核对身份的候选版本
 * @param root 用户指定的主数据根
 * @param grants 用户逐一绑定的命名根，空对象表示已撤销所有附加授权
 */
export function installation(home: string, item: IBuild, root?: string, grants?: Record<string, string>): IInstallation {
	if (item.apiVersion !== 2) throw new Error(unsupportedPluginApi());
	const defaults = locations(home, item, root);
	const roots = grants === undefined ? defaults.roots : Object.keys(grants).length ? grants : undefined;
	return {
		id: item.id, module: item.module, apiVersion: item.apiVersion, packageVersion: item.version,
		root: defaults.root, roots, fallbackRoot: roots?.vscode && item.id === "copilot" && !root ? "vscode" : undefined,
	};
}

/**
 * 返回当前启用且内容未变化的插件，待授权版本不会进入发现流程
 * @param home 用户配置根
 */
export function installed(home: string): IInstallation[] {
	return records(home).filter(item => item.enabled && verified(home, item))
		.map(item => installation(home, item, item.root, item.roots));
}

/**
 * 列出工作台可展示的插件状态，包含未启用及待确认的版本
 * @param home 用户配置根
 */
export function plugins(home: string): IPluginInfo[] {
	return records(home).map(item => {
		const { root } = locations(home, item, item.root);
		return {
			id: item.id, name: item.name, product: official.get(item.id)?.name,
			source: item.source, version: item.version, digest: item.digest,
			enabled: item.enabled, broken: !verified(home, item), root,
			pending: item.pending ? { version: item.pending.version, digest: item.pending.digest } : undefined
		};
	});
}
