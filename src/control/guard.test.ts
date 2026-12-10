import { describe, expect, it } from "vitest";
import { parseChangedFilesFromDiff } from "./guard";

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
