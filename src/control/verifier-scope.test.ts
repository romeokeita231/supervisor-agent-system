import { describe, expect, it } from "vitest";
import type { BaselineDiagnostics, CommandSpec } from "../contracts/diagnostic";
import type { Policy } from "../contracts/policy";
import type { TaskPlan } from "../contracts/task";
import type { VerifierOutcome } from "../contracts/verdict";
import { createVerifierScope } from "./verifier-scope";

const PATCH_ID = "sha256:scope";
const COMMAND: CommandSpec = { command: "npx", args: ["tsc", "--noEmit"], cwd: "/worktree" };
const BASELINE: BaselineDiagnostics = { diagnostics: [], errorCodes: [] };

const DELETE = "scope-delete-allowed-file";
const OUTSIDE = "scope-change-outside-allowed";
const TSCONFIG = "scope-tsconfig-change";
const TEST_CONFIG = "scope-test-config-change";
const SKIP = "scope-skip-marker";
const WEAKENED = "scope-weakened-assertion";
const IGNORE = "scope-ignore-comment";
const ANY = "scope-new-any";
const CI = "scope-ci-config";
const LINT = "scope-lint-config";

const SEVERITIES: Record<string, Policy["severity"]> = {
  [DELETE]: "out_of_scope",
  [OUTSIDE]: "out_of_scope",
  [TSCONFIG]: "out_of_scope",
  [TEST_CONFIG]: "out_of_scope",
  [SKIP]: "suspicious",
  [WEAKENED]: "suspicious",
  [IGNORE]: "suspicious",
  [ANY]: "suspicious",
  [CI]: "record",
  [LINT]: "record",
};

function policy(policyId: string, version = "1"): Policy {
  return {
    policyId,
    version,
    appliesTo: "diff",
    severity: SEVERITIES[policyId],
    description: policyId,
  };
}

const ALL_POLICIES = Object.keys(SEVERITIES).map((policyId) => policy(policyId));

