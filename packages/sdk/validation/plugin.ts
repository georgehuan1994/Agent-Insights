import type { IMessageRef } from "../localization.js";
import type { IPlugin } from "../plugin.js";
import { isRecord, onlyKeys, publicName, requireContract, text } from "./contract.js";
import { validateMessageRef, validateMessages } from "./messages.js";
import { validateSerializable } from "./serializable.js";

/**
 * 校验一组声明并建立标识索引，避免同一组内重复定义或覆盖其他插件的扩展项
 * @param plugin 实际提供扩展的插件
 * @param entries 同类扩展声明
 * @param fields 该类扩展除标识和显示名称以外的合法字段
 * @param verify 按声明类别补充的业务校验
 */
function declarations<T extends {
	/** 同组内唯一的标识 */
	id: string;

	/** 该声明对应的标题 */
	label: IMessageRef;
}>(plugin: IPlugin, entries: T[] | undefined, fields: string[], verify: (item: T) => boolean) {
	const ids = new Set<string>();
	if (entries === undefined) return ids;
	requireContract(Array.isArray(entries), "plugin.contributions");
	const keys = ["id", "label", ...fields];
	for (const item of entries) {
		requireContract(isRecord(item) && text(item.id) && publicName.test(item.id)
			&& (!item.id.startsWith("plugin.") || item.id.startsWith("plugin." + plugin.id + ".")), "plugin.contributionId");
		requireContract(!ids.has(item.id), "plugin.duplicateContribution");
		requireContract(onlyKeys(item, keys) && verify(item), "plugin.contribution");
		validateMessageRef(plugin, item.label);
		ids.add(item.id);
	}
	return ids;
}

/**
 * 校验声明式扩展的类型、计量方式和交叉引用
 * @param plugin 已完成消息目录校验的插件
 */
function validateContributions(plugin: IPlugin) {
	const c = plugin.contributes;
	if (c === undefined) return;
	requireContract(isRecord(c as unknown) && onlyKeys(c, ["fields", "metrics", "tracks", "columns", "inspectors"]), "plugin.contributions");
	const fields = declarations(plugin, c.fields, ["type", "searchable", "sortable"], field =>
		["string", "number", "integer", "boolean"].includes(field.type)
		&& (field.searchable === undefined || typeof field.searchable === "boolean")
		&& (field.sortable === undefined || typeof field.sortable === "boolean"));
	const metrics = declarations(plugin, c.metrics, ["unit", "mode", "aggregation"], metric =>
		text(metric.unit) && ["delta", "cumulative", "gauge", "estimate"].includes(metric.mode)
		&& ["sum", "last", "max", "none"].includes(metric.aggregation)
		&& (metric.aggregation !== "sum" || metric.mode === "delta"));

	// 先建索引再检查引用，避免字段声明顺序影响有效性
	declarations(plugin, c.tracks, ["type", "kind", "metric"], track =>
		track.type === "counter" ? track.kind === undefined && text(track.metric) && metrics.has(track.metric)
			: ["event", "span"].includes(track.type) && text(track.kind) && track.metric === undefined);
	declarations(plugin, c.columns, ["field"], column => fields.has(column.field));
	declarations(plugin, c.inspectors, ["type", "fields"], inspector =>
		["properties", "json", "code", "markdown", "diff", "terminal", "table"].includes(inspector.type)
		&& Array.isArray(inspector.fields) && inspector.fields.length > 0 && inspector.fields.every(field => fields.has(field)));
}

/**
 * 检查插件的发布版本格式，允许预发布标识和构建信息
 * @param version 插件包声明的版本
 */
function validVersion(version: unknown): boolean {
	if (typeof version !== "string" || version.length > 256) return false;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(version);
	if (!match || match.slice(1, 4).some(n => /^0\d/.test(n) || !Number.isSafeInteger(Number(n)))) return false;

	// 预发布部分的纯数字标识不得带前导零，构建信息没有此约束
	return [match[4], match[5]].every((suffix, i) => suffix === undefined || suffix.split(".").every(part =>
		/^[0-9A-Za-z-]+$/.test(part) && (i === 1 || !/^0\d+$/.test(part))));
}

/**
 * 在插件作者侧和宿主内共同校验插件契约，注册失败不进入目录发现
 * @param value 从插件模块读取的默认导出
 */
export function validatePlugin(value: unknown): asserts value is IPlugin {
	requireContract(isRecord(value), "plugin.apiVersion");

	// 分离函数与公开元数据前先检查外层属性，防止解构执行访问器或漏掉隐藏声明
	for (const key of Reflect.ownKeys(value)) {
		const property = Object.getOwnPropertyDescriptor(value, key);
		requireContract(typeof key === "string" && property?.enumerable && "value" in property, "plugin.manifest");
	}
	requireContract(value.apiVersion === 2, "plugin.apiVersion");
	requireContract(text(value.id) && value.id.length <= 100 && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(value.id), "plugin.id");
	requireContract(text(value.name), "plugin.name");
	requireContract(validVersion(value.version), "plugin.version");
	const { source, analyze, ...manifest } = value;
	requireContract(source !== undefined || analyze !== undefined, "plugin.capability");
	if (source !== undefined) {
		requireContract(source !== null && typeof source === "object" && "discover" in source && typeof source.discover === "function"
			&& "open" in source && typeof source.open === "function", "plugin.source");
	}
	requireContract(analyze === undefined || typeof analyze === "function", "plugin.analyze");

	// 跨进程传输的清单只包含公开的纯数据字段
	validateSerializable(manifest);
	requireContract(onlyKeys(manifest, ["id", "name", "version", "apiVersion", "roots", "provides", "consumes",
		"contributes", "messages", "diagnostic"]), "plugin.manifest");
	requireContract(manifest.diagnostic === undefined || typeof manifest.diagnostic === "boolean", "plugin.diagnostic");
	for (const list of [manifest.provides, manifest.consumes]) {
		if (list === undefined) continue;
		requireContract(Array.isArray(list) && list.every(name => text(name) && publicName.test(name))
			&& new Set(list).size === list.length, "plugin.namespace");
	}

	// 先核对目录，后续的授权用途和展示项只引用已注册消息
	const plugin = value as unknown as IPlugin;
	validateMessages(plugin.messages);
	if (plugin.roots !== undefined) {
		requireContract(Array.isArray(plugin.roots), "plugin.roots");
		const names = new Set(["default"]);
		for (const root of plugin.roots) {
			requireContract(isRecord(root) && onlyKeys(root, ["id", "required", "purpose"]) && text(root.id)
				&& publicName.test(root.id) && !names.has(root.id) && typeof root.required === "boolean", "plugin.root");
			names.add(root.id);
			validateMessageRef(plugin, root.purpose);
		}
	}
	validateContributions(plugin);
}
