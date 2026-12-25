import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const app = JSON.parse(readFileSync("package.json", "utf8"));
const components = { app: app.version };
const messages = new Map();
const issues = [];
const protectedKeys = new Set();

/**
 * 判断源码中的语言文本是否来自已登记的目录或显式模板，语言名称保留自称
 * @param node 字符串、模板片段或 JSX 文本
 * @param path 所属应用源码路径
 */
function registered(node, path) {
	if (["简体中文", "en English\nzh-CN 简体中文"].includes(node.text)) return true;
	for (let parent = node.parent; parent; parent = parent.parent) {
		if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) &&
			["tr", "message"].includes(parent.expression.text)) return true;
		if (ts.isVariableDeclaration(parent)) {
			return path === "apps/workbench/catalog.ts" && parent.name.text === "catalog"
				|| path.endsWith("/command-text.ts") && parent.name.text === "templates"
				|| path.endsWith("/messages.ts") && parent.name.text === "quantities";
		}
	}
	return false;
}

/**
 * 按模板参数生成可独立使用的译者目录，同键重复声明必须具有相同含义
 * @param key 完整消息键
 * @param en 未插值的英文模板
 * @param zh 中文模板
 * @param context 相对源码位置或插件声明
 * @param component 发行组件
 * @param definition 插件或应用显式提供的类型信息
 */
function add(key, en, zh, context, component = "app", definition) {
	if (!en) {
		issues.push({ code: "noEntry", key, context });
		return;
	}
	const parameters = [...en.matchAll(/\{([A-Za-z][\w]*)\}/g)].map(match => match[1]);
	const args = definition?.args ?? Object.fromEntries(parameters.map(name => [name,
		/^(count|n|total|index|skip|start|end|limit|offset|line|lines|remaining|size|number|ms)$/.test(name) ? "integer" : "raw"]));
	const pluralBy = definition?.pluralBy ?? (args.count === "integer" ? "count" : undefined);
	const example = Object.fromEntries(Object.entries(args).map(([name, kind]) =>
		[name, kind === "raw" ? "demo" : kind === "list" ? ["a", "b"] : kind === "message" ? { key: "example" } : 2]));
	const entry = { component, defaultMessage: en, args, pluralBy, context, example, protected: protectedKeys.has(key),
		translations: definition?.translations ?? { zh, en } };
	const previous = messages.get(key);
	if (previous && (previous.defaultMessage !== en || JSON.stringify(previous.args) !== JSON.stringify(args) ||
		previous.translations.zh !== zh)) issues.push({ code: "conflict", key, context, previous: previous.context });
	else if (!previous) messages.set(key, entry);
}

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
 * 用语法树收集静态声明，不执行工作台入口或编辑器中的插件代码
 * @param path 待提取的源码位置
 */
function scan(path) {
	const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);

	/**
	 * 记录文案目录、计数短语及内联模板，无法还原的动态入口单独报告
	 * @param node 当前语法节点
	 */
	function visit(node) {
		const location = () => path + "#" + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
		if (ts.isVariableDeclaration(node) && node.initializer) {
			const id = node.name.getText();
			if (id === "protectedKeys" && path === "packages/i18n/packs.ts") {
				for (const key of node.initializer.arguments[0].elements) protectedKeys.add(key.text);
			}
			const prefix = path === "apps/workbench/catalog.ts" && id === "catalog" ? "web." :
				path.endsWith("/command-text.ts") && id === "templates" ? "web.command." :
					path.endsWith("/messages.ts") && id === "quantities" ? "web.count." : undefined;
			if (prefix) {
				const values = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
				for (const field of values.properties) {
					const [zh, en, other] = field.initializer.elements.map(item => item.text);
					const key = prefix + field.name.text;
					if (other) add(key, "{count} " + other, "{count} " + zh, location(), "app", {
						translations: { zh: "{count} " + zh, en: { one: "{count} " + en, other: "{count} " + other } },
					});
					else add(key, en, zh, path + "#" + (file.getLineAndCharacterOfPosition(field.getStart()).line + 1));
				}
			}
		}

		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "tr") {
			const [key, zh, en] = node.arguments;
			if ([key, zh, en].every(value => value && ts.isStringLiteralLike(value))) add(key.text, en.text, zh.text, location());
			else if (!(ts.isBinaryExpression(key) && ["web.", "web.command."].includes(key.left.text))) {
				issues.push({ code: "noEntry", context: location() });
			}
		}
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "message"
			&& node.arguments.length >= 3 && ts.isStringLiteralLike(node.arguments[0])) {
			const [key, original, translations, , plural] = node.arguments;
			const zh = translations.properties?.find(field => field.name?.text === "zh")?.initializer.text;
			const en = translations.properties?.find(field => field.name?.text === "en")?.initializer;
			const forms = Object.fromEntries(en?.properties?.map(field => [field.name.text, field.initializer.text]) ?? []);
			if (original.text && zh && forms.other && plural?.text) {
				add(key.text, original.text, zh, location(), "app", { translations: { zh, en: forms }, pluralBy: plural.text });
			} else issues.push({ code: "noEntry", key: key.text, context: location() });
		}
		// 自动检查界面中未登记的中文片段以及直接写在 JSX 内的自然语言
		if ((ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
			&& /\p{Script=Han}/u.test(node.text) && !registered(node, path)) issues.push({ code: "noEntry", context: location() });
		ts.forEachChild(node, visit);
	}
	visit(file);
}

// 先取得受保护目录，再收集所有应用入口
scan("packages/i18n/packs.ts");
scan("packages/i18n/index.ts");
for (const dir of ["apps/cli", "apps/workbench"]) for (const path of files(dir)) scan(path);

// 仅加载本次构建的内置发行物，目录导出不调用任何 discover 或 open
for (const name of ["claude-code", "codex", "copilot", "ued", "my-agent"]) {
	const plugin = (await import(pathToFileURL(join("dist/plugins", name + ".mjs")).href)).default;
	const component = "plugin." + plugin.id;
	components[component] = plugin.version;
	for (const [key, definition] of Object.entries(plugin.messages ?? {})) {
		add(component + "." + key, definition.defaultMessage, definition.translations?.zh, definition.context, component, definition);
	}
	for (const [key, entry] of Object.entries(plugin.translations ?? {})) {
		add(component + "." + key, entry.en, entry.zh, component + " / " + key, component, { translations: entry });
	}
}

const result = { schema: 1, components, messages: Object.fromEntries([...messages].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), issues };
for (const key of protectedKeys) if (!messages.has(key)) issues.push({ code: "noEntry", key });
writeFileSync("dist/language-catalog.json", JSON.stringify(result, null, 2) + "\n");
