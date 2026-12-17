import tseslint from "typescript-eslint";

export default [
	{ ignores: ["**/dist/**", "**/node_modules/**"] },
	{
		files: ["**/*.ts", "**/*.tsx", "**/*.mjs"],
		languageOptions: { parser: tseslint.parser, ecmaVersion: "latest", sourceType: "module" },
		plugins: { "@typescript-eslint": tseslint.plugin },
		rules: {
			"no-debugger": "error",
			"no-duplicate-imports": "error",
			"no-fallthrough": "error",
			"no-constant-binary-expression": "error",
			"no-unsafe-finally": "error",
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
		},
	},
	{
		files: ["plugins/**/*.ts", "examples/**/*.ts"],
		rules: {
			"no-restricted-imports": ["error", { patterns: [
				{ regex: "^(?:\\.\\./|@agent-insights/(?!sdk$|testing$))", message: "插件仅通过公开 SDK 和测试包接入" },
			] }],
		},
	},
];
