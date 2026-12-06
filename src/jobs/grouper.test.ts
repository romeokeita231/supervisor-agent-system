import { describe, expect, it } from "vitest";
import type { Diagnostic } from "../contracts/diagnostic";
import { groupByFile } from "./grouper";

function diag(file: string, line: number, code: string, message = "boom"): Diagnostic {
  return { file, line, column: 1, code, message };
}

describe("groupByFile", () => {
  it("同一文件的多条诊断合并为一个任务", () => {
    const plans = groupByFile([
      diag("src/a.ts", 1, "TS2322"),
      diag("src/a.ts", 9, "TS2345"),
      diag("src/b.ts", 3, "TS7006"),
    ]);

    expect(plans).toHaveLength(2);
    const a = plans.find((plan) => plan.taskId === "src/a.ts");
    expect(a?.files).toEqual(["src/a.ts"]);
    expect(a?.targetDiagnostics).toHaveLength(2);
    expect(a?.targetDiagnostics.map((d) => d.code)).toEqual(["TS2322", "TS2345"]);
  });

  it("任务按文件路径字典序排列", () => {
    const plans = groupByFile([
      diag("src/z.ts", 1, "TS2322"),
      diag("src/a.ts", 1, "TS2322"),
      diag("src/m.ts", 1, "TS2322"),
    ]);

    expect(plans.map((plan) => plan.taskId)).toEqual(["src/a.ts", "src/m.ts", "src/z.ts"]);
  });

  it("taskId 即文件路径", () => {
    const [plan] = groupByFile([diag("pkg/x.ts", 2, "TS1005")]);

    expect(plan.taskId).toBe("pkg/x.ts");
  });

  it("空输入返回空数组", () => {
    expect(groupByFile([])).toEqual([]);
  });
});
