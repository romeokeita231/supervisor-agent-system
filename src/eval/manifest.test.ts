import { describe, expect, it } from "vitest";
import { normalizeFilePath, parseManifest } from "./manifest";

const COMMIT = "a".repeat(40);

function sample(file = "src/a.ts") {
  return {
    file,
    targetDiagnostics: [
      { line: 1, column: 10, code: "TS2322", message: "Type 'string' is not assignable" },
    ],
  };
}

function project(overrides: Record<string, unknown> = {}) {
  return {
    projectId: "sra2",
    repoUrl: "https://github.com/example/sra2",
    commit: COMMIT,
    command: "npx tsc --noEmit --pretty false",
    cwd: ".",
    setup: [],
    samples: [sample()],
    ...overrides,
  };
}

function manifest(projects: unknown[] = [project()]): string {
  return JSON.stringify({ schemaVersion: 1, projects });
}

function messagesOf(text: string): string[] {
  const parsed = parseManifest(text);
  expect(parsed.ok).toBe(false);
  return parsed.ok ? [] : parsed.error.messages;
}

describe("manifest: 合法输入", () => {
  it("解析必备字段、规范化文件路径与 setup 环境变量", () => {
    const parsed = parseManifest(
      manifest([
        project({
          samples: [sample(".\\src\\a.ts")],
          setup: [{ command: "npm ci", env: { ELECTRON_SKIP_BINARY_DOWNLOAD: "1" } }],
        }),
      ]),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.projects).toHaveLength(1);
    expect(parsed.value.projects[0]!.samples[0]!.file).toBe("src/a.ts");
    expect(parsed.value.projects[0]!.setup[0]!.env).toEqual({
      ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
    });
  });
});

describe("manifest: 结构错误整批拒绝", () => {
  it("不是合法 JSON", () => {
    expect(messagesOf("{ not json").length).toBeGreaterThan(0);
  });

  it("schemaVersion 非法", () => {
    const messages = messagesOf(JSON.stringify({ schemaVersion: 2, projects: [project()] }));
    expect(messages.join("\n")).toContain("schemaVersion");
  });

  it("projects 为空", () => {
    expect(messagesOf(manifest([])).join("\n")).toContain("projects");
  });

  it("缺少完整 commit", () => {
    const messages = messagesOf(manifest([project({ commit: "abc123" })]));
    expect(messages.join("\n")).toContain("40 位十六进制完整 commit");
  });

  it("目标命令为空", () => {
    const messages = messagesOf(manifest([project({ command: "  " })]));
    expect(messages.join("\n")).toContain("command");
  });

  it("cwd 不是仓库根", () => {
    const messages = messagesOf(manifest([project({ cwd: "packages/core" })]));
    expect(messages.join("\n")).toContain("cwd");
  });

  it("工程标识重复", () => {
    const messages = messagesOf(manifest([project(), project()]));
    expect(messages.join("\n")).toContain("工程标识重复");
  });

  it("工程标识只允许安全字符，避免越出评估根目录", () => {
    for (const projectId of ["../escape", "a/b", ".", "..", "a b", "a\nb"]) {
      const messages = messagesOf(manifest([project({ projectId })]));
      expect(messages.join("\n")).toContain("projectId 只能包含");
    }
  });

  it("样本身份重复", () => {
    const messages = messagesOf(manifest([project({ samples: [sample(), sample()] })]));
    expect(messages.join("\n")).toContain("样本重复");
  });

  it("样本为空", () => {
    expect(messagesOf(manifest([project({ samples: [] })])).join("\n")).toContain("samples");
  });

  it("错误码不是 TS 枚举形状", () => {
    const messages = messagesOf(
      manifest([
        project({
          samples: [
            {
              file: "src/a.ts",
              targetDiagnostics: [{ line: 1, column: 1, code: "E1234", message: "x" }],
            },
          ],
        }),
      ]),
    );
    expect(messages.join("\n")).toContain("code 必须是 TS 加数字");
  });

  it("文件路径为绝对路径或含上级目录", () => {
    for (const file of ["/abs/a.ts", "../a.ts", "src/../../a.ts", "C:/repo/a.ts"]) {
      const messages = messagesOf(manifest([project({ samples: [sample(file)] })]));
      expect(messages.join("\n")).toContain("相对仓库根");
    }
  });

  it("文件路径为空", () => {
    const messages = messagesOf(manifest([project({ samples: [sample("")] })]));
    expect(messages.join("\n")).toContain("file 必须是非空字符串");
  });
});

describe("manifest: 文件路径规范化", () => {
  it("接受相对路径，拒绝绝对路径与上级目录", () => {
    expect(normalizeFilePath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizeFilePath("src\\a.ts")).toBe("src/a.ts");
    expect(normalizeFilePath("C:/repo/a.ts")).toBeNull();
    expect(normalizeFilePath("/repo/a.ts")).toBeNull();
    expect(normalizeFilePath("src/../a.ts")).toBeNull();
    expect(normalizeFilePath("  ")).toBeNull();
  });
});
