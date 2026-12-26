import type { IMessageDefinition, IMessageRef, TArgKind, TPlural } from "@agent-insights/sdk";
import { canonical, comparePacks, isProtected, marker, matches, parsePack, type ILanguagePack } from "./packs.js";
import names from "./languages.json" with { type: "json" };
import en from "./locales/en.json" with { type: "json" };
import zh from "./locales/zh-CN.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };
export { canonical, comparePacks, componentOf, isProtected, matches, packConflicts, protectedKeys, validTemplate,
	type ILanguagePack, type IPackConflict } from "./packs.js";

/** 纯文本接口接收未插值的原文或数值 */
export type TArguments = Readonly<Record<string, string | number>>;

/** 组件自带的地区模板，复数语法属于模板语言 */
type TDictionary = Readonly<NonNullable<IMessageDefinition["translations"]>>;

/** 只向开发者报告模板标识和原因，禁止记录参数原值 */
export interface ILanguageIssue {
	/** 消息完整键 */
	key: string;

	/** 校验未通过的原因 */
	code: "argument" | "unknown" | "parameters" | "cycle";

	/** 可选的资源包来源 */
	source?: string;
}

/** 工作台、管理中心和命令行共用的内置语言，以各自的语言显示名称 */
export const builtinLanguages = Object.entries(names);

// 词典沿用已有的 zh 键，地区标签单独控制数字、时间和语言菜单
const builtinTags = new Map(builtinLanguages.map(([tag]) => [new Intl.Locale(tag).language, tag]));
const tr = createTranslator(en, { zh, ja, ko });

/**
 * 查找地区对应的内置菜单项，卸载地区包时保留用户选择的语种
 * @param value 用户选择的地区标签，如 `ko-KR`
 * @returns 内置语言标签，未内置该语种时返回 undefined
 */
export function builtinLocale(value: string) {
	const locale = canonical(value);
	return locale ? builtinTags.get(new Intl.Locale(locale).language) : undefined;
}

let current = localeContext("zh-CN");
let provider: (() => ReturnType<typeof localeContext> | undefined) | undefined;
let revision = 0;
let resources = new Map<string, ILanguagePack[]>();
const diagnostics = new Map<string, ILanguageIssue>();

/**
 * 收集单键错误，避免同一问题随每一条活动重复出现
 * @param key 组件限定的键名
 * @param code 稳定诊断代码
 * @param source 可选的资源包 ID
 */
function report(key: string, code: ILanguageIssue["code"], source?: string) {
	if (diagnostics.size < 1000) diagnostics.set(JSON.stringify([key, code, source]), { key, code, source });
}

/** 当前词典代际内出现的消息诊断 */
export function languageIssues() {
	return [...diagnostics.values()];
}

/** 返回单调递增的资源与显示设置版本 */
export function getLocaleRevision() {
	return revision;
}

/** 为同源子窗口提供启用的词典副本，资源不含可执行模块 */
export function getLanguagePacks() {
	return structuredClone([...resources.values()].flat());
}

/**
 * 规范化后逐层删除地域、文字及其他变体，最后查英语
 * @param locale 规范化后的区域名称
 */
function candidates(locale: string) {
	const tags = [locale];
	let tag = locale;
	while (tag.includes("-")) {
		tag = tag.slice(0, tag.lastIndexOf("-"));
		tags.push(tag);
	}
	if (!tags.includes("en")) tags.push("en");
	return tags;
}

/**
 * 为独立终端或网页请求创建区域格式和语言回退顺序
 * @param value 浏览器或终端的语言标签
 */
export function localeContext(value: string) {
	const locale = canonical(value) || "en";
	const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
	const plurals = new Intl.PluralRules(locale);
	return { locale, fallback: candidates(locale), numbers, plurals, dir: direction(locale) };
}

/**
 * 切换显示语言，不改变快照、原始内容与用户选择
 * @param value 语言标签或环境变量值
 */
