import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/.worktrees/**", "**/dist/**"],
    coverage: {
      provider: "v8",
      include: ["src/control/supervisor.ts"],
      reporter: ["text"],
      thresholds: { branches: 100, statements: 100, lines: 100, functions: 100 },
    },
  },
});
