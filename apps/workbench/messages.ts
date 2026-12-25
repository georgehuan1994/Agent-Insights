import { getLocale, message, tr } from "../../packages/i18n/index.ts";
import type { IContributions, ILocalizedMessage, TTranslations } from "@agent-insights/sdk";
import type { IPluginInfo, ISessionRow } from "../../packages/engine/protocol.ts";
import { catalog } from "./catalog.ts";

/** 工作台内置消息标识，市场语言包使用 `web.` 前缀 */
type TKey = keyof typeof catalog;
const bySource = new Map<string, TKey>((Object.keys(catalog) as TKey[]).map(key => [catalog[key][0], key]));

/**
 * 查询工作台文案，打开原文件的确认说明只使用应用自带的文案
 * @param key 工作台消息标识，如 `settings`
 */
export function w(key: TKey): string {
	const [zh, en] = catalog[key];
	if (key === "openOriginalFileInVsCode" || key === "theOriginalFileMayContainInformationRedacted") return getLocale().startsWith("zh") ? zh : en;
	return tr("web." + key, zh, en);
}

/**
 * 将旧版固定枚举和字段名称映射到显示语言，保留协议标识及未知标签
 * @param source 宿主或工作台声明的静态标签
 */
export function labelText(source: string) {
	const key = bySource.get(source);
	return key ? w(key) : source;
}

/** 时间轴完整用量统一使用英文千位分隔符，轨道名称和提示文案仍跟随界面语言 */
export const tokenCount = new Intl.NumberFormat("en-US");

const quantities = {
	activities: ["项活动", "activity", "activities"],
	operations: ["次操作", "operation", "operations"],
	actors: ["位执行者", "actor", "actors"],
	issues: ["项异常", "issue", "issues"],
	issuesGrouped: ["次异常", "issue", "issues"],
	records: ["条记录", "record", "records"],
	diagnostics: ["条诊断", "diagnostic", "diagnostics"],
	notes: ["条提示", "note", "notes"],
	images: ["张图片", "image", "images"],
	documents: ["份文档", "document", "documents"],
	edits: ["处修改", "edit", "edits"],
	files: ["个文件", "file", "files"],
	versions: ["个版本", "version", "versions"],
	reads: ["次读取", "read", "reads"],
	items: ["项", "item", "items"],
	tokens: ["Token", "token", "tokens"],
	tools: ["项工具", "tool", "tools"],
	namespaces: ["个命名空间", "namespace", "namespaces"],
} as const;

/**
 * 按目标语言选择复数并格式化数量，扩展语言包可覆盖完整短语
 * @param unit 计数对象
 * @param count 未经格式化的数量
 */
export function quantity(unit: keyof typeof quantities, count: number) {
	const [zh, one, other] = quantities[unit];
	const value = unit === "tokens" ? tokenCount.format(count) : count;
	return tr("web.count." + unit, "{count} " + zh, "{count} " + (count === 1 ? one : other), { count: value });
}

/**
 * 目录标题可能是用户输入，只有插件显式附加消息标识时才查找译文
 * @param row 会话行，可能来自当前快照以外的插件
 * @param plugins 该目录使用的插件版本
 */
export function sessionTitle(row: ISessionRow, plugins: IPluginInfo[]) {
	const ref = row.titleMessage;
	if (!ref) return row.title;
	const plugin = plugins.find(p => p.id === row.plugin);
	return message("plugin." + row.plugin + "." + ref.key, ref.defaultMessage ?? row.title, plugin?.translations?.[ref.key] ?? {}, ref.args);
}

/**
 * 翻译插件提供的目录异常提示，避免沿用已打开会话的词典
 * @param row 当前候选会话
 * @param plugins 目录的插件元数据
 */
export function sessionNotice(row: ISessionRow, plugins: IPluginInfo[]) {
	if (!row.notice) return;
	const dictionary = plugins.find(p => p.id === row.plugin)?.translations;
	const match = Object.entries(dictionary ?? {}).find(([, value]) => value?.zh === row.notice);
	return match ? message("plugin." + row.plugin + "." + match[0], row.notice, match[1]) : row.notice;
}

/**
 * 依插件版本构造独立译文，避免侧栏同时展开两个插件时串用词典
 * @param plugin 当前插件的公开元数据
 * @returns 仅替换展示标题的声明副本，不覆盖目录中的原始字段
 */
export function localizedContributions(plugin?: IPluginInfo): IContributions | undefined {
	if (!plugin?.contributes) return;
	const { id, contributes, translations } = plugin;
	const byTitle = new Map(Object.entries(translations ?? {}).map(([key, value]) => [value?.zh, key]));

	/**
	 * 翻译具有相同标题声明的字段、指标、轨道、列和检查器
	 * @param list 插件贡献项
	 */
	function localize<T extends {
		/** 默认展示标题 */
		title: string;

		/** 可选的消息标识和参数 */
		titleMessage?: ILocalizedMessage;
	}>(list?: T[]) {
		return list?.map(item => {
			const ref = item.titleMessage;
			const key = ref?.key ?? byTitle.get(item.title);
			if (!key) return item;
			const title = message("plugin." + id + "." + key, ref?.defaultMessage ?? item.title, translations?.[key] ?? {}, ref?.args);
			return { ...item, title };
		});
	}

	return {
		fields: localize(contributes.fields), metrics: localize(contributes.metrics), tracks: localize(contributes.tracks),
		columns: localize(contributes.columns), inspectors: localize(contributes.inspectors),
	};
}

// 只在展示时查找插件作者提供的声明及标签，快照、证据与查询条件始终使用原始数据
let currentPlugin = "";
let translations: TTranslations | undefined;
const declared = new Map<string, string>();

/**
 * 绑定当前快照可用的插件词典，切换到未声明词典的旧插件时清空前一个作用域
 * @param id 活动来源插件标识
 * @param dictionary 该版本插件随附的多语言字典
 */
export function selectPlugin(id: string, dictionary?: TTranslations) {
	if (currentPlugin === id && translations === dictionary) return;
	currentPlugin = id;
	translations = dictionary;
	declared.clear();
	for (const [key, entry] of Object.entries(dictionary ?? {})) {
		if (typeof entry?.zh === "string") declared.set(entry.zh, key);
	}
}

/**
 * 按插件消息标识或固定名称翻译展示标签，缺失译文时仍格式化默认模板
 * @param original 插件提供的默认标题或说明，纯消息引用可传空串，不传入消息正文、命令和证据
 * @param ref 可选的显式消息标识及参数
 */
export function pluginText(original: string, ref?: ILocalizedMessage): string {
	const key = ref?.key ?? declared.get(original);
	if (!key) return original;

	// 预览短语可以仅提供词典键，仍需用插件原模板核对第三方译文的命名参数
	const entry = translations?.[key];
	const source = ref?.defaultMessage ?? (original || entry?.en || entry?.zh || "");
	if (!source) return original;
	return message("plugin." + currentPlugin + "." + key, source, entry ?? {}, ref?.args);
}
