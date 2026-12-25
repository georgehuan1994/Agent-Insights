import validRange from "semver/ranges/valid.js";
import valid from "semver/functions/valid.js";

/** 独立发行的纯文本资源，启停及优先级由安装端维护 */
export interface ILanguagePack {
	/** 包标识，与地区共同确定已安装项，匿名预览可省略 */
	id?: string;

	/** BCP 47 语言标签，如 `ja-JP` */
	locale: string;

	/** 以目标语言书写的语言名称，如 `日本語` */
	name: string;

	/** 资源发行版本 */
	version?: string;

	/** 逐组件的版本范围，如 `{ "app": "^1.0.0", "plugin.my-agent": ">=2 <3" }` */
	targets?: Record<string, string>;

	/** 是否承诺覆盖所有目标组件的普通文案，默认仅作预览 */
	complete?: boolean;

	/** 可公开补译的完整键与未插值模板 */
	messages: Record<string, string>;

	/** 是否启用，仅允许安装记录设置，缺省为启用 */
	enabled?: boolean;

	/** 用户赋予的优先级，较大的数值先查，默认零 */
	priority?: number;
}

/** 同一地区同一模板的胜出来源与其余供应者 */
export interface IPackConflict {
	/** 规范地区 */
	locale: string;

	/** 有多个来源的完整键，包含复数后缀 */
	key: string;

	/** 当前生效的包标识 */
	winner: string;

	/** 被覆盖的包标识，按移除上层后的生效顺序排列 */
	overridden: string[];
}

/** 只使用经过审核的资源，复数分支不能绕过根键限制 */
export const protectedKeys = new Set([
	"web.openOriginalFileInVsCode", "web.theOriginalFileMayContainInformationRedacted",
	"web.manage.trustRisk", "web.manage.changeVersion", "web.manage.trustHelp", "web.manage.reviewTrust", "web.manage.trustEnable",
	"cli.plugin.trust", "cli.plugin.review",
]);

