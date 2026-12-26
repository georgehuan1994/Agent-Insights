import { readFileSync, statSync, writeFileSync } from "node:fs";
import satisfies from "semver/functions/satisfies.js";
import valid from "semver/functions/valid.js";
import { validateMessages, type IMessageDefinition } from "@agent-insights/sdk";
import { componentOf, isProtected, matches, type ILanguagePack } from "../../packages/i18n/index.js";
import { tr } from "./i18n.js";
import { parsePack } from "../../packages/i18n/packs.js";
import type { IRecordEntry } from "./plugin-registry.js";

/** 发行组件的单条可翻译消息，位置和示例供译者使用 */
interface IEntry extends IMessageDefinition {
	/** 组件标识，如 `plugin.example.reader` */
	component: string;

	/** 是否仅可由官方审核资源提供 */
	protected: boolean;

	/** 不含用户内容的占位示例 */
	example: Record<string, unknown>;
}

/** 导出、安装和 CI 共用的机器可读词典 */
interface ICatalog {
	/** 目录格式版本 */
	schema: number;

	/** 当前发布的应用与插件版本 */
	components: Record<string, string>;

	/** 包含命名空间的模板定义 */
	messages: Record<string, IEntry>;

	/** 源码扫描中无法自动还原的入口和冲突 */
	issues: IIssue[];
}

/** 只包含稳定代码与键名，不包含原始参数的检查结果 */
interface IIssue {
	/** 错误类别 */
	code: string;

	/** 触发检查的键或组件标识 */
	key?: string;

	/** 可选的声明位置 */
	context?: string;
}

/** 各组件普通文案的覆盖情况 */
interface ICoverage {
	/** 组件标识 */
	component: string;

	/** 是否在安装版本范围内 */
	compatible: boolean;

	/** 可独立翻译的消息总数 */
	required: number;

	/** 具备目标语言所需全部分支的键数 */
	translated: number;

	/** 必须使用官方文案的键数 */
	protected: number;
}

let cache: ICatalog | undefined;
const branch = /\.(zero|one|two|few|many|other)$/;

/** 只读取当前发行物生成的静态目录，不加载或执行用户安装的代码 */
function catalog() {
	const file = import.meta.url.endsWith(".ts") ? "../../dist/language-catalog.json" : "./language-catalog.json";
	return cache ??= JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as ICatalog;
}

/** 复制两个可追加的索引，保持发行目录和既有模板不变 */
function extendCatalog() {
	const base = catalog();
	return { ...base, components: { ...base.components }, messages: { ...base.messages } };
}

/**
 * 在独立目录中登记通过 SDK 校验的插件声明，重名组件或键不能覆盖已有定义
 * @param source 本次命令或安装检查专用的目录
 * @param id 插件完整标识，可含点
 * @param version 授权的插件版本
 * @param messages 插件局部消息声明
 */
function register(source: ICatalog, id: string, version: string, messages: Record<string, IMessageDefinition>) {
	const component = "plugin." + id;
	if (Object.hasOwn(source.components, component)
		|| Object.keys(messages).some(name => Object.hasOwn(source.messages, component + "." + name))) return false;
	validateMessages(messages);
	source.components[component] = version;
	for (const [name, entry] of Object.entries(messages)) {
		const key = component + "." + name;
		const example = Object.fromEntries(Object.entries(entry.args).map(([param, kind]) =>
			[param, kind === "raw" ? "demo" : kind === "list" ? ["a", "b"] : kind === "message" ? { key: "example" } : 2]));
		source.messages[key] = { ...entry, component, protected: false, example };
	}
	return true;
}

/**
 * 按本次安装快照扩充目录，查询语言包时不加载插件，不读取待授权版本的声明
 * @param installed 已合并卸载和替换选择的当前插件记录
 */
export function installedCatalog(installed: IRecordEntry[]) {
	const active = installed.filter(item => item.source !== "official" && item.enabled && item.messages);
	if (!active.length) return catalog();
	const source = extendCatalog();
	for (const item of active) register(source, item.id, item.version, item.messages!);
	return source;
}

/**
 * 按安装时相同的大小与 UTF-8 限制读取资源，避免解析错误直接回显文件内容
 * @param path 语言包或独立声明的本机路径
 */
function readResource(path: string) {
	try {
		const file = path && statSync(path);
		if (file && file.isFile() && file.size <= 2 * 1024 * 1024) {
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
		}
	} catch {
		// 文件不可读、编码错误和 JSON 语法错误统一使用当前语言提示
	}
	throw new Error(tr("cli.language.size"));
}

/**
 * 仅从作者提供的纯 JSON 声明补入当前命令的第三方目录，不执行插件也不改变安装清单
 * @param path 显式传入的组件声明文件路径
 */
function withPlugin(path: string) {
	const source = extendCatalog();
	const invalid = () => new Error(tr("cli.language.declaration"));
	const data = readResource(path);
	if (!data || Object.keys(data).some(key => !["id", "version", "messages"].includes(key))
		|| typeof data.id !== "string" || data.id.length > 100 || !/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(data.id)
		|| typeof data.version !== "string" || !valid(data.version) || !data.messages
		|| !register(source, data.id, data.version, data.messages)) throw invalid();
	return source;
}

/**
 * 优先使用精确键，避免把局部名称末段误认为复数
 * @param name 外部资源的完整键
 * @param source 使用的组件目录
 */
