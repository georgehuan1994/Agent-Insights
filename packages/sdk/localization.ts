import type { IEntity } from "./entity.js";

/** 模板参数的语义类型，时间与时长以毫秒计 */
export type TArgKind = "raw" | "number" | "integer" | "durationMs" | "instantMs" | "bytes" | "list" | "message";

/** 地区复数规则的类别 */
export type TPlural = "zero" | "one" | "two" | "few" | "many" | "other";

/** 由组件声明、可供独立语言包补译的消息定义 */
export interface IMessageDefinition {
	/** 未填值的英文默认模板，如 `Read {path}` */
	defaultMessage: string;

	/** 模板中每个命名参数的类型，无参数时为空对象 */
	args: Record<string, TArgKind>;

	/** 选择复数分支的数值参数名 */
	pluralBy?: string;

	/** 供译者参考的使用场景 */
	context: string;

	/** 以地区为键的内置译文，可按地区定义不同复数分支 */
	translations?: Record<string, string | Partial<Record<TPlural, string>>>;
}

/** 对插件自身消息目录的引用，不携带已拼接的展示标题 */
export interface IMessageRef {
	/** 插件内唯一的局部键，如 `readFile` */
	key: string;

	/** 未格式化的命名参数，嵌入的消息引用沿用相同插件作用域 */
	args?: Record<string, string | number | string[] | IMessageRef>;
}

/** 明确区分产品原文和应用生成文案 */
export type TDisplayText = {
	/** 需原样保留的用户输入、产品标题或技术名称 */
	raw: string;
} | {
	/** 需按当前语言渲染的消息 */
	message: IMessageRef;
};

/** 宿主向工作台传递的展示消息引用，模板仅存放在所属插件的消息目录 */
export interface ILocalizedMessage extends IMessageRef {
	/** 由宿主为附加诊断绑定的词典所属插件，其他消息沿用当前入口 */
	plugin?: string;
}

/** 活动预览中的本地化短语，完整预览沿用声明顺序 */
export interface IPreviewMessage extends ILocalizedMessage {
	/** 是否为操作清单的单行结果，每条回执至多指定一项，未指定时仅展示执行状态 */
	primary?: boolean;
}

/** 按消息键、语言标签依次索引的纯文本模板，如 `{ readFile: { en: "Read file", zh: "读取文件" } }` */
export type TTranslations = Record<string, Record<string, string>>;

/**
 * 将插件独立维护的语言文件按消息键合并，供索引和展示共用
 * @param id 插件标识，用于生成译者上下文
 * @param en 定义可用键和默认模板的英语词典
 * @param locales 其他语言的完整译文，如 `{ zh, ja, ko }`
 * @param nested 各模板中允许嵌套局部消息的参数名
 * @returns 清单使用的消息定义和产品用于固定索引的文本
 */
export function pluginTranslations<K extends string, L extends string>(id: string, en: Record<K, string>,
	locales: Record<L, Record<NoInfer<K>, string>>, nested: Record<string, string[]> = {}) {
	// 将语言文件转置一次，避免解析每条活动时重建同一份消息目录
	const tags = Object.keys(locales) as L[];
	const result = Object.create(null) as Record<K, Record<L | "en", string>>;
	for (const key of Object.keys(en) as K[]) {
		const entry = Object.create(null) as Record<L | "en", string>;
		for (const tag of tags) entry[tag] = locales[tag][key];
		entry.en = en[key];
		result[key] = entry;
	}

	// 在清单生成时确定参数类型，保留原文参数和嵌套消息的边界
	const messages: Record<string, IMessageDefinition> = {};
	for (const [key, translations] of Object.entries({ ...result as TTranslations, verbatim: { en: "{text}", zh: "{text}" } })) {
		const defaultMessage = translations.en!;
		const args: IMessageDefinition["args"] = {};
		for (const match of defaultMessage.matchAll(/\{(\w+)\}/g)) {
			const name = match[1]!;
			args[name] = nested[key]?.includes(name) ? "message"
				: /^(count|index|start|end|line|ms)$/.test(name) ? "integer" : "raw";
		}
		messages[key] = { defaultMessage, translations, args, context: "plugin." + id + " / " + key,
			...(args.count === "integer" && { pluralBy: "count" }) };
	}
	return { translations: result, messages };
}

/** 静态展示字段直接引用词典，检索属性另存原文和消息键 */
type TLabel<F extends string> = F extends "message"
	? Record<"message", IMessageRef> & Record<"code", string>
	: F extends "title" | "label" ? Record<"label", TDisplayText>
	: F extends "notice" ? Record<"notice", TDisplayText>
	: F extends "name" ? Record<"name", string> & Record<"nameMessage", IMessageRef>
	: Record<F, string> & Record<`${F}Key`, string>;

/**
 * 将来源中的静态标签绑定到词典键，索引文本固定使用声明的语言，展示语言由宿主选择
 * @param translations 随插件发布的词典，每项应提供英文默认模板
 * @param indexLocale 与浏览器无关的固定索引语言
 */
export function pluginLabels<T extends TTranslations>(translations: T, indexLocale = "en") {
	/**
	 * 生成可展开到活动或属性中的静态标签，动态原文不应调用此函数
	 * @param field 需要本地化的展示字段
	 * @param key 插件词典中未插值的静态消息键
	 */
	return function label<F extends string>(field: F, key: keyof T & string): TLabel<F> {
		const entry = translations[key]!;
		const value = entry[indexLocale] ?? entry.en ?? key;
		const message = { key };
		if (field === "message") return { code: key, message } as TLabel<F>;
		if (field === "title" || field === "label") return { label: { message } } as TLabel<F>;
		if (field === "notice") return { notice: { message } } as TLabel<F>;
		if (field === "name") return { name: value, nameMessage: message } as TLabel<F>;
		return { [field]: value, [field + "Key"]: key } as TLabel<F>;
	};
}

/**
 * 把来源提供的可翻译短语与原文预览分开，固定索引文本不重复拼进展示结果
 * @param item 已建立属性的活动
 * @param original 不进入翻译模板的原生名称、命令或用户输入
 * @param parts 来自已核对的枚举和读数，保留缺失值与零值的差别
 */
export function localizePreview(item: Pick<IEntity, "annotations" | "attributes">, original: unknown, ...parts: (IPreviewMessage | undefined)[]) {
	const messages = parts.filter(p => p !== undefined);
	if (!messages.length || !item.attributes) return;
	item.annotations = messages.map(({ primary, ...message }) => ({ message, ...(primary !== undefined && { primary }) }));
	item.attributes.previewGenerated = true;
	if (typeof original === "string" && original) item.attributes.previewOriginal = original;
}
