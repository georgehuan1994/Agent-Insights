import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gt, satisfies } from "semver";
import { comparePacks, componentOf, tr, validateLanguagePack, type ILanguagePack } from "../../packages/i18n/index.js";
import { assertComplete, compatibleMessages, installedCatalog } from "./language-catalog.js";
import { market, marketBytes, type IMarketItem } from "./market.js";
import { records } from "./plugin-registry.js";
import { appVersion, claim } from "./releases.js";

/** 用户选择的后台检查与自动更新范围 */
export interface ISettings {
	/** 是否定期检查新版本，默认开启 */
	check: boolean;

	/** 是否自动准备应用新版本 */
	app: boolean;

	/** 是否自动更新官方插件 */
	plugins: boolean;

	/** 是否自动更新已安装的纯数据词典 */
	languages: boolean;

	/** 命令行缺省语言，auto 跟随终端 */
	locale: string;
}

const defaults: ISettings = { check: true, app: false, plugins: false, languages: false, locale: "auto" };

/**
 * 将跨终端的配置读取与替换包含在同一次锁定中，下载时不占用锁
 * @param home 实例目录
 * @param kind 配置文件类别
 * @param commit 基于最新记录执行的同步变更
 */
function edit<T>(home: string, kind: "settings" | "languages", commit: () => T): T {
	const release = claim(home, kind);
	if (!release) throw new Error(tr("cli.settings.busy", "其他终端正在保存设置，请稍后重试", "Settings are being saved. Retry shortly."));
	try {
		return commit();
	} finally {
		release();
	}
}

/**
 * 在同一目录内替换完成写入的配置，避免并发读取半截文件
 * @param home 实例目录
 * @param name 受控的配置文件名
 * @param value 新的完整配置
 */
function write(home: string, name: string, value: unknown) {
	mkdirSync(home, { recursive: true });
	const temp = join(home, randomUUID() + ".tmp");
	try {
		writeFileSync(temp, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600, flush: true });
		renameSync(temp, join(home, name));
	} finally {
		rmSync(temp, { force: true });
	}
}

/**
 * 严格按开关和区域标签解析配置，未知字段不作为自动执行授权
 * @param raw 配置文件或管理请求中的变更
 */
function validate(raw: unknown): Partial<ISettings> {
	const invalid = tr("cli.settings.invalid", "设置无效，请检查选项名称和值", "Invalid setting name or value.");
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(invalid);
	for (const [key, value] of Object.entries(raw)) {
		if (!Object.hasOwn(defaults, key)) throw new Error(invalid);
		if (key === "locale") {
			if (typeof value !== "string" || value.length > 64 || value !== "auto" && !Intl.getCanonicalLocales(value).length) throw new Error(invalid);
		} else if (typeof value !== "boolean") throw new Error(invalid);
	}
	return raw;
}

/**
 * 读取最新设置以反映其他终端的修改，仅在明确变更时写回
 * @param home 实例目录
 * @param changes 本次要修改的选项
 */
export function settings(home: string, changes?: unknown): ISettings {
	if (changes !== undefined) return edit(home, "settings", () => {
		const next = { ...settings(home), ...validate(changes) };
		write(home, "settings.json", next);
		return next;
	});
	const path = join(home, "settings.json");
	const current = existsSync(path) ? validate(JSON.parse(readFileSync(path, "utf8"))) : {};
	return { ...defaults, ...current };
}

/** 安装清单的策略属于当前用户，不能由翻译资源声明或在升级时改写 */
interface IInstalledLanguage extends ILanguagePack {
	/** 与规范地区共同确定语言包身份，如 `lang-ja` */
	id: string;

	/** 已安装词典的发行版本，如 `1.0.0` */
	version: string;

	/** 是否启用此包 */
	enabled: boolean;

	/** 同地区译文的选择顺序，数值越大越优先 */
	priority: number;

	/** 是否允许按固定市场清单查找更新 */
	fromMarket: boolean;
}