/** 模板只允许命名参数 */
export const marker = /\{([A-Za-z][\w]*)\}/g;
const forbidden = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|<\/?[A-Za-z][^>]*>|\$t\(/;
const fields = new Set(["id", "name", "locale", "version", "targets", "messages", "complete"]);

/**
 * 将终端语言、浏览器偏好与译者地区统一为规范标签
 * @param value 语言标签或终端环境值，如 `fr_CA.UTF-8`
 * @returns 无效地区返回空字符串
 */
export function canonical(value: string): string {
	try {
		return new Intl.Locale(value.split(/[.@]/)[0]!.replaceAll("_", "-")).baseName;
	} catch {
		return "";
	}
}

/**
 * 判断键或其分支是否只允许使用官方资源
 * @param key 完整消息标识
 */
export function isProtected(key: string) {
	return protectedKeys.has(key) || protectedKeys.has(key.replace(/\.(zero|one|two|few|many|other)$/, ""));
}

/**
 * 核对模板的命名参数集合，允许重排和重复引用同一参数
 * @param original 组件声明的未插值默认值
 * @param candidate 候选文本
 */
export function matches(original: string, candidate: string) {
	if (original === candidate || !original.includes("{") && !candidate.includes("{")) return true;
	const expected = new Set(original.match(marker));
	const found = new Set(candidate.match(marker));
	return expected.size === found.size && [...expected].every(token => found.has(token));
}

/**
 * 检查独立文本资源的大小、控制字符及模板语法
 * @param value 一个模板的 JSON 值
 */
export function validTemplate(value: unknown): value is string {
	return typeof value === "string" && value.length <= 4096 && !!value.trim() && !forbidden.test(value) &&
		!/[{}]/.test(value.replace(marker, ""));
}

/**
 * 返回声明覆盖的组件，插件 ID 可带点，先匹配最长的完整组件名
 * @param key 完整消息键
 * @param components 正式目录或包所声明的组件
 */
export function componentOf(key: string, components: readonly string[]) {
	if (!key.startsWith("plugin.")) return /^(web|cli|core)\./.test(key) && components.includes("app") ? "app" : undefined;
	let best: string | undefined;
	for (const id of components) if (id.length > (best?.length ?? 0) && key.startsWith(id + ".")) best = id;
	return best;
}

/**
 * 校验外部资源的封装和单条安全性，语义上的缺参由逐键解析器回退
 * @param raw 尚未附加本地启停和优先级的 JSON
 * @param inspect 检查工具允许收集受保护键和越权键，安装时一律拒绝
 */
export function parsePack(raw: unknown, inspect = false): ILanguagePack {
	const pack = raw as ILanguagePack;
	if (!pack || typeof pack !== "object" || Array.isArray(pack) || Object.keys(pack).some(k => !fields.has(k)) ||
		typeof pack.locale !== "string" || !/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/.test(pack.locale) ||
		typeof pack.name !== "string" || !pack.name.trim() || pack.name.length > 100 || forbidden.test(pack.name) ||
		pack.id !== undefined && (typeof pack.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(pack.id)) ||
		pack.version !== undefined && (typeof pack.version !== "string" || !valid(pack.version)) ||
		pack.complete !== undefined && typeof pack.complete !== "boolean" ||
		!pack.messages || typeof pack.messages !== "object" || Array.isArray(pack.messages)) throw new Error("language.invalid");

	const tag = canonical(pack.locale);
	const entries = Object.entries(pack.messages);
	if (!tag || !entries.length || entries.length > 10_000 || new TextEncoder().encode(JSON.stringify(pack)).length > 2 * 1024 * 1024) {
		throw new Error("language.invalid");
	}
	if (pack.targets !== undefined) {
		if (!pack.targets || typeof pack.targets !== "object" || Array.isArray(pack.targets)) throw new Error("language.invalid");
		const targets = Object.entries(pack.targets);
		if (!targets.length || targets.length > 1000) throw new Error("language.invalid");
		for (const [id, range] of targets) {
			if ((id !== "app" && !/^plugin\.[a-z][a-z0-9.-]*$/.test(id)) || id.length > 180 ||
				typeof range !== "string" || !range.trim() || range.length > 256 || forbidden.test(range) || !validRange(range)) {
				throw new Error("language.invalid");
			}
		}
	}

	const components = pack.targets && Object.keys(pack.targets);
	for (const [key, value] of entries) {
		if (!/^[a-zA-Z][\w-]*(\.[a-zA-Z0-9][\w-]*)+$/.test(key) || key.length > 180 || !validTemplate(value)) {
			throw new Error("language.template");
		}
		if (!inspect && isProtected(key)) throw new Error("language.protected");
		if (!inspect && (!/^(web|core|cli|plugin\.[a-z][\w.-]*)\./.test(key) || components && !componentOf(key, components))) {
			throw new Error("language.namespace");
		}
	}
	return { ...pack, locale: tag, ...(pack.targets && { targets: { ...pack.targets } }), messages: Object.fromEntries(entries) };
}

/**
 * 先按用户显式优先级，再按稳定标识升序，地区回退独立于安装时间
 * @param a 左侧记录
 * @param b 右侧记录
 */
export function comparePacks(a: ILanguagePack, b: ILanguagePack) {
	const left = a.id ?? "", right = b.id ?? "";
	return (b.priority ?? 0) - (a.priority ?? 0) || (left === right ? 0 : left < right ? -1 : 1);
}

/**
 * 汇总有效译文的多个独立供应者
 * @param packs 已按组件版本过滤的资源
 */
export function packConflicts(packs: ILanguagePack[]): IPackConflict[] {
	const keys = new Map<string, IPackConflict>();
	for (const pack of packs.filter(pack => pack.enabled !== false).sort(comparePacks)) {
		const locale = canonical(pack.locale);
		const id = pack.id ?? pack.name;
		for (const key of Object.keys(pack.messages)) {
			if (isProtected(key)) continue;
			const token = locale + ":" + key;
			const row = keys.get(token);
			if (row) row.overridden.push(id);
			else keys.set(token, { locale, key, winner: id, overridden: [] });
		}
	}
	return [...keys.values()].filter(row => row.overridden.length);
}