export function setLocale(value: string) {
	current = localeContext(value);
	diagnostics.clear();
	revision++;
}

/**
 * 依次校验离线翻译资源的结构、模板安全及命名空间
 * @param raw 未附带安装配置的资源包
 */
export function validateLanguagePack(raw: unknown): ILanguagePack {
	try {
		return parsePack(raw);
	} catch (error) {
		if (error instanceof Error && error.message === "language.protected") {
			throw new Error(tr("cli.language.protected"));
		}
		throw new Error(tr("cli.language.invalidResource"));
	}
}

/**
 * 校验整个新批次后原子替换词典，保留每一个候选供失配时向下回退
 * @param packs 安装端按组件版本过滤后的词典
 */
export function setLanguagePacks(packs: ILanguagePack[]) {
	const next = new Map<string, ILanguagePack[]>();
	for (const { enabled, priority, ...source } of packs.toSorted(comparePacks)) {
		if (enabled === false) continue;
		const pack = validateLanguagePack(source);
		const group = next.get(pack.locale) ?? [];
		if (priority !== undefined) pack.priority = priority;
		group.push(pack);
		next.set(pack.locale, group);
	}
	resources = next;
	diagnostics.clear();
	revision++;
}

/**
 * 接入服务端请求上下文，同步和异步处理共用同一套翻译函数
 * @param read 当前请求的区域设置，后台任务缺省使用进程语言
 */
export function setLocaleProvider(read: NonNullable<typeof provider>) {
	provider = read;
}

/** 优先使用当前请求的设置，浏览器和 CLI 无需注册请求上下文 */
function context() {
	return provider?.() ?? current;
}

/** 返回显示与格式化共用的区域标签 */
export function getLocale() {
	return context().locale;
}

/**
 * 基于文字系统判断主文档和嵌入式视图的书写方向
 * @param locale 当前语言或显式指定的标签
 */
export function direction(locale?: string): "ltr" | "rtl" {
	if (locale === undefined) return context().dir;
	const script = new Intl.Locale(canonical(locale) || "en").maximize().script;
	return script && /^(Arab|Hebr|Syrc|Thaa|Nkoo|Adlm|Rohg|Mand|Samr|Yezi)$/.test(script) ? "rtl" : "ltr";
}

/**
 * 选择浏览器偏好列表中首个有对应资源的地区，保留所选区域的数值格式
 * @param preferred 按优先级排列的浏览器语言
 */
export function matchLocale(preferred: readonly string[]) {
	for (const value of preferred) {
		const locale = canonical(value);
		if (!locale) continue;
		if (builtinTags.has(new Intl.Locale(locale).language) || candidates(locale).some(tag => tag !== "en" && resources.has(tag))) {
			return locale;
		}
	}
	return "en";
}

/**
 * 按当前显示区域格式化数值，保留毫秒等小数精度
 * @param value 计数、读数或时间间隔
 */
export function number(value: number) {
	return context().numbers.format(value);
}

const rules = new Map<string, Intl.PluralRules>();

/**
 * 以候选模板的实际语种决定复数，显示区域只负责格式化
 * @param tag 本次候选语种
 * @param count 原始数值
 */
function category(tag: string, count: number) {
	let rule = rules.get(tag);
	if (!rule) {
		rule = new Intl.PluralRules(tag);
		rules.set(tag, rule);
	}
	return rule.select(count) as TPlural;
}

/**
 * 查找经过占位符核验的模板，复数按具体分支、其他分支、通用值逐层回退
 * @param key 完整消息键
 * @param original 默认模板，独立资源查询可省略
 * @param translations 组件自带词典
 * @param count 用于选择复数的原始数值
 */