function definition(name: string, source: ICatalog) {
	const key = Object.hasOwn(source.messages, name) ? name : name.replace(branch, "");
	return { key, entry: source.messages[key] };
}

/**
 * 去掉当前版本已知的不合格模板，未注册结构化目录的旧插件继续在运行时核对
 * @param pack 已限制到允许组件的包
 * @param source 本次安装快照的完整目录
 */
export function compatibleMessages(pack: ILanguagePack, source = catalog()): ILanguagePack {
	const extra = Object.keys(source.components).filter(id => !Object.hasOwn(catalog().components, id));
	const entries = Object.entries(pack.messages).filter(([name, text]) => {
		const { key, entry } = definition(name, source);
		if (!entry && extra.length && key.startsWith("plugin.") && componentOf(key, extra)) return false;
		return !isProtected(key) && (!entry || (!entry.protected && (name === key || !!entry.pluralBy)
			&& matches(entry.defaultMessage, text)));
	});
	return { ...pack, messages: Object.fromEntries(entries) };
}

/**
 * 逐组件区分缺译、参数、复数、未登记、保护、越权与版本问题
 * @param pack 通过 JSON 结构和文本安全校验的原始语言包
 * @param source 应用发行目录，可另含插件作者声明
 */
export function checkLanguage(pack: ILanguagePack, source = catalog()) {
	const issues: IIssue[] = [...source.issues];
	const all = Object.keys(source.components);
	const names = pack.targets ? Object.keys(pack.targets) : all;
	const categories = new Intl.PluralRules(pack.locale).resolvedOptions().pluralCategories;
	const accepted = new Set<string>();
	const missing: string[] = [];
	const coverage: ICoverage[] = [];
	for (const [name, text] of Object.entries(pack.messages)) {
		const { key, entry } = definition(name, source);
		const owner = entry?.component ?? componentOf(key, [...all, ...names]);
		if (isProtected(key) || entry?.protected) issues.push({ code: "protected", key: name });
		else if (!owner || !names.includes(owner)) issues.push({ code: "namespace", key: name });
		else if (!entry) issues.push({ code: "unknown", key: name });
		else if (key !== name && !entry.pluralBy) issues.push({ code: "plural", key: name });
		else if (!matches(entry.defaultMessage, text)) issues.push({ code: "parameters", key: name });
		else accepted.add(name);
	}

	// 通用模板可覆盖任意复数，选择按分支提供时检查地区所有语法类别
	for (const component of names) {
		const version = source.components[component];
		const compatible = !!version && satisfies(version, pack.targets?.[component] ?? "*", { includePrerelease: true });
		const row = { component, compatible, required: 0, translated: 0, protected: 0 };
		coverage.push(row);
		if (!compatible) issues.push({ code: "version", key: component });
		for (const [key, entry] of Object.entries(source.messages)) {
			if (entry.component !== component) continue;
			if (entry.protected) {
				row.protected++;
				continue;
			}
			row.required++;
			if (accepted.has(key)) {
				row.translated++;
				continue;
			}
			const forms = entry.pluralBy ? categories.map(form => key + "." + form) : [];
			const absent = forms.filter(form => !accepted.has(form));
			if (forms.length && !absent.length) row.translated++;
			else {
				missing.push(key);
				if (forms.length && absent.length < forms.length) {
					for (const form of absent) issues.push({ code: "missingPlural", key: form });
				}
			}
		}
	}
	return { locale: pack.locale, valid: !issues.length && (!pack.complete || !missing.length), coverage, issues, missing };
}

/**
 * 拒绝宣称完整但实际缺少目标组件必需模板的资源包
 * @param pack 已排除不兼容目标的可用资源
 * @param source 同步自当前授权插件的独立目录
 */
export function assertComplete(pack: ILanguagePack, source = catalog()) {
	if (pack.complete && !checkLanguage(pack, source).valid) {
		throw new Error(tr("cli.language.incomplete"));
	}
}

/**
 * 导出独立目录或离线检查语言包，可选读取已登记的纯数据声明
 * @param args 从 language 开始的命令行参数
 * @param installed 仅显式选择本机目录时传入已授权记录
 */
export function catalogCommand(args: string[], installed?: IRecordEntry[]) {
	const index = args.indexOf("--plugin");
	if (installed && index !== -1) throw new Error(tr("cli.language.exclusive"));
	const source = installed ? installedCatalog(installed) : index === -1 ? catalog() : withPlugin(args[index + 1] ?? "");
	const [, command, path] = args.filter((arg, i) => arg !== "--installed" && arg !== "--preview" && (index === -1 || (i !== index && i !== index + 1)));
	if (command === "export") {
		const json = JSON.stringify(source, null, 2) + "\n";
		if (path) writeFileSync(path, json, { flag: "wx" });
		else process.stdout.write(json);
		if (source.issues.length) process.exitCode = 1;
		return;
	}
	const raw = readResource(path ?? "");
	let pack: ILanguagePack;
	try {
		pack = parsePack(raw, true);
	} catch {
		throw new Error(tr("cli.language.manifest"));
	}
	const result = checkLanguage(pack, source);
	const { missing, ...summary } = result;
	console.log(JSON.stringify({ ...summary, missingCount: missing.length, missing: args.includes("--preview") ? missing : undefined }, null, 2));
	if (!result.valid) process.exitCode = 1;
}
