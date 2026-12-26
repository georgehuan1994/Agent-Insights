import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import languages from "../packages/i18n/languages.json" with { type: "json" };

/** 发行组件的语言资源目录，插件使用独立的局部键 */
export const components = {
	"apps/workbench": "web", "apps/cli": "cli", "packages/i18n": "core",
	"plugins/claude-code": "plugin.claude", "plugins/codex": "plugin.codex",
	"plugins/copilot": "plugin.copilot", "plugins/ued": "plugin.ued",
};

const marker = /\{([A-Za-z][\w]*)\}/g;

/**
 * 识别重复键，避免 JSON.parse 静默覆盖前一个模板或复数分支
 * @param path 用于错误定位的语言文件
 * @param source 尚未解析的 JSON 原文
 * @param errors 本批资源的诊断
 */
function parse(path, source, errors) {
	let values;
	try {
		values = JSON.parse(source);
	} catch (error) {
		throw new Error(path + " " + error.message);
	}
	if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error(path + " 需要消息对象");

	const tree = ts.parseJsonText(path, source);
	/**
	 * 在每层对象内独立检查键，分支错误保留所属消息名
	 * @param node JSON 语法节点
	 * @param prefix 外层键名
	 */
	function visit(node, prefix) {
		if (!ts.isObjectLiteralExpression(node)) return;
		const seen = new Set();
		for (const field of node.properties) {
			const key = field.name.text;
			if (seen.has(key)) errors.push(path + " " + prefix + key + " 重复键");
			seen.add(key);
			visit(field.initializer, prefix + key + ".");
		}
	}
	visit(tree.statements[0].expression, "");
	return values;
}

/**
 * 核对模板中的命名参数，保留译员按语序重排或重复使用同一参数的能力
 * @param text 单条文案或一个复数分支
 */
function parameters(text) {
	return [...new Set(text.match(marker))].sort().join(" ");
}

/**
 * 直接检查文件中的实际译文，不通过运行时回退补全缺键
 * @param directory 组件目录，如 apps/workbench
 * @param sources 以显示语言标签为键的 JSON 原文
 * @returns 按消息键整理的四语模板，兼容已有 zh 词典键
 */
export function checkBundle(directory, sources) {
	const errors = [];
	const result = Object.create(null);
	const component = components[directory];
	const plugin = component.startsWith("plugin.");
	const tags = Object.keys(languages);
	const files = Object.fromEntries(tags.map(tag => [tag, directory + "/locales/" + tag + ".json"]));
	const bundles = Object.fromEntries(tags.map(tag => [tag, parse(files[tag], sources[tag], errors)]));
	const keys = Object.keys(bundles.en);
	if (!keys.length) errors.push(files.en + " 缺少默认文案");
	for (const key of keys) {
		// 语言包解析错误在命令行启动前就会使用，归共享组件维护
		const owner = plugin ? !key.startsWith("plugin.") && key !== "verbatim" :
			key.startsWith(component + ".") || component === "core" && key.startsWith("cli.language.");
		if (!owner || !/^[a-zA-Z][\w-]*(\.[a-zA-Z0-9][\w-]*)*$/.test(key)) errors.push(files.en + " " + key + " 无效的组件键");
	}

	for (const tag of tags) {
		const translations = bundles[tag];
		const categories = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
		const path = files[tag];
		for (const key of Object.keys(translations)) {
			if (!Object.hasOwn(bundles.en, key)) errors.push(path + " " + key + " 未知键");
		}
		for (const key of keys) {
			const location = path + " " + key;
			const value = translations[key];
			if (!Object.hasOwn(translations, key)) {
				errors.push(location + " 缺译");
				continue;
			}
			const english = bundles.en[key];
			const original = typeof english === "string" ? english : english?.other;
			const branches = typeof value === "string" ? { other: value } : value;
			if (!branches || typeof branches !== "object" || Array.isArray(branches) ||
				typeof value !== "string" && (plugin || !/\{(count|n)\}/.test(original) ||
					categories.some(form => !Object.hasOwn(branches, form)) ||
					Object.keys(branches).some(form => !categories.includes(form)))) {
				errors.push(location + " 无效的模板或复数分支，应包含 " + categories.join(", "));
				continue;
			}
			for (const [form, text] of Object.entries(branches)) {
				const where = location + (typeof value === "string" ? "" : "." + form);
				if (typeof text !== "string" || !text.trim()) errors.push(where + " 空译或格式错误");
				else if (/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) {
					errors.push(where + " 含有控制字符");
				} else if (/[{}]/.test(text.replace(marker, "")) || typeof original !== "string" || parameters(text) !== parameters(original)) {
					errors.push(where + " 占位符错误，应为 " + (typeof original === "string" ? parameters(original) : "有效模板"));
				}
			}
			(result[key] ??= {})[tag === "zh-CN" ? "zh" : tag] = value;
		}
	}
	if (errors.length) throw new Error(errors.join("\n"));
	return result;
}

/** 逐组件读取所有内置文件，供构建、目录导出和独立校验共用 */
export function readBundles() {
	const bundles = new Map();
	for (const directory of Object.keys(components)) {
		const files = Object.fromEntries(Object.keys(languages).map(tag =>
			[tag, readFileSync(directory + "/locales/" + tag + ".json", "utf8")]));
		bundles.set(directory, checkBundle(directory, files));
	}
	return bundles;
}

// 译员可以在没有构建产物的情况下验证所有语言资源
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		for (const [dir, messages] of readBundles()) {
			console.log(dir, Object.keys(messages).length, "✓", Object.keys(languages).join(" / "));
		}
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
