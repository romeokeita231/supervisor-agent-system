import { describe, expect, it } from "vitest";
import { parseGold, preFingerprint } from "./gold";
import { parseManifest, type Manifest } from "./manifest";

const COMMIT = "b".repeat(40);

function goldSample(file: string, overrides: Record<string, unknown> = {}) {
  return {
    projectId: "sra2",
    commit: COMMIT,
    file,
    pre: { verdict: "accept", note: "可在目标文件内修好", at: "2026-12-01T00:00:00.000Z", by: "eval" },
    ...overrides,
  };
}

function gold(samples: unknown[]): string {
  return JSON.stringify({ schemaVersion: 1, samples });
}

function manifestOf(files: string[]): Manifest {
  const parsed = parseManifest(
    JSON.stringify({
      schemaVersion: 1,
      projects: [
        {
          projectId: "sra2",
          repoUrl: "https://github.com/example/sra2",
          commit: COMMIT,
          command: "npx tsc --noEmit",
          cwd: ".",
          setup: [],
          samples: files.map((file) => ({
            file,
            targetDiagnostics: [{ line: 1, column: 1, code: "TS2322", message: "x" }],
          })),
        },
      ],
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error.messages.join("\n"));
  return parsed.value;
}

function messagesOf(samples: unknown[], files = ["src/a.ts"]): string[] {
  const parsed = parseGold(gold(samples), manifestOf(files));
  expect(parsed.ok).toBe(false);
  return parsed.ok ? [] : parsed.error.messages;
}

describe("gold: 合法输入", () => {
  it("每个清单样本都有预标即可通过，复核段可空缺", () => {
    const parsed = parseGold(
      gold([goldSample("src/a.ts"), goldSample("src/b.ts", { pre: { verdict: "uncertain", note: "", at: "2026-12-01T00:00:00.000Z", by: "eval" } })]),
      manifestOf(["src/a.ts", "src/b.ts"]),
    );

    expect(parsed.ok).toBe(true);
  });

  it("复核段合法时解析出 post", () => {
    const parsed = parseGold(
      gold([
        goldSample("src/a.ts", {
          post: { verdict: "correct", note: "补丁正确", at: "2026-12-02T00:00:00.000Z", by: "reviewer" },
        }),
      ]),
      manifestOf(["src/a.ts"]),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.samples[0]!.post?.verdict).toBe("correct");
  });
});

describe("gold: 闭合与枚举校验", () => {
  it("清单样本缺少预标", () => {
    const messages = messagesOf([goldSample("src/a.ts")], ["src/a.ts", "src/b.ts"]);
    expect(messages.join("\n")).toContain("缺少预标");
  });

  it("存在清单外孤儿条目", () => {
    const messages = messagesOf([goldSample("src/a.ts"), goldSample("src/ghost.ts")]);
    expect(messages.join("\n")).toContain("清单外样本");
  });

  it("预标枚举非法", () => {
    const messages = messagesOf([
      goldSample("src/a.ts", { pre: { verdict: "maybe", note: "", at: "x", by: "eval" } }),
    ]);
    expect(messages.join("\n")).toContain("verdict 必须是");
  });

  it("复核枚举非法", () => {
    const messages = messagesOf([
      goldSample("src/a.ts", { post: { verdict: "reject", note: "", at: "x", by: "eval" } }),
    ]);
    expect(messages.join("\n")).toContain("verdict 必须是");
  });

  it("复核人与时间必填", () => {
    const messages = messagesOf([
      goldSample("src/a.ts", { post: { verdict: "correct", note: "", at: "", by: "" } }),
    ]);
    expect(messages.join("\n")).toContain("post.at");
    expect(messages.join("\n")).toContain("post.by");
  });

  it("金标准样本重复", () => {
    const messages = messagesOf([goldSample("src/a.ts"), goldSample("src/a.ts")]);
    expect(messages.join("\n")).toContain("样本重复");
  });

  it("预标指纹随内容变化，键序无关", () => {
    const base = { verdict: "accept" as const, note: "n", at: "t", by: "b" };
    const reordered = { by: "b", at: "t", note: "n", verdict: "accept" as const };
    expect(preFingerprint(base)).toBe(preFingerprint(reordered));
    expect(preFingerprint(base)).not.toBe(preFingerprint({ ...base, note: "m" }));
  });
});
