import { describe, expect, it } from "vitest";
import type { Patch } from "../contracts/patch";
import type { Policy } from "../contracts/policy";
import type { TaskPlan } from "../contracts/task";
import { createGuard, parseChangedFilesFromDiff } from "./guard";

const TS_IGNORE = "no-new-ts-ignore";
const ANY = "no-new-any";
const TSCONFIG = "no-tsconfig-change";

function policy(policyId: string, version = "v1"): Policy {
  return { policyId, version, appliesTo: "diff", severity: "suspicious", description: policyId };
}

const ALL = [policy(TS_IGNORE), policy(ANY), policy(TSCONFIG)];

function patch(diff: string, changedFiles: string[] = []): Patch {
  return { patchId: "sha256:deadbeef", taskId: "src/a.ts", attemptNo: 1, diff, changedFiles };
}

function plan(files = ["src/a.ts"]): TaskPlan {
  return { taskId: "src/a.ts", files, targetDiagnostics: [] };
}

const REQ = { taskId: "src/a.ts", attemptNo: 1, plan: plan() };

function diffFor(path: string, added: string[], removed: string[] = []): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

describe("guard: no-new-ts-ignore", () => {
  it("新增 @ts-ignore 命中", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({ ...REQ, patch: patch(diffFor("src/a.ts", ["// @ts-ignore"])) });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.passed).toBe(false);
    expect(result.value.violations.map((hit) => hit.policyId)).toContain(TS_IGNORE);
  });

  it("新增 @ts-expect-error 命中", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch(diffFor("src/a.ts", ["// @ts-expect-error"])),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.violations.map((hit) => hit.policyId)).toContain(TS_IGNORE);
  });

  it("删除含 @ts-ignore 的行而新增普通行不命中", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch(diffFor("src/a.ts", ["const value = 1;"], ["// @ts-ignore"])),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.passed).toBe(true);
    expect(result.value.violations).toEqual([]);
  });
});

describe("guard: no-new-any", () => {
  it("新增类型位置的 any 命中", async () => {
    const guard = createGuard(ALL);
    const lines = [
      "const a: any = value;",
      "function f(x: any): void {}",
      "const list: Array<any> = [];",
      "const b = value as any;",
      "type T = string | any;",
      "const r: Record<string, any> = {};",
    ];
    for (const line of lines) {
      const result = await guard.check({ ...REQ, patch: patch(diffFor("src/a.ts", [line])) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.passed, line).toBe(false);
      expect(result.value.violations.map((hit) => hit.policyId)).toContain(ANY);
    }
  });

  it("注释与字符串中的英文单词 any 不命中", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch(
        diffFor("src/a.ts", [
          "// this may be any value",
          "/* any value works here */",
          'const message = "any text";',
          "const anyValue = 1;",
          "let any = 5;",
        ]),
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.passed).toBe(true);
    expect(result.value.violations).toEqual([]);
  });
});

describe("guard: no-tsconfig-change", () => {
  it("修改 tsconfig.json 命中（文件级）", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch(diffFor("tsconfig.json", ["  // changed"]), []),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.violations.map((hit) => hit.policyId)).toContain(TSCONFIG);
  });

  it("修改任何以 tsconfig 开头的 basename 都命中（不要求 .json 结尾）", async () => {
    const guard = createGuard(ALL);
    for (const path of ["tsconfig.json", "tsconfig.base", "tsconfig.build.json", "config/tsconfig"]) {
      const result = await guard.check({
        ...REQ,
        patch: patch(diffFor(path, ["  // changed"]), []),
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.violations.map((hit) => hit.policyId), path).toContain(TSCONFIG);
    }
  });

  it("basename 不以 tsconfig 开头的文件不命中", async () => {
    const guard = createGuard(ALL);
    for (const path of ["src/a.ts", "src/not-tsconfig.json", "config/my-tsconfig.json"]) {
      const result = await guard.check({ ...REQ, patch: patch(diffFor(path, ["const value = 1;"])) });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.passed, path).toBe(true);
    }
  });

  it("修改普通源码文件不命中", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch(diffFor("src/a.ts", ["const value = 1;"])),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.passed).toBe(true);
  });
});

describe("guard: 策略筛选", () => {
  it("未传入某 policy 时不执行该规则", async () => {
    const guard = createGuard([policy(TS_IGNORE)]);
    const anyResult = await guard.check({
      ...REQ,
      patch: patch(diffFor("src/a.ts", ["const a: any = 1;"])),
    });
    expect(anyResult.ok).toBe(true);
    if (!anyResult.ok) return;
    expect(anyResult.value.passed).toBe(true);

    const ignoreResult = await guard.check({
      ...REQ,
      patch: patch(diffFor("src/a.ts", ["// @ts-ignore"])),
    });
    expect(ignoreResult.ok).toBe(true);
    if (!ignoreResult.ok) return;
    expect(ignoreResult.value.violations.map((hit) => hit.policyId)).toEqual([TS_IGNORE]);
  });

  it("命中结构携带 policyId、version 与 diff 证据指针", async () => {
    const guard = createGuard([policy(TS_IGNORE, "1.2.3")]);
    const p = patch(diffFor("src/a.ts", ["// @ts-ignore"]));
    const result = await guard.check({ ...REQ, patch: p });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.violations[0]).toMatchObject({
      policyId: TS_IGNORE,
      version: "1.2.3",
      evidenceRef: { kind: "diff", path: p.patchId },
    });
  });
});

describe("parseChangedFilesFromDiff", () => {
  it("返回 diff 中所有新增/修改文件的仓库相对路径", () => {
    const diff = [
      diffFor("src/a.ts", ["const a = 1;"]),
      diffFor("src/b.ts", ["const b = 1;"]),
    ].join("\n");

    expect(parseChangedFilesFromDiff(diff)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("删除文件时使用旧路径", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-const a = 1;",
    ].join("\n");

    expect(parseChangedFilesFromDiff(diff)).toEqual(["src/old.ts"]);
  });

  it("无可识别文件头时返回 null", () => {
    expect(parseChangedFilesFromDiff("not a diff")).toBeNull();
  });
});

describe("guard: diff 解析", () => {
  it("完全没有可识别文件头时返回 diff_unparseable", async () => {
    const guard = createGuard(ALL);
    const result = await guard.check({
      ...REQ,
      patch: patch("this is not a diff\nneither is this"),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("diff_unparseable");
  });

  it("支持删除文件（+++ /dev/null）且不把删除行当新增", async () => {
    const guard = createGuard(ALL);
    const diff = [
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const a = 1;",
      "-// @ts-ignore",
    ].join("\n");

    const result = await guard.check({ ...REQ, patch: patch(diff) });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.passed).toBe(true);
  });
});
