import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IPluginV2 } from "@agent-insights/sdk";
import type { IInstallation } from "../../packages/engine/process.js";
import { tr } from "../../packages/i18n/index.js";
import { official } from "./market.js";
import { checkId, digest } from "./plugin-package.js";
import { claim } from "./releases.js";

/** 待授权的插件版本，摘要绑定实际运行代码及安装包身份 */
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

	/** 完整发布包名称或旧版清单中的插件标识 */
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

	/** 同一插件的其他数据根，如 VS Code 用户数据目录 */
	additionalRoots?: string[];

	/** 尚待确认的版本，省略时没有排队的替换 */
	pending?: IPluginVersion;

	/** 本次检查发现的更新版本，未检查或没有更新时省略 */
	update?: string;
}

/** 经过静态核验的插件副本，版本、来源和摘要共同确定授权对象 */
export interface IBuild extends IPluginVersion {
	/** 已由静态包清单核验的协议版本，旧的本地安装记录可能缺省 */
	apiVersion?: 1 | 2;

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
	messages?: IPluginV2["messages"];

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
 * 重新定位随当前应用发布的离线版本，保留旧版的启用及卸载选择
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
 * 恢复历史外部插件清单，拒绝损坏的记录以免误恢复已卸载的预装插件
 * @param home 用户配置根
 */
function registry(home: string) {
	const file = join(home, "plugins.json");
	const bytes = existsSync(file) ? readFileSync(file) : undefined;
	const records: IRecordEntry[] = bytes ? JSON.parse(bytes.toString("utf8")) : [];
	let legacy = false;
	const invalid = tr("cli.plugin.registry", "插件清单已损坏，请修复 plugins.json", "Repair the damaged plugins.json file.");
	const seen = new Set<string>();
	if (!Array.isArray(records)) throw new Error(invalid);
	for (const item of records) {
		if (!item || seen.has(item.id) || typeof item.module !== "string" || typeof item.enabled !== "boolean"
			|| item.root !== undefined && !isAbsolute(item.root)
			|| item.apiVersion !== undefined && ![1, 2].includes(item.apiVersion)
			|| item.roots !== undefined && (!item.roots || typeof item.roots !== "object" || Array.isArray(item.roots)
				|| Object.values(item.roots).some(value => typeof value !== "string" || !isAbsolute(value)))) throw new Error(invalid);
		checkId(item.id, true);
		seen.add(item.id);

		// 旧版仅记录编译副本和数据根，无法推定 npm 来源，等待用户重新导入
		if (!item.source || !item.version || !item.name) legacy = true;
		item.source ??= "local";
		item.version ??= "0.0.0";
		item.name ??= item.id;
		if (!["official", "market", "npm", "local"].includes(item.source)
			|| (item.source === "official") !== official.has(item.id)
			|| item.source === "official" && item.name !== official.get(item.id)?.package
			|| item.pending && (item.pending.id !== item.id || item.pending.source !== item.source || item.pending.name !== item.name)
			|| item.bundled && !official.has(item.id)) throw new Error(invalid);
	}
	return { entries: records, original: legacy ? bytes : undefined };
}

/**
 * 在持有清单写锁时按字节备份旧格式，恢复旧版后再次迁移也不覆盖已有备份
 * @param home 用户配置根
 * @param original 尚未补齐新字段的清单原文
 */
function backup(home: string, original: Buffer) {
	const file = join(home, "plugins.json.bak");
	if (!existsSync(file)) return publish(file, original);
	if (readFileSync(file).equals(original)) return;

	// 用户可能回退到旧版并改变安装记录，按内容另存这一轮迁移前的清单
	const alternate = join(home, "plugins.json." + digest(original) + ".bak");
	if (!existsSync(alternate)) publish(alternate, original);
	else if (!readFileSync(alternate).equals(original)) {
		throw new Error(tr("cli.plugin.backup", "无法安全备份旧版插件清单", "Could not safely back up the legacy plugin list."));
	}
}

/**
 * 检查清单备份是否仍引用旧模块，备份无法解析时保留副本以便人工恢复
 * @param home 用户配置根
 * @param module 即将回收的受管模块路径
 */
function retained(home: string, module: string) {
	try {
		for (const name of readdirSync(home)) {
			if (!/^plugins\.json(?:\.[a-f0-9]{64})?\.bak$/.test(name)) continue;
			const entries: IRecordEntry[] = JSON.parse(readFileSync(join(home, name), "utf8"));
			if (entries.some(item => item.module === module || item.pending?.module === module)) return true;
		}
		return false;
	} catch {
		return true;
	}
}

/**
 * 组合官方默认项、显式覆盖和外部插件，保留原有预装展示顺序
 * @param records 用户清单中的差量
 */
function merge(records: IRecordEntry[]) {
	const entries = new Map([...official.keys()].map(id => [id, bundled(id)]));
	for (const record of records) {
		if (record.removed) entries.delete(record.id);
		else if (record.bundled) entries.set(record.id, { ...bundled(record.id), enabled: record.enabled, root: record.root });
		else entries.set(record.id, record);
	}
	return [...entries.values()];
}

/**
 * 读取本次管理操作的安装快照
 * @param home 用户配置根
 */
export function records(home: string) {
	return merge(registry(home).entries);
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
		const { entries, original } = registry(home);
		const current = merge(entries).find(item => item.id === id);
		if (JSON.stringify(current) !== JSON.stringify(before)) throw new Error(conflict);
		const next = entries.filter(item => item.id !== id);
		if (after) next.push(after);

		// 首次真正提交时才做备份，列举、启动或校验失败均不会修改旧配置
		if (original) backup(home, original);

		// 只在发布新模块后切换清单，取消或失败时旧版仍可使用
		if (code) publish(modulePath(home, id, digest(code)), code);
		publish(join(home, "plugins.json"), JSON.stringify(next, null, 2) + "\n");

		// 只回收受管目录内已不再使用的副本，不删除用户原插件、样本或数据
		for (const old of [before, before?.pending]) {
			if (!old || old.bundled || old.module === after?.module || old.module === after?.pending?.module) continue;
			if (!retained(home, old.module) && verified(home, old)) rmSync(old.module, { force: true });
		}
	} finally {
		release();
	}
}

