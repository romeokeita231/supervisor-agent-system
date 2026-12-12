import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/",
      "dist/",
      ".worktrees/",
      ".screenshots/",
      "test/fixtures/",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "unicode-bom": ["error", "never"],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ExpressionStatement > AwaitExpression > CallExpression[callee.name=/^(emit|persist|appendEvent|write|emitChain|recordBudget|recordIntentUsage)$/]",
          message: "落盘与事件调用返回 Result 或布尔值，必须接收返回值并传播失败。",
        },
      ],
    },
  },
  {
    files: ["src/cli.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ThrowStatement",
          message: "CLI 装配点用 Result 表达领域失败，不抛异常。",
        },
      ],
    },
  },
);
