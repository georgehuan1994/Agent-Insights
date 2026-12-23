import validRange from "semver/ranges/valid.js";

/** 模板只接受原始文本和可按区域格式化的数值 */
export type TArguments = Readonly<Record<string, string | number>>;

/** 市场分发的纯文本词典，安装器另行核对来源、大小和适用版本 */
export interface ILanguagePack {
	/** BCP 47 语言标签，如 `fr-CA` */
	locale: string;

	/** 以目标语言书写的语言名称，如 `Français` */
	name: string;

	/** 资源发行版本，省略时沿用安装记录 */
	version?: string;

	/** 适用组件及语义化版本范围，如 `{ "app": "^1.0.0", "plugin.my-agent": ">=2 <3" }`，省略时不限制版本 */
	targets?: Record<string, string>;

	/** 以组件和消息标识组成的模板，如 `web.settings` */
	messages: Record<string, string>;
}

const marker = /\{([A-Za-z][\w]*)\}/g;
const forbidden = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|<\/?[A-Za-z][^>]*>|\$t\(/;
let current = localeContext("zh-CN");
let provider: (() => ReturnType<typeof localeContext> | undefined) | undefined;
let resources = new Map<string, Map<string, string>>();

/**
 * 规范化语言标签，忽略终端字符集后缀
 * @param value 语言标签或环境变量值，如 `fr_CA.UTF-8`
 * @returns 合法标签或空字符串
 */
function canonical(value: string): string {
	try {
		return new Intl.Locale(value.split(/[.@]/)[0]!.replaceAll("_", "-")).baseName;
	} catch {
		return "";
	}
}

/**
 * 校验受限的语言资源，拒绝入口、嵌套对象、控制字符和可执行模板
 * @param raw 由安装器按体积限制读取的 JSON 值
 * @returns 经过校验的资源副本，格式错误时抛出异常
 */
export function validateLanguagePack(raw: unknown): ILanguagePack {
	const pack = raw as ILanguagePack;
	const invalid = getLocale().startsWith("zh") ? "语言包格式无效" : "Invalid language pack";
	if (!pack || typeof pack !== "object" || Object.keys(pack).some(k => !["name", "locale", "version", "targets", "messages"].includes(k)) ||
		typeof pack.locale !== "string" || !/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/.test(pack.locale) ||
		typeof pack.name !== "string" || !pack.name.trim() || pack.name.length > 100 || forbidden.test(pack.name) ||
		pack.version !== undefined && (typeof pack.version !== "string" || !/^[\w.+-]{1,64}$/.test(pack.version)) ||
		!pack.messages || typeof pack.messages !== "object" || Array.isArray(pack.messages)) throw new Error(invalid);

	// 指定适用范围时只接受宿主或插件标识，实际版本由服务端按当前安装状态核对
	if (pack.targets !== undefined) {
		if (!pack.targets || typeof pack.targets !== "object" || Array.isArray(pack.targets)) throw new Error(invalid);
		const targets = Object.entries(pack.targets);
		if (!targets.length || targets.length > 1000) throw new Error(invalid);
		for (const [id, range] of targets) {
			if ((id !== "app" && !/^plugin\.[a-z][a-z0-9.-]*$/.test(id)) || id.length > 180 ||
				typeof range !== "string" || !range.trim() || range.length > 256 || forbidden.test(range) || !validRange(range)) throw new Error(invalid);
		}
	}

	// 官方内置语种由应用和插件发布，市场资源只能扩充其他语言
	const tag = canonical(pack.locale);
	const entries = Object.entries(pack.messages);
	if (!tag || tag === "en" || tag === "zh-CN" || tag === "zh" || !entries.length || entries.length > 10000) throw new Error(invalid);
	for (const [key, value] of entries) {
		if (!/^[a-zA-Z][\w-]*(\.[a-zA-Z0-9][\w-]*)+$/.test(key) || key.length > 180 ||
			typeof value !== "string" || !value.trim() || value.length > 4096 || forbidden.test(value) ||
			/[{}]/.test(value.replace(marker, ""))) throw new Error(getLocale().startsWith("zh") ? "译文格式无效" : "Invalid translation");
	}
	return { ...pack, locale: tag, messages: Object.fromEntries(entries) };
}

/**
 * 在全部词典校验成功后统一切换，失败时继续使用旧版
 * @param packs 当前启用的纯翻译资源
 */
export function setLanguagePacks(packs: ILanguagePack[]) {
	const next = new Map<string, Map<string, string>>();
	for (const pack of packs) {
		const { locale, messages } = validateLanguagePack(pack);
		const target = next.get(locale) ?? new Map<string, string>();
		for (const [key, message] of Object.entries(messages)) target.set(key, message);
		next.set(locale, target);
	}
	resources = next;
}

/**
 * 切换当前进程或浏览器的显示语言，不改变时区或原始数据
 * @param value 浏览器或终端的区域标签，如 `en-GB`
 */
export function setLocale(value: string) {
	current = localeContext(value);
}

/**
 * 为独立终端或网页请求创建区域格式和语言回退顺序
 * @param value 浏览器或终端的语言标签
 */
export function localeContext(value: string) {
	const locale = canonical(value) || "en";
	const { language, script } = new Intl.Locale(locale);

	// 先找地区和文字变体，再按通用语言与英语逐条回退
	const fallback = [...new Set([locale, ...(script ? [language + "-" + script] : []), language, "en"])];
	const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
	const plurals = new Intl.PluralRules(locale);
	return { locale, fallback, numbers, plurals };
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
 * 选择浏览器偏好列表中首个有对应资源的语言
 * @param preferred 按优先级排列的浏览器语言
 */
export function matchLocale(preferred: readonly string[]) {
	for (const candidate of preferred) {
		const tag = canonical(candidate);
		if (!tag) continue;
		const { language } = new Intl.Locale(tag);
		if (language === "zh" || language === "en" || resources.has(tag) || resources.has(language)) return tag;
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

/**
 * 检查译文是否保留原模板中的全部参数，防止遗漏或引入未声明的值
 * @param source 作者声明的原始模板
 * @param translation 市场或插件提供的候选译文
 */
function matches(source: string, translation: string) {
	if (source === translation || !source.includes("{") && !translation.includes("{")) return true;
	const expected = new Set(source.match(marker));
	const found = new Set(translation.match(marker));
	return expected.size === found.size && [...expected].every(token => found.has(token));
}

/**
 * 在宿主指定的模板中替换参数，插入的内容不会再次作为模板解析
 * @param template 包含命名参数的纯文本，如 `{count} items`
 * @param args 本次提示对应的参数
 */
function fill(template: string, args?: TArguments) {
	return args ? template.replace(marker, (token, key: string) => {
		const value = args[key];
		return !Object.hasOwn(args, key) ? token : typeof value === "number" ? number(value) : String(value);
	}) : template;
}

/**
 * 合并市场语言包与作者词典，单条翻译缺失时回退到作者默认文案
 * @param key 带作用域的消息标识，如 `plugin.codex.openFile`
 * @param original 默认模板
 * @param translations 按区域标签组织的作者译文
 * @param args 消息参数，其中 `count` 触发对应语言的复数规则
 */
export function message(key: string, original: string, translations: Readonly<Record<string, string>>, args?: TArguments): string {
	const { fallback, plurals } = context();
	const count = args?.count;
	for (const tag of fallback) {
		const dict = resources.get(tag);
		if (dict) {
			const form = typeof count === "number" ? dict.get(key + "." + plurals.select(count)) : undefined;
			const value = form ?? dict.get(key);
			if (value && matches(original, value)) return fill(value, args);
		}
		const text = translations[tag];
		if (typeof text === "string" && matches(original, text)) return fill(text, args);
	}
	return fill(original, args);
}

/**
 * 查询带英语和简体中文默认值的应用文案
 * @param key 组件内稳定的消息标识，如 `cli.help`
 * @param zh 简体中文模板
 * @param en 英语模板
 * @param args 提示所需的参数
 */
export function tr(key: string, zh: string, en: string, args?: TArguments): string {
	return message(key, en, { zh, en }, args);
}

/**
 * 查询独立资源中的消息，缺失时保留键名作为诊断线索
 * @param key 完整的消息标识
 * @param args 由宿主提供的参数
 */
export function t(key: string, args?: TArguments): string {
	for (const tag of context().fallback) {
		const value = resources.get(tag)?.get(key);
		if (value) return fill(value, args);
	}
	return key;
}