/**
 * 运行时按当前账户重新计算官方数据根，Copilot 同时保留两个独立来源
 * @param home 用户配置根
 * @param item 要加载的版本
 * @param root 安装时指定的会话目录
 */
export function installation(home: string, item: IBuild, root?: string): IInstallation {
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
	const bundledCopilot = item.id === "copilot" && item.bundled && item.apiVersion === 2;

	// 仅预装版本可使用内置路径绑定，主目录的可用性由每次刷新目录时重新确认
	return {
		id: item.id, module: item.module, apiVersion: item.apiVersion ?? 1, packageVersion: item.version,
		root: primary, fallbackRoot: bundledCopilot && !root ? "vscode" : undefined,
		roots: bundledCopilot && primary !== vscode ? { vscode } : undefined,
		additionalRoots: item.id === "copilot" && item.apiVersion !== 2 ? [vscode] : undefined
	};
}

/**
 * 返回当前启用且内容未变化的插件，待授权版本不会进入发现流程
 * @param home 用户配置根
 */
export function installed(home: string): IInstallation[] {
	return records(home).filter(item => item.enabled && verified(home, item)).map(item => ({
		...installation(home, item, item.root), ...(item.roots && { roots: item.roots })
	}));
}

/**
 * 列出工作台可展示的插件状态，包含未启用及待确认的版本
 * @param home 用户配置根
 */
export function plugins(home: string): IPluginInfo[] {
	return records(home).map(item => {
		const { root, additionalRoots } = installation(home, item, item.root);
		return {
			id: item.id, name: item.name, product: official.get(item.id)?.name,
			source: item.source, version: item.version, digest: item.digest,
			enabled: item.enabled, broken: !verified(home, item), root, additionalRoots,
			pending: item.pending ? { version: item.pending.version, digest: item.pending.digest } : undefined
		};
	});
}
