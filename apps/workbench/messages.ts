import { message, pluginMessage, tr, number, protectedText } from "../../packages/i18n/index.ts";
import type { IContributions, ILocalizedMessage, TTranslations } from "@agent-insights/sdk";
import type { IPluginInfo, ISessionRow } from "../../packages/engine/protocol.ts";
import { catalog } from "./catalog.ts";

/** 工作台内置消息标识，市场语言包使用 `web.` 前缀 */
export type TKey = keyof typeof catalog;

/**
 * 查询工作台文案，打开原文件的确认说明只使用应用自带的文案
 * @param key 工作台消息标识，如 `settings`
 */
export function w(key: TKey): string {
	const [zh, en] = catalog[key];
	if (key === "openOriginalFileInVsCode" || key === "theOriginalFileMayContainInformationRedacted") return protectedText(zh, en);
	return tr("web." + key, zh, en);
}

/**
 * 将读取、分析和契约错误映射为可动态刷新的工作台提示
 * @param code 宿主签发的稳定原因码，如 `source.format`
 * @param args 可公开的结构化诊断参数，不回显异常原文、文件路径或任意扩展字段
 */
export function sourceError(code: string, args?: Record<string, string | number>): string {
	switch (code) {
		case "resource.memory": return w("resourceMemory");
		case "resource.timeout": return w("resourceTimeout");
		case "resource.limit": return w("resourceLimit");
		case "resource.changed":
		case "source.changed": return w("resourceChanged");
		case "source.format":
			return typeof args?.line === "number" && Number.isSafeInteger(args.line) && args.line > 0 ?
				tr("web.formatAtLine", "第 {line} 行来源格式错误，请检查原始文件", "Invalid data on line {line}. Check the original file.", { line: args.line }) :
				w("resourceFormat");
		case "source.partial": return w("theFinalLineIsIncompleteAllComplete");
		case "root.required":
		case "root.unavailable":
		case "resource.read":
			return typeof args?.root === "string" && /^[\w.-]{1,96}$/.test(args.root) ?
				tr("web.rootUnavailable", "无法读取数据根 {root}，请检查来源配置", "Cannot read data root {root}. Check the source configuration.", { root: args.root }) :
				w("couldNotReadDirectoryCheckDataRoots");
		case "worker.cancelled": return w("resourceCancelled");
		case "worker.unknown": return w("resourceUnknown");
		case "analysis.evidence":
			return tr("web.analysisEvidence", "分析器引用了当前快照之外的证据", "The analyzer referenced evidence outside the current snapshot.");
		case "analysis.missing":
			return tr("web.analysisMissing", "插件未提供分析功能", "The plugin does not provide an analyzer.");
		case "contract.relationTarget":
			return tr("web.missingRelationTarget", "关联的活动或文件不存在", "The related activity or file does not exist.");
		case "plugin.apiVersion":
			return tr("web.unsupportedPluginApi", "插件 API 版本不受支持", "Unsupported plugin API version.");
		case "message.duplicatePrimary":
			return tr("web.duplicatePrimary", "同一活动包含多个主结果", "An activity has multiple primary results.");
	}

	// 只展示受限集合名及位置，其他错误一律使用不含调试内容的通用说明
	if (code.startsWith("stage.") && typeof args?.collection === "string" && /^\w{1,64}$/.test(args.collection)) {
		return typeof args.index === "number" && Number.isSafeInteger(args.index) && args.index >= 0 ?
			tr("web.invalidRecordAtIndex", "{collection} 下标 {index} 的记录未通过插件契约校验", "Record at index {index} in {collection} failed contract validation.", { collection: args.collection, index: args.index }) :
			tr("web.invalidCollection", "{collection} 未通过插件契约校验", "{collection} failed contract validation.", { collection: args.collection });
	}
	return /^(plugin|stage|root|serialization|contract|message|source|analysis|evidence|operation)\./.test(code) ?
		w("resourceContract") : w("resourceUnknown");
}

/** 时间轴明细跟随当前区域显示数值，语言变化后无需重建模块 */
export const tokenCount = { format: number };

export const quantities = {
	activities: ["项活动", "activity", "activities"],
	operations: ["次操作", "operation", "operations"],
	proposal: ["条提议", "proposal", "proposals"],
	invocation: ["次调用", "invocation", "invocations"],
	execution: ["次执行", "execution", "executions"],
	observation: ["条观察", "observation", "observations"],
	inferredPairs: ["对推断关联", "inferred pair", "inferred pairs"],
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
	return message("web.count." + unit, "{count} " + other, {
		zh: "{count} " + zh, en: { one: "{count} " + one, other: "{count} " + other },
	}, { count }, "count");
}

