import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { components } from "./check-locales.mjs";

/**
 * 遍历工作区相对路径，跳过生成目录和测试
 * @param dir 当前源码目录
 */
function* files(dir) {
	for (const file of readdirSync(dir, { withFileTypes: true })) {
		const path = dir + "/" + file.name;
		if (file.isDirectory() && !["dist", "node_modules"].includes(file.name)) yield* files(path);
		if (file.isFile() && /(?<!\.test)\.tsx?$/.test(path)) yield path;
	}
}

/**
 * 为译员保留真实调用位置，动态短键按词典文件定位
 * @param path 应用源码路径
 * @param locations 已发现的消息用例
 * @param protectedKeys 禁止外部覆盖的消息键
 * @param issues 待修复的未登记文案
 */
function scan(path, locations, protectedKeys, issues) {
	const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
	const calls = new Map([["tr", ""], ["w", "web."], ["quantity", "web.count."]]);
	if (path.endsWith("/command-text.ts")) calls.set("phrase", "web.command.");

	/**
	 * 保留条件表达式两侧的键，动态索引仍由 TypeScript 检查
	 * @param node 调用的键名参数
	 */
	function* keys(node) {
		if (ts.isStringLiteralLike(node)) yield node.text;
		else if (ts.isConditionalExpression(node)) {
			yield* keys(node.whenTrue);
			yield* keys(node.whenFalse);
		}
	}

	/**
	 * 只读静态键，不执行应用、浏览器或外部插件代码
	 * @param node 当前语法节点
	 */
	function visit(node) {
		const location = () => path + "#" + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
		if (path === "packages/i18n/packs.ts" && ts.isVariableDeclaration(node) && node.name.text === "protectedKeys") {
			for (const key of node.initializer.arguments[0].elements) protectedKeys.add(key.text);
		}
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length) {
			const prefix = calls.get(node.expression.text);
			if (prefix !== undefined) {
				const [key, params] = node.arguments;
				// 只核对能静态确定的参数集合，展开对象和变量由运行时继续检查
				const args = node.expression.text === "quantity" ? ["count"] : !params ? [] :
					ts.isObjectLiteralExpression(params) && params.properties.every(p => p.name && !ts.isComputedPropertyName(p.name)) ?
						params.properties.map(p => p.name.text).sort() : undefined;
				for (const name of keys(key)) {
					const id = prefix + name;
					if (!locations.has(id)) locations.set(id, []);
					locations.get(id).push({ context: location(), args });
				}
			}
		}

		// JSX 中的品牌、快捷键和协议缩写可以原样显示，正文与无障碍名称需要进入词典
		if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateMiddle(node) || ts.isTemplateHead(node) || ts.isTemplateTail(node)) {
			const text = node.text.trim();
			const label = ts.isJsxAttribute(node.parent) && ["aria-label", "title", "alt"].includes(node.parent.name.text);
			if (/\p{Script=Han}/u.test(text) || (ts.isJsxText(node) || label) &&
				/[A-Za-z]/.test(text) && !["Agent Insights", "VS Code", "K", "SHA-256 ·", "v"].includes(text)) {
				issues.push({ code: "noEntry", context: location() });
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
}

/**
 * 使用声明中的真实参数，缺少显式类型时从模板构造合成示例
 * @param translations 通过校验的组件译文
 * @param context 对应的源码位置或用途
 */
function definition(translations, context) {
	const en = translations.en;
	const defaultMessage = typeof en === "string" ? en : en.other;
	const parameters = [...defaultMessage.matchAll(/\{([A-Za-z][\w]*)\}/g)].map(match => match[1]);
	const args = Object.fromEntries(parameters.map(name => [name,
		/^(count|n|total|index|skip|start|end|limit|offset|line|lines|remaining|size|number|ms)$/.test(name) ? "integer" : "raw"]));
	const pluralBy = args.count ? "count" : typeof en !== "string" && args.n ? "n" : undefined;
	return { defaultMessage, context, args, pluralBy, translations };
}

/**
 * 导出内置资源和发行插件的完整目录，插件译文须与实际打包结果一致
 * @param bundles 构建前验证过的组件词典
 */
export async function buildCatalog(bundles) {
	const versions = { app: JSON.parse(readFileSync("package.json", "utf8")).version };
	const messages = new Map();
	const issues = [];
	const protectedKeys = new Set();
	const locations = new Map();
	scan("packages/i18n/packs.ts", locations, protectedKeys, issues);
	scan("packages/i18n/index.ts", locations, protectedKeys, issues);
	for (const dir of ["apps/cli", "apps/workbench"]) for (const path of files(dir)) scan(path, locations, protectedKeys, issues);

	/**
	 * 按组件记录完整键，不向目录写入任何真实会话内容
	 * @param key 导出给语言包的完整键
	 * @param component 应用或插件标识
	 * @param entry 组件的消息声明
	 */
	function add(key, component, entry) {
		if (messages.has(key)) issues.push({ code: "conflict", key, context: entry.context });
		const example = Object.fromEntries(Object.entries(entry.args).map(([name, kind]) =>
			[name, kind === "raw" ? "demo" : kind === "list" ? ["a", "b"] : kind === "message" ? { key: "example" } : 2]));
		messages.set(key, { component, ...entry, example, protected: protectedKeys.has(key) });
	}

	for (const [dir, bundle] of bundles) {
		if (components[dir].startsWith("plugin.")) continue;
		for (const [key, translations] of Object.entries(bundle)) {
			const calls = locations.get(key) ?? [];
			const entry = definition(translations, calls[0]?.context ?? dir + "/locales/en.json / " + key);
			const expected = Object.keys(entry.args).sort();
			for (const { context, args } of calls) {
				if (args && args.join() !== expected.join()) issues.push({ code: "parameters", key, context, expected, args });
			}
			add(key, "app", entry);
		}
	}
	for (const key of new Set([...protectedKeys, ...locations.keys()])) {
		if (!messages.has(key)) issues.push({ code: "noEntry", key, context: locations.get(key)?.[0].context });
	}

	// 示例插件保留自己的公开 API 用例，四款官方插件另核对全部资源和原文透传模板
	const plugins = [...bundles.keys()].filter(dir => dir.startsWith("plugins/"));
	for (const dir of [...plugins, "examples/my-agent"]) {
		const name = dir.split("/")[1];
		const plugin = (await import(pathToFileURL(join("dist/plugins", name + ".mjs")).href)).default;
		const component = "plugin." + plugin.id;
		versions[component] = plugin.version;
		const source = bundles.get(dir);
		if (source) {
			for (const [key, translations] of Object.entries(source)) {
				const built = plugin.messages?.[key]?.translations;
				for (const [tag, text] of Object.entries(translations)) {
					if (built?.[tag] !== text) throw new Error(dir + " " + tag + " " + key + " 译文与发行插件不一致");
				}
			}
		}
		for (const [key, entry] of Object.entries(plugin.messages ?? {})) {
			if (source && key !== "verbatim" && !Object.hasOwn(source, key)) throw new Error(dir + " 缺少资源 " + key);
			add(component + "." + key, component, entry);
		}
		for (const [key, entry] of Object.entries(plugin.translations ?? {})) {
			add(component + "." + key, component, definition(entry, component + " / " + key));
		}
	}
	const sorted = Object.fromEntries([...messages].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
	const result = { schema: 1, components: versions, messages: sorted, issues };
	writeFileSync("dist/language-catalog.json", JSON.stringify(result, null, 2) + "\n");
	if (issues.length) throw new Error("翻译目录校验失败\n" + JSON.stringify(issues, null, 2));
}
