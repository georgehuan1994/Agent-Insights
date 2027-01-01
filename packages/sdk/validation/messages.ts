import type { IMessageDefinition, IMessageRef, TArgKind, TPlural } from "../localization.js";
import type { IPlugin } from "../plugin.js";
import { ContractError, isRecord, onlyKeys, publicName, requireContract, text } from "./contract.js";
import { validateSerializable } from "./serializable.js";

const argumentName = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const argumentKinds: readonly TArgKind[] = ["raw", "number", "integer", "durationMs", "instantMs", "bytes", "list", "message"];
const plurals: readonly TPlural[] = ["zero", "one", "two", "few", "many", "other"];

/**
 * 校验默认或内置模板，参数可以调换位置与重复出现，但不能增删
 * @param template 一条未填值模板
 * @param args 消息声明的参数类型
 */
function validateTemplate(template: unknown, args: IMessageDefinition["args"]) {
	requireContract(text(template) && !/[\u0000-\u001f\u007f]|<\/?[a-z][^>]*>/i.test(template), "message.template");
	const names = new Set<string>();
	const remainder = template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_, name) => {
		names.add(name);
		return "";
	});
	requireContract(!/[{}]/.test(remainder) && names.size === Object.keys(args).length
		&& [...names].every(name => Object.hasOwn(args, name)), "message.placeholder");
}

/**
 * 校验插件局部目录的声明、参数、语言与复数分支，不依赖当前显示语言
 * @param messages 由插件注册的消息目录
 */
export function validateMessages(messages: IPlugin["messages"]) {
	if (messages === undefined) return;
	requireContract(isRecord(messages), "message.catalog");
	for (const [key, definition] of Object.entries(messages)) {
		requireContract(publicName.test(key) && !/^(?:web|cli|core|plugin)\./.test(key), "message.namespace");
		requireContract(isRecord(definition) && onlyKeys(definition, ["defaultMessage", "args", "pluralBy", "context", "translations"])
			&& text(definition.context) && isRecord(definition.args), "message.definition");
		const { args, pluralBy, translations } = definition;
		for (const [name, kind] of Object.entries(args)) {
			requireContract(argumentName.test(name) && argumentKinds.includes(kind), "message.argument");
		}
		requireContract(pluralBy === undefined || text(pluralBy) && Object.hasOwn(args, pluralBy)
			&& (args[pluralBy] === "integer" || args[pluralBy] === "number"), "message.pluralBy");
		validateTemplate(definition.defaultMessage, args);

		// 内置译文与默认模板共用声明，检查语言标签规范化后是否重复
		if (translations === undefined) continue;
		requireContract(isRecord(translations), "message.translations");
		const locales = new Set<string>();
		for (const [locale, value] of Object.entries(translations)) {
			let tag: string;
			try {
				tag = Intl.getCanonicalLocales(locale)[0]!;
			} catch {
				throw new ContractError("message.locale");
			}
			requireContract(!locales.has(tag), "message.locale");
			locales.add(tag);
			if (typeof value === "string") {
				validateTemplate(value, args);
				continue;
			}
			requireContract(pluralBy && isRecord(value) && Object.keys(value).length, "message.plural");
			for (const [branch, template] of Object.entries(value)) {
				requireContract(plurals.includes(branch as TPlural), "message.plural");
				validateTemplate(template, args);
			}
		}
	}
}

/**
 * 检查一条已声明的消息及其递归参数，模板只从当前插件目录取得
 * @param plugin 已完成目录注册的插件
 * @param ref 来源提交的消息引用
 */
export function validateMessageRef(plugin: IPlugin, ref: unknown): asserts ref is IMessageRef {
	validateSerializable(ref);

	/**
	 * 逐个核对消息键与命名参数，嵌套消息与外层使用同一个作用域
	 * @param value 当前消息引用
	 */
	function visit(value: unknown) {
		requireContract(isRecord(value) && onlyKeys(value, ["key", "args"]) && text(value.key)
			&& plugin.messages && Object.hasOwn(plugin.messages, value.key), "message.reference");
		const spec = plugin.messages[value.key]!.args;
		const args = value.args === undefined ? {} : value.args;
		requireContract(isRecord(args) && Object.keys(args).length === Object.keys(spec).length, "message.arguments");
		for (const [name, kind] of Object.entries(spec)) {
			requireContract(Object.hasOwn(args, name), "message.arguments");
			const argument = args[name];
			if (kind === "message") visit(argument);
			else if (kind === "list") requireContract(Array.isArray(argument) && argument.every(v => typeof v === "string"), "message.list");
			else if (kind === "raw") requireContract(typeof argument === "string", "message.raw");
			else if (kind === "integer") requireContract(Number.isSafeInteger(argument), "message.integer");
			else if (kind === "bytes") requireContract(typeof argument === "number" && Number.isSafeInteger(argument) && argument >= 0, "message.bytes");
			else if (kind === "instantMs") requireContract(typeof argument === "number" && Number.isFinite(new Date(argument).getTime()), "message.instant");
			else requireContract(typeof argument === "number" && (kind !== "durationMs" || argument >= 0), "message.number");
		}
	}

	visit(ref);
}
