import tseslint from "typescript-eslint";

export default [
	...tseslint.configs.recommended,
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
			"no-restricted-syntax": [
				"error",
				{
					selector: "PropertyDefinition:not([accessibility])[key.type!='PrivateIdentifier'] > :matches(ArrowFunctionExpression, FunctionExpression).value",
					message: "Declare the accessibility of this function-valued class property."
				}
			],
			"@typescript-eslint/explicit-function-return-type": [
				"error",
				{ allowDirectConstAssertionInArrowFunctions: false, allowHigherOrderFunctions: false }
			]
		}
	}
];
