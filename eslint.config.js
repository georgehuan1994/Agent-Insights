import { join, posix } from "node:path";
import importPlugin from "eslint-plugin-import";
import tseslint from "typescript-eslint";
import { entries, integration, migration } from "./eslint/imports.js";

// target 为使用方，from 为禁止依赖的目录，except 相对 from
const zones = [
	{ target: "shared", from: ".", except: ["shared"] },
	{ target: "codex", from: ".", except: ["codex", "shared"] },
	{ target: "claude", from: ".", except: ["claude", "shared"] },
	{ target: "ued", from: ".", except: ["ued", "shared"] },
	{ target: "replay", from: ".", except: ["replay", "shared"] },
	{ target: "web", from: ".", except: ["web", "replay", "shared"] },
];

// 混合目录中的服务端入口单独授权，普通文件默认按浏览器代码检查
const server = ["web/assets", "web/cache", "web/server", "web/worker", "replay/build", "replay/model"];
const workers = { "web/cache": "./worker-entry.mjs", "ued/catalog": "./indexer.mjs" };
const scripts = { "web/worker-entry": "./worker.ts", "ued/indexer": "./catalog.ts" };
const imports = new Map();
for (const [callers, target, ...names] of [...entries, ...integration, ...migration]) {
	for (const caller of callers) {
		if (!imports.has(caller)) imports.set(caller, new Map());
		const paths = imports.get(caller);
		paths.set(target, [...(paths.get(target) ?? []), ...names]);
	}
}

const callers = new Set([...imports.keys(), ...server, ...Object.keys(workers), ...Object.keys(scripts)]);

// import 插件按解析后的文件路径检查目录，ESLint 核心规则按导入名限定入口
function boundaries(caller = "", node = false) {
	const extra = imports.get(caller) ?? new Map();
	const files = [...extra.keys()].map(path => path + ".ts");
	const restricted = [...server, "replay/privacy"].filter(path => !extra.has(path)).map(path => path + ".ts");
	const paths = [];
	const syntax = [
		{
			selector: "PropertyDefinition:not([accessibility])[key.type!='PrivateIdentifier'] > :matches(ArrowFunctionExpression, FunctionExpression).value",
			message: "Declare the accessibility of this function-valued class property."
		},
		{ selector: "ImportExpression[source.type!='Literal']", message: "动态导入使用可静态解析的字符串" },
		{ selector: "ImportSpecifier[imported.name='Worker'][local.name!='Worker'], ImportSpecifier[imported.name='tsImport'][local.name!='tsImport']", message: "保留 Worker 与 tsImport 的原名" },
	];

	for (const [target, names] of extra) {
		const relative = posix.relative(posix.dirname(caller), target);
		const name = (relative.startsWith(".") ? relative : "./" + relative) + ".js";
		const types = names.filter(value => value.startsWith("type ")).map(value => value.slice(5));
		paths.push({ name, allowImportNames: names.map(value => value.replace(/^type /, "")) });
		if (types.length) paths.push({ name, importNames: types, allowTypeImports: true });
		syntax.push({
			selector: ":matches(ExportAllDeclaration, ExportNamedDeclaration, ImportExpression)[source.value='" + name + "']",
			message: "受限入口只允许具名导入"
		});
	}

	// Worker 和 tsImport 接受的路径不属于普通 ES 模块导入
	const worker = workers[caller];
	const script = scripts[caller];
	syntax.push({
		selector: "NewExpression[callee.name='Worker']" + (worker
			? ":not([arguments.0.callee.name='URL'][arguments.0.arguments.0.value='" + worker + "'][arguments.0.arguments.1.object.meta.name='import'][arguments.0.arguments.1.property.name='url'])" : ""),
		message: "只能启动本模块指定的 Worker 入口"
	}, {
		selector: "CallExpression[callee.name='tsImport']" + (script
			? ":not([arguments.0.value='" + script + "'][arguments.1.object.meta.name='import'][arguments.1.property.name='url'])" : ""),
		message: "只能在 Worker 入口加载对应的 TypeScript 模块"
	});

	return {
		"import/no-restricted-paths": ["error", {
			basePath: join(import.meta.dirname, "src"),
			zones: [
				...zones.map(zone => ({ ...zone, except: [...zone.except, ...files] })),
				{ target: ".", from: [...restricted, "ued/indexer.mjs", "web/worker-entry.mjs"] },
				{ target: ["web/protocol.ts", "web/providers.ts"], from: "web", except: ["protocol.ts", "providers.ts"] },
				{ target: [...server.map(file => file + ".ts"), "web/protocol.ts", "web/providers.ts"], from: "replay", except: ["model.ts", "privacy.ts", "build.ts"] },
				...(node ? [] : [{ target: ["shared", "web", "replay"], from: "shared/node" }]),
			],
		}],
		"no-restricted-imports": ["error", {
			paths,
			patterns: [
				{ regex: "(?:^\\./\\.\\./|/\\./|//|[^./]/\\.\\./|\\\\|^\\.{1,2}/.*\\.(?:ts|mts)$)", message: "请使用规范的 NodeNext 相对路径" },
				{ regex: "^(?:node:)?worker_threads$", allowImportNames: ["Worker", "MessageChannel", "MessagePort", "parentPort", "workerData"] },
				...(!scripts[caller] ? [{ regex: "^tsx(?:/|$)", message: "tsImport 只在 Worker 入口使用" }] : []),
				...(!node ? [{ regex: "^(?:esbuild|playwright-core|typescript)(?:/|$)", message: "禁止依赖 Node 开发工具" }] : []),
				...(!caller.endsWith(".test") ? [{ regex: "(?:\\.test|/fixture)\\.[cm]?[jt]sx?$", message: "生产代码不能导入测试或夹具" }] : []),
			],
		}],
		"no-restricted-syntax": ["error", ...syntax],
	};
}