function template(key: string, original: string | undefined, translations: TDictionary, count?: number) {
	const external = !isProtected(key);
	for (const tag of context().fallback) {
		const form = typeof count === "number" ? category(tag, count) : undefined;
		for (const pack of external ? resources.get(tag) ?? [] : []) {
			const keys = form ? [key + "." + form, key + ".other", key] : [key];
			for (const candidate of keys) {
				const value = pack.messages[candidate];
				if (!value) continue;
				if (original === undefined || matches(original, value)) return value;
				report(candidate, "parameters", pack.id);
			}
		}
		const item = translations[tag];
		const value = typeof item === "string" ? item : form && (item?.[form] ?? item?.other);
		if (value !== undefined && (original === undefined || matches(original, value))) return value;
	}
	return original;
}

/**
 * 隔离 RTL 段落中嵌入的路径及未知方向的原始文本
 * @param text 传入的原文或预格式化结果
 */
function isolate(text: string) {
	return direction() === "rtl" ? "\u2068" + text + "\u2069" : text;
}

/**
 * 只对模板做一轮替换，原始参数中的占位符保持字面内容
 * @param source 未插值的文本
 * @param args 直接声明的标量参数
 */
function fill(source: string, args?: TArguments) {
	if (!args) return source;
	return source.replace(marker, (token, key: string) => {
		if (!Object.hasOwn(args, key)) return token;
		const value = args[key];
		return typeof value === "number" ? number(value) : isolate(String(value));
	});
}

/**
 * 查找已有标量消息，允许逐键覆盖原模板
 * @param key 组件限定的消息标识
 * @param original 英文默认模板
 * @param translations 按地区组织的组件自带模板
 * @param args 原始命名参数
 * @param pluralBy 复数选择参数，缺省使用 count
 */
export function message(key: string, original: string, translations: TDictionary, args?: TArguments, pluralBy = "count") {
	// 标量调用同样不可输出未替换的参数或无效数值
	if (original.includes("{")) {
		for (const match of original.matchAll(marker)) {
			const value = args && Object.hasOwn(args, match[1]!) ? args[match[1]!] : undefined;
			if (typeof value !== "string" && !Number.isFinite(value)) {
				report(key, "argument");
				return tr("core.message.unavailable");
			}
		}
	}
	const count = args?.[pluralBy];
	return fill(template(key, original, translations, typeof count === "number" ? count : undefined)!, args);
}

/** 英语默认文案可以按数量选择模板，other 也是导出目录时的默认值 */
type TDefault = string | Partial<Record<TPlural, string>> & Record<"other", string>;

/**
 * 绑定一个组件的独立语言文件，按英语键约束调用点及其他语言
 * @param defaults 英语默认模板，缺少对应语言时逐键回退
 * @param locales 组件的其他内置译文，键名与默认模板一致
 */
export function createTranslator<K extends string>(defaults: Record<K, TDefault>,
	locales: Record<"zh" | "ja" | "ko", Record<NoInfer<K>, NonNullable<TDictionary[string]>>>) {
	/**
	 * 在实际渲染时选择模板，避免切换语言后沿用缓存的译文
	 * @param key 组件限定的消息键，如 `web.formatAtLine`
	 * @param args 插值使用的原文或数值
	 */
	return function translate(key: K, args?: TArguments): string {
		// 旧快照中的动态键可能已不存在，局部回退以免中断整个视图
		if (!Object.hasOwn(defaults, key)) {
			report(key, "unknown");
			return tr("core.message.unavailable");
		}
		const item = defaults[key];
		const original = typeof item === "string" ? item : item.other;
		const translations = { en: item, zh: locales.zh[key], ja: locales.ja[key], ko: locales.ko[key] };
		return message(key, original, translations, args, typeof item !== "string" && original.includes("{n}") ? "n" : "count");
	};
}

/**
 * 查询独立资源中的消息，缺失时保留键名供诊断
 * @param key 完整消息标识
 * @param args 由宿主提供的参数
 */
export function t(key: string, args?: TArguments): string {
	const count = args?.count;
	return fill(template(key, undefined, {}, typeof count === "number" ? count : undefined) ?? key, args);
}