/**
 * 目录标题可能是用户输入，只有插件显式附加消息标识时才查找译文
 * @param row 会话行，可能来自当前快照以外的插件
 * @param plugins 该目录使用的插件版本
 */
export function sessionTitle(row: ISessionRow, plugins: IPluginInfo[]) {
	return resolvePlugin(plugins.find(p => p.id === row.plugin), row.title, row.titleMessage);
}

/**
 * 翻译插件提供的目录异常提示，避免沿用已打开会话的词典
 * @param row 当前候选会话
 * @param plugins 目录的插件元数据
 */
export function sessionNotice(row: ISessionRow, plugins: IPluginInfo[]) {
	if (!row.notice) return;
	return resolvePlugin(plugins.find(p => p.id === row.plugin), row.notice, row.noticeMessage);
}

/**
 * 依插件版本构造独立译文，避免侧栏同时展开两个插件时串用词典
 * @param plugin 当前插件的公开元数据
 * @returns 仅替换展示标题的声明副本，不覆盖目录中的原始字段
 */
export function localizedContributions(plugin?: IPluginInfo): IContributions | undefined {
	if (!plugin?.contributes) return;
	const { contributes } = plugin;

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
		return list?.map(item => ({ ...item, title: resolvePlugin(plugin, item.title, item.titleMessage) }));
	}

	return {
		fields: localize(contributes.fields), metrics: localize(contributes.metrics), tracks: localize(contributes.tracks),
		columns: localize(contributes.columns), inspectors: localize(contributes.inspectors),
	};
}

/** 解析当前插件消息所需的两种声明 */
type TDictionary = Pick<IPluginInfo, "id" | "translations" | "messages">;

let currentPlugin: TDictionary | undefined;
let dictionaries: IPluginInfo[] = [];

/**
 * 绑定当前快照可用的插件词典，切换到未声明词典的旧插件时清空前一个作用域
 * @param id 活动来源插件标识
 * @param dictionary 该版本插件随附的多语言字典
 * @param messages API 2 声明的消息目录
 * @param plugins 独立分析器及其他已登记的插件
 */
export function selectPlugin(id: string, dictionary?: TTranslations, messages?: IPluginInfo["messages"], plugins: IPluginInfo[] = []) {
	currentPlugin = id ? { id, translations: dictionary, messages } : undefined;
	dictionaries = plugins;
}

/**
 * 只解析显式引用，原生标题或与译文碰巧重名的用户输入原样展示
 * @param plugin 已登记的插件词典，插件 ID 可含点号
 * @param original 原始标题或未提供外部模板时的索引文本
 * @param ref 由插件提供的局部消息引用
 * @param depth 解析嵌套消息的深度，避免损坏的旧快照造成无限递归
 */
function resolvePlugin(plugin: TDictionary | undefined, original: string, ref?: ILocalizedMessage, depth = 0): string {
	if (!ref || typeof ref.key !== "string" || depth > 12) return original;
	const { key, args } = ref;
	if (plugin?.messages) return pluginMessage(plugin.id, { key, args }, plugin.messages);

	// API 1 仅对显式嵌套消息递归求值，禁止将已插值的索引文本当作模板
	const entry = plugin?.translations?.[key];
	const template = entry?.en ?? ref.defaultMessage;
	if (!template) return original;
	const values: Record<string, string | number> = {};
	for (const [name, value] of Object.entries(args ?? {})) {
		if (typeof value === "string" || typeof value === "number") values[name] = value;
		else if (value && !Array.isArray(value) && typeof value.key === "string") values[name] = resolvePlugin(plugin, "", value, depth + 1);
		else return original;
	}
	return message(plugin ? "plugin." + plugin.id + "." + key : "", template, entry ?? {}, values);
}

/**
 * 按当前插件或分析器自己的消息标识翻译展示标签
 * @param original 插件提供的默认标题或说明，纯消息引用可传空串，不传入消息正文、命令和证据
 * @param ref 可选的显式消息标识及参数
 */
export function pluginText(original: string, ref?: ILocalizedMessage): string {
	const plugin = ref?.plugin ? dictionaries.find(item => item.id === ref.plugin) : currentPlugin;
	return resolvePlugin(plugin, original, ref);
}

/**
 * 属性摘要只保留标量，单独存放的消息键不参与业务分类
 * @param original 原生值或插件的固定索引文本
 * @param key 属性中的显式词典键，未声明时按原文处理
 * @param args 详情可用的动态参数，摘要不提供
 */
export function pluginField(original: string, key: unknown, args?: unknown) {
	return typeof key === "string" ? pluginText(original, { key, args: args as ILocalizedMessage["args"] }) : original;
}