export default [
	...tseslint.configs.recommended,
	{
		files: ["src/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
		plugins: { import: importPlugin },
		settings: { "import/resolver": { typescript: { project: join(import.meta.dirname, "tsconfig.json") } } },
		rules: {
			...boundaries(),
			"import/no-unresolved": "error",
			"import/no-unassigned-import": "error",
			"@typescript-eslint/consistent-type-imports": "error",
			"@typescript-eslint/no-require-imports": "error",
		},
	},
	{
		files: ["src/{shared,replay,web}/**/*"],
		ignores: ["src/shared/node/**", "src/**/*.test.*", "src/**/fixture.*", "src/web/worker-entry.mjs", ...server.map(file => "src/" + file + ".ts")],
		rules: {
			"import/no-nodejs-modules": "error",
			"no-restricted-globals": ["error", "process", "Buffer", "require"],
		},
	},
	{
		files: ["src/shared/node/**"],
		rules: boundaries("", true),
	},
	{
		files: ["src/**/*.test.*"],
		rules: boundaries("*.test", true),
	},
	...[...callers].map(caller => ({
		files: ["src/" + caller + (scripts[caller] ? ".mjs" : ".ts")],
		rules: boundaries(caller, server.includes(caller) || caller.endsWith(".test") || !!scripts[caller]),
	})),
	{
		files: ["src/**/*.ts"],
		rules: {
			"@typescript-eslint/no-use-before-define": "error",
			"@typescript-eslint/naming-convention": [
				"error",
				{ selector: "interface", format: ["PascalCase"], prefix: ["I"] },
				{ selector: "typeAlias", format: ["PascalCase"], prefix: ["T"] }
			],
			"@typescript-eslint/explicit-member-accessibility": [
				"error",
				{ accessibility: "off", overrides: { methods: "explicit", constructors: "explicit", accessors: "explicit" } }
			],
			"@typescript-eslint/explicit-function-return-type": [
				"error",
				{ allowDirectConstAssertionInArrowFunctions: false, allowHigherOrderFunctions: false }
			]
		}
	}
];
