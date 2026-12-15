import tseslint from "typescript-eslint";

export default [
	...tseslint.configs.recommended,
	{
		files: ["src/**/*.ts"],
		rules: {
			"@typescript-eslint/no-use-before-define": "error",
			"@typescript-eslint/explicit-function-return-type": "error"
		}
	}
];