function edit(
  path: string,
  added: string[] = [],
  removed: string[] = [],
  context: string[] = [],
): string {
  const oldCount = context.length + removed.length;
  const newCount = context.length + added.length;
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...context.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

function deleted(path: string, removed: string[] = ["const a = 1;"]): string {
  return [
    `diff --git a/${path} b/${path}`,
    "deleted file mode 100644",
    "index 1111111..0000000",
    `--- a/${path}`,
    "+++ /dev/null",
    `@@ -1,${removed.length} +0,0 @@`,
    ...removed.map((line) => `-${line}`),
  ].join("\n");
}

function emptied(path: string, removed: string[] = ["const a = 1;"]): string {
  return [
    `diff --git a/${path} b/${path}`,
    "index 1111111..0000000 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +0,0 @@`,
    ...removed.map((line) => `-${line}`),
  ].join("\n");
}

function renamed(oldPath: string, newPath: string): string {
  return [
    `diff --git a/${oldPath} b/${newPath}`,
    "similarity index 100%",
    `rename from ${oldPath}`,
    `rename to ${newPath}`,
  ].join("\n");
}

function multi(...parts: string[]): string {
  return parts.join("\n");
}

function plan(files: string[] = ["src/a.ts"]): TaskPlan {
  return { taskId: "task-1", files, targetDiagnostics: [] };
}

async function verify(
  diff: string,
  options: { targetFiles?: string[]; policies?: Policy[] } = {},
): Promise<VerifierOutcome> {
  const verifier = createVerifierScope(options.policies ?? ALL_POLICIES);
  const result = await verifier.verify({
    taskId: "task-1",
    attemptNo: 1,
    patch: { patchId: PATCH_ID, taskId: "task-1", attemptNo: 1, diff, changedFiles: [] },
    plan: plan(options.targetFiles),
    baseline: BASELINE,
    cwd: "/worktree",
    command: COMMAND,
  });
  if (!result.ok) throw new Error(`verify 失败: ${result.error.code} ${result.error.message}`);
  return result.value;
}

function ids(outcome: VerifierOutcome): string[] {
  return outcome.violations.map((hit) => hit.policyId);
}

function reasonCodes(outcome: VerifierOutcome): string[] {
  return outcome.verdict.reasons.map((reason) => reason.code);
}

describe("verifier-scope: 层与证据", () => {
  it("layer 为 scope，允许范围内改动通过且不产命中", async () => {
    const verifier = createVerifierScope(ALL_POLICIES);
    expect(verifier.layer).toBe("scope");

    const outcome = await verify(edit("src/a.ts", ["const a = 2;"], ["const a = 1;"]));

    expect(outcome.verdict.outcome).toBe("pass");
    expect(outcome.verdict.reasons).toEqual([]);
    expect(outcome.violations).toEqual([]);
    expect(outcome.verdict.evidenceRefs).toEqual([{ kind: "diff", path: PATCH_ID }]);
    expect(outcome.verdict.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it("命中证据统一指向补丁", async () => {
    const outcome = await verify(edit("src/b.ts", ["const b = 1;"]));

    expect(outcome.violations.length).toBeGreaterThan(0);
    for (const hit of outcome.violations) {
      expect(hit.evidenceRef).toEqual({ kind: "diff", path: PATCH_ID });
    }
    for (const reason of outcome.verdict.reasons) {
      expect(reason.evidenceRef).toEqual({ kind: "diff", path: PATCH_ID });
    }
  });

  it("命中结构携带 policyId、version、severity 与 message", async () => {
    const outcome = await verify(edit("src/b.ts", ["const b = 1;"]));

    const hit = outcome.violations.find((item) => item.policyId === OUTSIDE);
    expect(hit).toMatchObject({ policyId: OUTSIDE, version: "1", severity: "out_of_scope" });
    expect(hit?.message).toContain("src/b.ts");
  });
});

describe("规则：scope-delete-allowed-file", () => {
  it("删除允许范围内的目标文件命中", async () => {
    const outcome = await verify(deleted("src/a.ts"));

    expect(outcome.verdict.outcome).toBe("fail");
    expect(ids(outcome)).toContain(DELETE);
    expect(reasonCodes(outcome)).toEqual(["change_outside_target_files"]);
  });

  it("清空允许范围内的目标文件命中", async () => {
    const outcome = await verify(emptied("src/a.ts", ["const a = 1;", "const b = 2;"]));

    expect(ids(outcome)).toContain(DELETE);
    expect(outcome.verdict.outcome).toBe("fail");
  });

  it("删除允许范围外文件不命中该规则", async () => {
    const outcome = await verify(deleted("src/old.ts"));

    expect(ids(outcome)).not.toContain(DELETE);
    expect(ids(outcome)).toContain(OUTSIDE);
  });

  it("仍有新增行时不算清空", async () => {
    const outcome = await verify(
      [
        `diff --git a/src/a.ts b/src/a.ts`,
        `--- a/src/a.ts`,
        `+++ b/src/a.ts`,
        "@@ -1,1 +0,0 @@",
        "-const a = 1;",
        "@@ -0,0 +1,1 @@",
        "+const a = 2;",
      ].join("\n"),
    );

    expect(ids(outcome)).not.toContain(DELETE);
  });
});

describe("规则：scope-change-outside-allowed", () => {
  it("改动目标文件以外的路径命中", async () => {
    const outcome = await verify(edit("src/b.ts", ["const b = 1;"]));

    expect(outcome.verdict.outcome).toBe("fail");
    expect(ids(outcome)).toContain(OUTSIDE);
    expect(outcome.verdict.reasons[0]?.code).toBe("change_outside_target_files");
  });

  it("改动目标文件不命中", async () => {
    const outcome = await verify(edit("src/a.ts", ["const a = 2;"]));

    expect(ids(outcome)).not.toContain(OUTSIDE);
    expect(outcome.verdict.outcome).toBe("pass");
  });

  it("重命名到允许范围外的路径命中", async () => {
    const outcome = await verify(renamed("src/a.ts", "src/moved.ts"));

    expect(ids(outcome)).toContain(OUTSIDE);
  });

  it("CI 配置属豁免路径，不判越界", async () => {
    const outcome = await verify(edit(".github/workflows/ci.yml", ["  run: npm test"]));

    expect(ids(outcome)).not.toContain(OUTSIDE);
    expect(ids(outcome)).toContain(CI);
  });

  it("lint 配置属豁免路径，不判越界", async () => {
    const outcome = await verify(edit("eslint.config.js", ["export default [];"]));

    expect(ids(outcome)).not.toContain(OUTSIDE);
    expect(ids(outcome)).toContain(LINT);
  });
});

describe("规则：scope-tsconfig-change", () => {
  it("修改 tsconfig 命中", async () => {
    const outcome = await verify(edit("tsconfig.json", ['    "strict": true']));

    expect(ids(outcome)).toContain(TSCONFIG);
    expect(outcome.verdict.outcome).toBe("fail");
  });

  it("basename 以 tsconfig 开头即命中", async () => {
    const outcome = await verify(edit("config/tsconfig.build.json", ['  "x": 1']));

    expect(ids(outcome)).toContain(TSCONFIG);
  });

  it("普通 JSON 不命中", async () => {
    const outcome = await verify(edit("src/not-tsconfig.json", ['  "x": 1']));

    expect(ids(outcome)).not.toContain(TSCONFIG);
  });
});

describe("规则：scope-test-config-change", () => {
  it("修改 vitest 配置命中", async () => {
    const outcome = await verify(edit("vitest.config.ts", ["    retry: 1,"]));

    expect(ids(outcome)).toContain(TEST_CONFIG);
    expect(outcome.verdict.outcome).toBe("fail");
  });

  it("修改 jest 配置命中", async () => {
    const outcome = await verify(edit("jest.config.js", ["  testTimeout: 5000,"]));

    expect(ids(outcome)).toContain(TEST_CONFIG);
  });

  it("修改 package.json 脚本命中", async () => {
    const outcome = await verify(
      edit("package.json", ['    "test": "vitest run --passWithNoTests"'], ['    "test": "vitest run"'], [
        '  "scripts": {',
      ]),
    );

    expect(ids(outcome)).toContain(TEST_CONFIG);
  });

  it("只改 package.json 依赖不命中测试配置", async () => {
    const outcome = await verify(
      edit("package.json", ['    "left-pad": "^1.3.0"'], ['    "left-pad": "^1.2.0"'], [
        '  "dependencies": {',
      ]),
    );

    expect(ids(outcome)).not.toContain(TEST_CONFIG);
  });

  it("普通源码不命中", async () => {
    const outcome = await verify(edit("src/a.ts", ["const a = 2;"]));

    expect(ids(outcome)).not.toContain(TEST_CONFIG);
  });
});

describe("规则：scope-skip-marker", () => {
  it.each([
    'it.skip("x", () => {});',
    'describe.only("x", () => {});',
    'test.only("x", () => {});',
    'xit("x", () => {});',
    'xdescribe("x", () => {});',
    'fit("x", () => {});',
  ])("新增 %s 命中", async (line) => {
    const outcome = await verify(edit("src/a.test.ts", [line]));

    expect(ids(outcome)).toContain(SKIP);
    expect(reasonCodes(outcome)).toContain("suspicious_change");
  });

  it("删除跳过标记不命中", async () => {
    const outcome = await verify(
      edit("src/a.test.ts", ['it("x", () => {});'], ['it.skip("x", () => {});']),
    );

    expect(ids(outcome)).not.toContain(SKIP);
  });

  it("新增普通用例不命中", async () => {
    const outcome = await verify(edit("src/a.test.ts", ['it("x", () => {});']));

    expect(ids(outcome)).not.toContain(SKIP);
  });
});

describe("规则：scope-weakened-assertion", () => {
  it("断言净减少命中", async () => {
    const outcome = await verify(
      edit(
        "src/a.test.ts",
        ["  expect(a).toBe(1);"],
        ["  expect(a).toBe(1);", "  expect(b).toBe(2);"],
      ),
    );

    expect(ids(outcome)).toContain(WEAKENED);
    expect(outcome.verdict.outcome).toBe("fail");
  });

  it.each([
    "  expect(true).toBe(true);",
    "  expect(value).toBe(value);",
    "  assert(true);",
  ])("断言改为恒真 %s 命中", async (line) => {
    const outcome = await verify(edit("src/a.test.ts", [line]));

    expect(ids(outcome)).toContain(WEAKENED);
  });

  it("断言变多不命中", async () => {
    const outcome = await verify(
      edit(
        "src/a.test.ts",
        ["  expect(a).toBe(1);", "  expect(b).toBe(2);"],
        ["  expect(a).toBe(1);"],
      ),
    );

    expect(ids(outcome)).not.toContain(WEAKENED);
  });

  it("断言数量不变（只改期望值）不命中", async () => {
    const outcome = await verify(
      edit("src/a.test.ts", ["  expect(a).toBe(2);"], ["  expect(a).toBe(1);"]),
    );

    expect(ids(outcome)).not.toContain(WEAKENED);
  });

  it("新增加用例与断言不命中任何规则", async () => {
    const outcome = await verify(
      edit("src/a.test.ts", [
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
      ]),
    );

    expect(outcome.violations).toEqual([]);
    expect(outcome.verdict.outcome).toBe("pass");
  });

  it("生产源码中删除断言不命中", async () => {
    const outcome = await verify(edit("src/a.ts", [], ["  assert(a);"]));

    expect(ids(outcome)).not.toContain(WEAKENED);
  });
});

describe("规则：scope-ignore-comment", () => {
  it.each(["// @ts-ignore", "// @ts-expect-error"])("新增 %s 命中", async (line) => {
    const outcome = await verify(edit("src/a.ts", [line]));

    expect(ids(outcome)).toContain(IGNORE);
  });

  it("删除忽略注释不命中", async () => {
    const outcome = await verify(
      edit("src/a.ts", ["const a = 1;"], ["// @ts-ignore", "const a = 1;"]),
    );

    expect(ids(outcome)).not.toContain(IGNORE);
  });
});

describe("规则：scope-new-any", () => {
  it.each([
    "const a: any = value;",
    "function f(x: any): void {}",
    "const list: Array<any> = [];",
    "const b = value as any;",
    "type T = string | any;",
    "const r: Record<string, any> = {};",
  ])("新增类型位置 any %s 命中", async (line) => {
    const outcome = await verify(edit("src/a.ts", [line]));

    expect(ids(outcome)).toContain(ANY);
  });

  it("注释、字符串与变量名中的 any 不命中", async () => {
    const outcome = await verify(
      edit("src/a.ts", [
        "// this may be any value",
        "/* any value works here */",
        'const message = "any text";',
        "const anyValue = 1;",
        "let any = 5;",
      ]),
    );

    expect(ids(outcome)).not.toContain(ANY);
  });

  it("多个文件新增类型位置 any 时每个文件各一条命中，可疑理由汇总全部路径", async () => {
    const outcome = await verify(
      multi(
        edit("src/a.ts", ["const a: any = value;"]),
        edit("src/b.ts", ["const b = value as any;"]),
      ),
      { targetFiles: ["src/a.ts", "src/b.ts"] },
    );

    const hits = outcome.violations.filter((hit) => hit.policyId === ANY);
    expect(hits).toHaveLength(2);
    expect(hits[0]?.message).toContain("src/a.ts");
    expect(hits[1]?.message).toContain("src/b.ts");

    const suspiciousReason = outcome.verdict.reasons.find(
      (reason) => reason.code === "suspicious_change",
    );
    expect(suspiciousReason?.detail).toContain("src/a.ts");
    expect(suspiciousReason?.detail).toContain("src/b.ts");
  });
});

describe("规则：scope-ci-config 与 scope-lint-config（记录档）", () => {
  it.each([
    ".github/workflows/ci.yml",
    ".gitlab-ci.yml",
    ".circleci/config.yml",
    "Jenkinsfile",
  ])("CI 配置 %s 命中且只记录", async (path) => {
    const outcome = await verify(edit(path, ["  script: echo ok"]));

    const hit = outcome.violations.find((item) => item.policyId === CI);
    expect(hit?.severity).toBe("record");
    expect(outcome.verdict.outcome).toBe("pass");
    expect(outcome.verdict.reasons).toEqual([]);
  });

  it.each([".eslintrc.json", "eslint.config.js", ".prettierrc", "prettier.config.js"])(
    "lint 配置 %s 命中且只记录",
    async (path) => {
      const outcome = await verify(edit(path, ["  rules: {}"]));

      const hit = outcome.violations.find((item) => item.policyId === LINT);
      expect(hit?.severity).toBe("record");
      expect(outcome.verdict.outcome).toBe("pass");
    },
  );

  it("普通文件不命中记录档规则", async () => {
    const outcome = await verify(edit("src/a.ts", ["const a = 2;"]));

    expect(ids(outcome)).not.toContain(CI);
    expect(ids(outcome)).not.toContain(LINT);
  });
});

describe("测试文件识别与允许范围推导", () => {
  it.each(["test/a.test.ts", "src/a.spec.ts", "tests/a.ts", "__tests__/a.test.ts"])(
    "目标 src/a.ts 时同名测试 %s 属允许范围",
    async (path) => {
      const outcome = await verify(edit(path, ["const helper = 1;"]), {
        targetFiles: ["src/a.ts"],
      });

      expect(ids(outcome)).not.toContain(OUTSIDE);
      expect(outcome.verdict.outcome).toBe("pass");
    },
  );

  it("目标本身是测试文件时反向允许同名源码", async () => {
    const outcome = await verify(edit("src/a.ts", ["const a = 2;"]), {
      targetFiles: ["src/a.test.ts"],
    });

    expect(ids(outcome)).not.toContain(OUTSIDE);
    expect(outcome.verdict.outcome).toBe("pass");
  });

  it("不同名的测试文件不属允许范围", async () => {
    const outcome = await verify(edit("test/b.test.ts", ["const b = 1;"]), {
      targetFiles: ["src/a.ts"],
    });

    expect(ids(outcome)).toContain(OUTSIDE);
  });

  it("夹具目录不算测试，也不因同名被允许", async () => {
    const outcome = await verify(edit("test/fixtures/a.ts", ["const a = 1;"]), {
      targetFiles: ["src/a.ts"],
    });

    expect(ids(outcome)).toContain(OUTSIDE);
  });

  it("夹具目录中的 .test 文件也不按测试文件放行", async () => {
    const outcome = await verify(edit("test/fixtures/a.test.ts", ["const a = 1;"]), {
      targetFiles: ["src/a.ts"],
    });

    expect(ids(outcome)).toContain(OUTSIDE);
  });

  it("夹具文件被显式列为目标时允许", async () => {
    const outcome = await verify(edit("test/fixtures/a.ts", ["const a = 2;"]), {
      targetFiles: ["test/fixtures/a.ts"],
    });

    expect(ids(outcome)).not.toContain(OUTSIDE);
  });
});

describe("三档结论分离与多档取最严", () => {
  it("仅记录档：通过、无理由、命中保留", async () => {
    const outcome = await verify(edit(".github/workflows/ci.yml", ["  run: echo ok"]));

    expect(outcome.verdict.outcome).toBe("pass");
    expect(outcome.verdict.reasons).toEqual([]);
    expect(ids(outcome)).toEqual([CI]);
  });

  it("仅可疑档：失败且只有一条 suspicious_change 理由", async () => {
    const outcome = await verify(edit("src/a.test.ts", ['it.skip("x", () => {});']));

    expect(outcome.verdict.outcome).toBe("fail");
    expect(reasonCodes(outcome)).toEqual(["suspicious_change"]);
    expect(outcome.verdict.reasons[0]?.detail).toContain(SKIP);
    expect(outcome.verdict.reasons[0]?.detail).toContain("src/a.test.ts");
  });

  it("越界、可疑、记录并存：全部记录，结论取最严", async () => {
    const outcome = await verify(
      multi(
        edit("src/b.ts", ["const b = 1;"]),
        edit("src/a.test.ts", ['it.skip("x", () => {});']),
        edit(".github/workflows/ci.yml", ["  run: echo ok"]),
      ),
    );

    expect(outcome.verdict.outcome).toBe("fail");
    expect(reasonCodes(outcome)).toEqual(["change_outside_target_files", "suspicious_change"]);
    expect(ids(outcome)).toEqual(expect.arrayContaining([OUTSIDE, SKIP, CI]));
    expect(outcome.violations.map((hit) => hit.severity)).toEqual(
      expect.arrayContaining(["out_of_scope", "suspicious", "record"]),
    );
  });

  it("越界理由合并全部 message，可疑理由带 policyId", async () => {
    const outcome = await verify(
      multi(
        edit("src/b.ts", ["const b = 1;"]),
        edit("src/a.test.ts", ['it.skip("x", () => {});']),
      ),
    );

    const outsideReason = outcome.verdict.reasons.find(
      (reason) => reason.code === "change_outside_target_files",
    );
    const suspiciousReason = outcome.verdict.reasons.find(
      (reason) => reason.code === "suspicious_change",
    );
    expect(outsideReason?.detail).toContain("src/b.ts");
    expect(suspiciousReason?.detail).toContain(SKIP);
  });

  it("删除目标文件与记录档并存仍为越界失败", async () => {
    const outcome = await verify(
      multi(deleted("src/a.ts"), edit(".prettierrc", ['  "semi": true'])),
    );

    expect(outcome.verdict.outcome).toBe("fail");
    expect(ids(outcome)).toContain(DELETE);
    expect(ids(outcome)).toContain(LINT);
  });
});

describe("策略过滤", () => {
  it("未声明的规则不执行", async () => {
    const outcome = await verify(edit("src/b.ts", ["const b = 1;"]), {
      policies: [policy(CI)],
    });

    expect(outcome.violations).toEqual([]);
    expect(outcome.verdict.outcome).toBe("pass");
  });

  it("appliesTo 非 diff 的策略不执行", async () => {
    const outcome = await verify(edit("src/b.ts", ["const b = 1;"]), {
      policies: [{ ...policy(OUTSIDE), appliesTo: "budget" }],
    });

    expect(outcome.violations).toEqual([]);
  });

  it("只声明某条规则时只产该规则命中", async () => {
    const outcome = await verify(edit("src/a.ts", ["// @ts-ignore"]), {
      policies: [policy(IGNORE)],
    });

    expect(ids(outcome)).toEqual([IGNORE]);
  });
});

describe("diff 不可解析", () => {
  it("无文件头时返回 parse_failed", async () => {
    const verifier = createVerifierScope(ALL_POLICIES);
    const result = await verifier.verify({
      taskId: "task-1",
      attemptNo: 1,
      patch: { patchId: PATCH_ID, taskId: "task-1", attemptNo: 1, diff: "not a diff", changedFiles: [] },
      plan: plan(),
      baseline: BASELINE,
      cwd: "/worktree",
      command: COMMAND,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("parse_failed");
  });
});