/** 纯文本语言包的最大字节数 */
export const languageLimit = 2 * 1024 * 1024;

/** 配置或安装包错误只显示固定说明，避免将解析器回显的原文、目录或命令传给界面 */
function invalidLanguage() {
	return new Error(tr("cli.language.manifest", "语言包或安装清单无效", "Invalid language pack or installation list."));
}

/**
 * 校验可安装词典的身份和版本，匿名资源仅供预览
 * @param raw 不含本机授权和优先级的语言资源
 */
function installationPack(raw: unknown) {
	const pack = validateLanguagePack(raw);
	if (!pack.id || !pack.version) throw invalidLanguage();
	return { ...pack, id: pack.id, version: pack.version };
}

/**
 * 逐个核验已安装词典，缺少来源或启停策略时拒绝整份清单
 * @param home 实例目录
 */
export function languages(home: string): IInstalledLanguage[] {
	const path = join(home, "languages.json");
	if (!existsSync(path)) return [];
	const text = readFileSync(path, "utf8");
	try {
		const data: unknown = JSON.parse(text);
		if (!Array.isArray(data)) throw invalidLanguage();
		const identities = new Set<string>();
		return data.map(entry => {
			if (!entry || typeof entry !== "object") throw invalidLanguage();
			const { enabled, priority, fromMarket, ...raw } = entry;
			const pack = installationPack(raw);
			const identity = pack.locale + ":" + pack.id;
			if (identities.has(identity) || typeof enabled !== "boolean" || !Number.isSafeInteger(priority)
				|| typeof fromMarket !== "boolean") throw invalidLanguage();
			identities.add(identity);
			return { ...pack, enabled, priority, fromMarket };
		}).sort(comparePacks);
	} catch {
		// 不回显解析器携带的词典原文，也不能以空清单覆盖用户配置
		throw new Error(tr("cli.language.registry", "语言清单无效，请修复或移开 languages.json 后重新安装语言包",
			"Invalid language list. Repair or move languages.json aside and reinstall the language packs."));
	}
}

/**
 * 分开核对组件兼容性及逐键参数，管理界面仅返回未采用的组件和键名
 * @param home 实例目录
 * @param packs 当前安装清单或即将安装的单个纯数据词典
 * @param installing 是否需要在写入前核对完整包承诺，组件升级后按键回退
 */
export function languageProjection(home: string, packs: ILanguagePack[], installing = false) {
	if (!packs.length) return [];
	const registry = records(home);
	const source = installedCatalog(registry);
	const versions = new Map([["app", appVersion]]);
	for (const item of registry) {
		// 保留未授权版本的命名空间，但不能把它的键误交给同前缀插件
		const component = "plugin." + item.id;
		const usable = item.enabled && Object.hasOwn(source.components, component);
		versions.set(component, usable ? item.version : "");
	}
	return packs.map(pack => {
		// 只交付资源字段，不把来源及其他安装配置作为普通语言包的输入
		const { id, name, locale, version, priority, complete, targets, messages } = pack;
		const candidate: ILanguagePack = { id, name, locale, version, priority, complete, messages };
		const incompatible: string[] = [];

		// 根据所有已登记的组件识别最长前缀，防止 plugin.a 声明越权覆盖 plugin.a.b
		const names = [...new Set([...versions.keys(), ...Object.keys(targets ?? {})])];
		if (targets) {
			const compatible = Object.fromEntries(Object.entries(targets).filter(([key, range]) => {
				if (satisfies(versions.get(key) ?? "", range, { includePrerelease: true })) return true;
				incompatible.push(key);
				return false;
			}));
			candidate.targets = compatible;
		}
		candidate.messages = Object.fromEntries(Object.entries(messages).filter(([key]) => {
			const owner = componentOf(key, names);
			return !!owner && !!versions.get(owner) && (!candidate.targets || Object.hasOwn(candidate.targets, owner));
		}));

		// 不把缺参或无效分支计作生效来源，也不在诊断中保留模板内容
		const filtered = compatibleMessages(candidate, source);
		const rejected = Object.keys(candidate.messages).filter(key => !Object.hasOwn(filtered.messages, key));
		const active = pack.enabled !== false && Object.keys(filtered.messages).length ? filtered : undefined;
		if (installing && active?.complete) {
			if (rejected.length) throw invalidLanguage();
			assertComplete(active, source);
		}
		return { active, incompatible, rejected };
	});
}

