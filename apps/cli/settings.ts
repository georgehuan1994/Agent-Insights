import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gt, satisfies, valid } from "semver";
import { tr, validateLanguagePack, type ILanguagePack } from "../../packages/i18n/index.js";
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

/**
 * 逐个验证语言包，防止外部修改过的文件成为可执行资源
 * @param home 实例目录
 */
export function languages(home: string): ILanguagePack[] {
	const path = join(home, "languages.json");
	if (!existsSync(path)) return [];
	const data: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!Array.isArray(data)) throw new Error(tr("cli.language.invalid", "语言包清单无效", "Invalid language pack list."));
	return data.map(validateLanguagePack);
}

/**
 * 只启用匹配当前应用或插件版本的语言资源，保留磁盘上的其他组件译文
 * @param home 实例目录
 * @param packs 已校验的词典，默认读取已安装版本
 */
export function activeLanguages(home: string, packs = languages(home)): ILanguagePack[] {
	if (!packs.some(pack => pack.targets)) return packs;
	const versions = new Map(records(home).map(item => ["plugin." + item.id, item.version]));
	versions.set("app", appVersion);
	return packs.flatMap(pack => {
		if (!pack.targets) return [pack];
		const targets = Object.entries(pack.targets).sort(([left], [right]) => right.length - left.length);
		const messages = Object.entries(pack.messages).filter(([key]) => {
			const match = targets.find(([id]) => id === "app" ? !key.startsWith("plugin.") : key.startsWith(id + "."));
			return match && satisfies(versions.get(match[0]) ?? "", match[1]);
		});
		return messages.length ? [{ ...pack, messages: Object.fromEntries(messages) }] : [];
	});
}

/**
 * 仅按市场中已核对的地区、版本和摘要安装翻译，不解析代码入口
 * @param home 实例目录
 * @param item 已选定的市场条目
 * @param auto 是否来自定时任务，不恢复用户刚卸载的语言包
 */
async function install(home: string, item: IMarketItem, auto: boolean) {
	const data = await marketBytes(item);
	const pack = validateLanguagePack(JSON.parse(data.toString("utf8")));
	if (pack.locale !== item.locale || pack.version && pack.version !== item.version) {
		throw new Error(tr("cli.language.conflict", "语言或版本与市场记录不一致", "Language or version does not match the catalog."));
	}
	if (!activeLanguages(home, [pack]).length) {
		throw new Error(tr("cli.language.incompatible", "语言包与当前应用和插件版本不兼容", "No compatible language resources for this app or its plugins."));
	}
	edit(home, "languages", () => {
		const current = languages(home);
		const old = current.find(entry => entry.locale === pack.locale);
		if (auto && !old) return;
		if (old?.version && valid(old.version) && !gt(item.version, old.version)) return;
		write(home, "languages.json", [...current.filter(entry => entry !== old), { ...pack, version: item.version }]);
	});
}

/**
 * 核对已安装语言的可用版本，按用户设置自动应用
 * @param home 实例目录
 * @param auto 是否同时安装可用的新版本
 */
export async function checkLanguages(home: string, auto: boolean) {
	const current = languages(home);
	if (!current.length) return [];
	const items = await market();
	const available = items.filter(item => item.kind === "language" && current.some(pack =>
		pack.locale === item.locale && (!pack.version || gt(item.version, pack.version))));
	if (!auto) return available;
	for (const item of available) await install(home, item, true);
	return [];
}

/**
 * 处理网页与命令行共用的语言包变更，内置语言不可卸载
 * @param home 实例目录
 * @param action 安装、更新或移除
 * @param locale 市场语言标签，如 ja
 */
export async function manageLanguage(home: string, action: string, locale: string) {
	if (action === "remove") {
		edit(home, "languages", () => write(home, "languages.json", languages(home).filter(pack => pack.locale !== locale)));
		if (settings(home).locale === locale) settings(home, { locale: "auto" });
		return;
	}
	if (action === "install" || action === "update") {
		const item = (await market()).find(entry => entry.kind === "language" && entry.locale === locale);
		if (item) return install(home, item, false);
	}
	throw new Error(tr("cli.language.notFound", "请检查语言包名称和市场目录", "Check the language tag and marketplace catalog."));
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
		for (const item of await market()) if (item.kind === "language") console.log(item.locale, item.version, item.name);
	} else if (!name || name === "list") {
		console.log("en English\nzh-CN 简体中文");
		for (const pack of languages(home)) console.log(pack.locale, pack.version ?? "", pack.name);
	} else if (value && args.length === 3) {
		if (name === "use") settings(home, { locale: value });
		else await manageLanguage(home, name, value);
		console.log(value);
	} else throw new Error("ainsights language list|market|install|update|remove|use [locale]");
}
