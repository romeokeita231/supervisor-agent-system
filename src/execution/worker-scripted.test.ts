import { describe, expect, it } from "vitest";
import { parseScriptedPlan } from "./worker-scripted";

const VALID = JSON.stringify({
  responses: [
    { taskId: "a.ts", attemptNo: 1, response: { kind: "blocked", reason: "不确定" } },
    {
      taskId: "b.ts",
      attemptNo: 1,
      response: { kind: "patch", diff: "diff --git a/b.ts b/b.ts\n", changedFiles: ["b.ts"] },
    },
  ],
});

describe("parseScriptedPlan", () => {
  it("合法 plan 返回 responses", () => {
    const result = parseScriptedPlan(VALID);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.responses).toHaveLength(2);
    expect(result.value.responses[0]?.response).toEqual({ kind: "blocked", reason: "不确定" });
  });

  it("非法 JSON 返回 invalid_plan 而不是抛异常", () => {
    const result = parseScriptedPlan("{ not json");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("invalid_plan");
  });

  it("结构不合法返回 invalid_plan", () => {
    const result = parseScriptedPlan(JSON.stringify({ responses: [{ taskId: "a.ts" }] }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("invalid_plan");
  });
});