/**
 * 仅向运行中的工作台和 CLI 提供启用且兼容的消息
 * @param home 实例目录
 * @param packs 已校验的纯数据词典或安装记录
 */
export function activeLanguages(home: string, packs: ILanguagePack[] = languages(home)): ILanguagePack[] {
	return languageProjection(home, packs).flatMap(row => row.active ?? []).sort(comparePacks);
}

/**
 * 从限长 UTF-8 数据安装单个词典，校验及版本核对完成后再按地区和包标识原子替换
 * @param home 实例目录
 * @param data 用户上传的 JSON 或已经过市场摘要校验的原始字节
 * @param item 经过核对的市场条目，手动导入时为空
 * @param auto 是否来自定时任务，不恢复用户刚卸载的语言包
 */
export function installLanguage(home: string, data: Uint8Array, item?: IMarketItem, auto = false) {
	if (data.byteLength > languageLimit) throw invalidLanguage();
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
	} catch {
		throw invalidLanguage();
	}
	const pack = installationPack(raw);
	const { id, version } = pack;
	if (item && (item.kind !== "language" || pack.locale !== item.locale || id !== item.id || version !== item.version)) {
		throw new Error(tr("cli.language.conflict", "语言包标识、地区或版本与市场记录不一致", "Language pack ID, locale or version does not match the marketplace."));
	}

	// 版本不兼容只影响当前组件，完整包需额外通过可用组件的全部必需项检查
	const available = languageProjection(home, [pack], true)[0]?.active;
	if (!available) throw new Error(tr("cli.language.incompatible", "语言包与当前应用和插件版本不兼容", "No compatible language resources for this app or its plugins."));

	edit(home, "languages", () => {
		const current = languages(home);
		const old = current.find(entry => entry.locale === pack.locale && entry.id === id);
		if (auto && !old?.fromMarket) return;
		if (old && gt(old.version, version)) {
			if (auto) return;
			throw new Error(tr("cli.language.downgrade", "已安装的语言包版本更新", "A newer language pack is already installed."));
		}

		// 同版本可导入修订后的本地译文，启停和优先级始终由用户控制
		const next: IInstalledLanguage = { ...pack, enabled: old?.enabled ?? true, priority: old?.priority ?? 0, fromMarket: !!item };
		write(home, "languages.json", [...current.filter(entry => entry !== old), next]);
	});
}

/**
 * 核对已安装的市场词典，不自动替换用户手动导入的同名资源
 * @param home 实例目录
 * @param auto 是否同时安装可用的新版本
 */
export async function checkLanguages(home: string, auto: boolean) {
	const current = languages(home).filter(pack => pack.fromMarket);
	if (!current.length) return [];
	const items = await market();
	const available = items.filter(item => item.kind === "language" && current.some(pack =>
		pack.id === item.id && pack.locale === item.locale && gt(item.version, pack.version)));
	if (!auto) return available;
	for (const item of available) installLanguage(home, await marketBytes(item), item, true);
	return [];
}

/**
 * 从同一地区中选择唯一的安装或市场条目
 * @param entries 已限定为语言资源的候选集
 * @param target 地区或完整安装标识，多包时须指定 `ja:lang-ja`
 */
