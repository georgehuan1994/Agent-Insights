import stylistic from "@stylistic/eslint-plugin";
import tseslint from "typescript-eslint";
import interfaceSpacing from "./scripts/interface-spacing.mjs";

// PascalCase 检查允许空串，要求去掉前缀后仍有名称
const typeName = { format: ["PascalCase"], custom: { regex: ".+", match: true } };

export default [
	{ ignores: ["**/dist/**", "**/node_modules/**"] },
	{
		files: ["**/*.ts", "**/*.tsx", "**/*.mjs"],
		languageOptions: { parser: tseslint.parser, ecmaVersion: "latest", sourceType: "module" },
		plugins: { "@stylistic": stylistic, "@typescript-eslint": tseslint.plugin },
		rules: {
			"@stylistic/comma-spacing": ["error", { before: false, after: true }],
			"@stylistic/semi-spacing": ["error", { before: false, after: true }],
			"@stylistic/key-spacing": "error",
			"@stylistic/type-annotation-spacing": "error",
			"@stylistic/space-infix-ops": "error",
			"@stylistic/arrow-spacing": "error",

			// 保留多行对象的属性分组，当前 @stylistic/list-style 还会强制调整换行
			"object-curly-spacing": ["error", "always"],
			"no-debugger": "error",
			"no-duplicate-imports": "error",
			"no-fallthrough": "error",
			"no-constant-binary-expression": "error",
			"no-unsafe-finally": "error",
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
		},
	},
	{
		files: ["**/*.ts", "**/*.tsx"],
		plugins: { local: { rules: { "interface-spacing": interfaceSpacing } } },
		rules: {
			"@typescript-eslint/naming-convention": [
				"error",
				{ selector: "interface", prefix: ["I"], ...typeName },
				{ selector: "typeAlias", prefix: ["T"], ...typeName },
				{ selector: "enum", prefix: ["E"], ...typeName },
			],
			"local/interface-spacing": "error",
		},
	},
	{
		files: ["apps/workbench/**/*.ts", "apps/workbench/**/*.tsx"],
		ignores: ["apps/workbench/icons.ts"],
		rules: {
			"no-restricted-imports": ["error", { patterns: [
				{ group: ["@phosphor-icons/*"], message: "工作台图标统一在 icons.ts 中按用途引入" },
			] }],
		},
	},
	{
		files: ["plugins/**/*.ts", "examples/**/*.ts"],
		ignores: ["plugins/**/*.test.ts"],
		rules: {
			"no-restricted-imports": ["error", { patterns: [
				{ regex: "^(?:\\.\\./|@agent-insights/(?!sdk$|testing$))", message: "插件仅通过公开 SDK 和测试包接入" },
			] }],
		},
	},
	{
		// 仓库集成测试可复用合成材料，仍禁止直接导入引擎或其他产品
		files: ["plugins/**/*.test.ts"],
		rules: {
			"no-restricted-imports": ["error", { patterns: [
				{ regex: "^(?!\\.\\./\\.\\./tests/fixtures/(?:source|claude|files)\\.js$)(?:\\.\\./|@agent-insights/(?!sdk$|testing$))",
					message: "插件测试仅通过公开 SDK、测试包和仓库合成材料接入" },
			] }],
		},
	},
];
