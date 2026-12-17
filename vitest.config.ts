import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/.worktrees/**", "**/dist/**"],
    coverage: {
      provider: "v8",
      include: ["src/control/supervisor.ts", "src/eval/**/*.ts"],
      exclude: ["**/*.test.ts", "src/eval/fakes.ts", "src/eval/deps.ts"],
      reporter: ["text"],
      thresholds: {
        branches: 80,
        statements: 85,
        lines: 85,
        functions: 95,
        "src/control/supervisor.ts": { branches: 100, statements: 100, lines: 100, functions: 100 },
      },
    },
  },
});