function selectPack<T extends Pick<IMarketItem, "id" | "locale">>(entries: T[], target: string): T {
	const [tag, id, ...rest] = target.split(":");
	if (!tag || id === "" || rest.length) throw invalidLanguage();
	let locale: string;
	try {
		locale = new Intl.Locale(tag).baseName;
	} catch {
		throw invalidLanguage();
	}
	const matches = entries.filter(entry => entry.locale === locale && (!id || entry.id === id));
	if (matches.length > 1) throw new Error(tr("cli.language.ambiguous", "同一地区有多个语言包，请指定 地区:包标识", "Multiple language packs match. Specify locale:id."));
	if (!matches[0]) throw new Error(tr("cli.language.notFound", "请检查语言包名称和市场目录", "Check the language tag and marketplace catalog."));
	return matches[0];
}

/**
 * 处理网页与命令行共用的单包变更，地区与标识均不作为文件路径
 * @param home 实例目录
 * @param action 安装、更新、移除、启停或调整优先级
 * @param target 语言标签或包含包标识的选择器，如 `ja:lang-ja`
 * @param priority 用户指定的新优先级
 */
export async function manageLanguage(home: string, action: string, target: string, priority?: number) {
	if (action === "install" || action === "update") {
		const current = action === "update" ? selectPack(languages(home), target) : undefined;
		const items = (await market()).filter(entry => entry.kind === "language");
		const item = selectPack(items, current ? current.locale + ":" + current.id : target);
		return installLanguage(home, await marketBytes(item), item);
	}

	const removed = edit(home, "languages", () => {
		const packs = languages(home);
		const selected = selectPack(packs, target);
		if (action === "remove") packs.splice(packs.indexOf(selected), 1);
		else if (action === "priority" && priority !== undefined && Number.isSafeInteger(priority)) selected.priority = priority;
		else if (action === "enable" || action === "disable") selected.enabled = action === "enable";
		else throw invalidLanguage();

		write(home, "languages.json", packs);
		if (action === "remove" && !packs.some(pack => pack.locale === selected.locale)) return selected.locale;
	});
	if (removed && settings(home).locale === removed) settings(home, { locale: "auto" });
}

/**
 * 管理实例更新开关和命令行语言，列表仅输出语言元数据
 * @param home 实例目录
 * @param args 完整子命令及参数
 */
export async function preferenceCommand(home: string, args: string[]) {
	const [command, name, value] = args;
	if (command === "settings") {
		if (!name) return console.log(JSON.stringify(settings(home), null, 2));
		if (args.length !== 3 || !["check", "app", "plugins", "languages"].includes(name) || !["on", "off"].includes(value!)) {
			throw new Error("ainsights settings <check|app|plugins|languages> <on|off>");
		}
		console.log(JSON.stringify(settings(home, { [name]: value === "on" }), null, 2));
		return;
	}
	if (name === "market") {
		for (const item of await market()) if (item.kind === "language") console.log(item.locale + ":" + item.id, item.version, item.name);
	} else if (!name || name === "list") {
		console.log("en English\nzh-CN 简体中文");
		for (const pack of languages(home)) console.log(pack.locale + ":" + pack.id, pack.version, pack.name,
			pack.enabled ? tr("cli.language.enabled", "已启用", "Enabled") : tr("cli.language.disabled", "已禁用", "Disabled"), pack.priority);
	} else if (name === "priority" && value && args.length === 4 && /^-?\d+$/.test(args[3]!)) {
		await manageLanguage(home, name, value, Number(args[3]));
		console.log(value, args[3]);
	} else if (value && args.length === 3) {
		if (name === "use") settings(home, { locale: value });
		else if (name === "install" && /\.json$/i.test(value) && !/^[a-z-]{2,}:\w/i.test(value)) {
			// 只有本机 CLI 可以自行选择文件，网页接口通过原始字节上传
			const file = statSync(value, { throwIfNoEntry: false });
			if (!file?.isFile() || file.size > languageLimit) throw invalidLanguage();
			installLanguage(home, readFileSync(value));
		} else await manageLanguage(home, name, value);
		console.log(value);
	} else throw new Error("ainsights language list|market|install|update|remove|enable|disable|priority|use [locale[:id] | file.json] [priority]");
}