/**
 * 将声明过的原始量转换为当前区域的显示值
 * @param kind 组件定义的参数类型
 * @param value 未格式化的宿主值
 * @param zone 明确的显示时区
 */
function format(kind: TArgKind, value: unknown, zone: string) {
	const locale = getLocale();
	if (kind === "raw" && typeof value === "string") return isolate(value);
	if (kind === "list" && Array.isArray(value) && value.every(item => typeof item === "string")) {
		return new Intl.ListFormat(locale, { type: "conjunction" }).format(value.map(isolate));
	}
	if (typeof value !== "number" || !Number.isFinite(value)) return;
	if (kind === "number" || kind === "integer" && Number.isSafeInteger(value)) return number(value);
	if (kind === "instantMs" && Number.isFinite(new Date(value).getTime())) {
		return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium", timeZone: zone }).format(value);
	}
	if ((kind === "durationMs" || kind === "bytes") && value >= 0) {
		return new Intl.NumberFormat(locale, { style: "unit", unit: kind === "bytes" ? "byte" : "millisecond",
			unitDisplay: "short", maximumFractionDigits: 6 }).format(value);
	}
}

/**
 * 解析带类型的消息引用，子句与父消息共享组件作用域并限制最大深度
 * @param prefix 组件限定前缀，末尾带点，如 `plugin.demo.agent.`
 * @param ref 当前引用
 * @param definitions 组件声明的局部消息目录
 * @param timeZone 绝对时间使用的明确时区
 */
export function renderMessage(prefix: string, ref: IMessageRef, definitions: Readonly<Record<string, IMessageDefinition>>, timeZone = "UTC"): string {
	const stack = new Set<IMessageRef>();
	let remaining = 1024;

	/**
	 * 在单个根引用内解析全部子句，任何参数无效均不插入未经核验的文本
	 * @param item 同一组件下的消息
	 */
	function resolve(item: IMessageRef): string | undefined {
		const key = prefix + item.key;
		if (stack.has(item) || stack.size >= 16 || --remaining < 0) {
			report(key, "cycle");
			return;
		}
		const def = Object.hasOwn(definitions, item.key) ? definitions[item.key] : undefined;
		if (!def) {
			report(key, "unknown");
			return;
		}
		const args = item.args ?? {};
		if (Object.keys(args).length !== Object.keys(def.args).length) {
			report(key, "argument");
			return;
		}
		stack.add(item);
		try {
			const values = new Map<string, string>();
			for (const [name, kind] of Object.entries(def.args)) {
				const value = Object.hasOwn(args, name) ? args[name] : undefined;
				const result = kind === "message" && value && typeof value === "object" && "key" in value
					? resolve(value) : format(kind, value, timeZone);
				if (result === undefined) {
					report(key, "argument");
					return;
				}
				values.set(name, result);
			}
			const count = def.pluralBy ? args[def.pluralBy] : undefined;
			const text = template(key, def.defaultMessage, def.translations ?? {}, typeof count === "number" ? count : undefined)!;
			// 在实际拼接前限制嵌套模板重复引用造成的输出放大
			let length = text.length;
			for (const match of text.matchAll(marker)) {
				const value = values.get(match[1]!);
				if (value === undefined || (length += value.length - match[0].length) > 256 * 1024) {
					report(key, "argument");
					return;
				}
			}
			return text.replace(marker, (_, name: string) => values.get(name)!);
		} finally {
			stack.delete(item);
		}
	}
	return resolve(ref) ?? tr("core.message.unavailable");
}

/**
 * 只在已选插件的局部目录中查词，完整 ID 直接作为命名空间
 * @param id 已登记的插件标识，可含点
 * @param ref 插件声明的引用
 * @param definitions 插件随版本声明的消息
 */
export function pluginMessage(id: string, ref: IMessageRef, definitions: Readonly<Record<string, IMessageDefinition>>) {
	return renderMessage("plugin." + id + ".", ref, definitions);
}
