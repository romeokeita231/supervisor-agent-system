import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "../contracts/diagnostic";
import { buildCorpus, collectMain, collectProject, type CollectedProject, type CorpusSourceProject } from "./collect";
import { FakeEvalRunner } from "./fakes";

const COMMIT = "a".repeat(40);
const NOW = "2026-12-17T12:00:00.000Z";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function project(overrides: Partial<CorpusSourceProject> = {}): CorpusSourceProject {
  return {
    projectId: "p1",
    repoUrl: "https://github.com/example/p1",
    commit: COMMIT,
    command: "npx tsc --noEmit --pretty false",
    cwd: ".",
    setup: [],
    targetFiles: ["src/a.ts"],
    ...overrides,
  };
}

function diagnostic(file: string, line: number, column: number, code = "TS2322"): Diagnostic {
  return { file, line, column, code, message: `${file} 的类型错误` };
}

function collected(overrides: Partial<CollectedProject> = {}): CollectedProject {
  return {
    ...project(),
    diagnostics: [diagnostic("src/a.ts", 3, 7), diagnostic("src/a.ts", 9, 2, "TS2339")],
    ...overrides,
  };
}

describe("collect: 清单与金标准骨架", () => {
  it("只列目标文件及其全部诊断，金标准骨架覆盖全部样本且预标为不确定", () => {
    const built = buildCorpus(
      [
        collected({
          targetFiles: ["src/a.ts"],
          diagnostics: [
            diagnostic("src/a.ts", 3, 7),
            diagnostic("src/a.ts", 9, 2, "TS2339"),
            diagnostic("src/other.ts", 1, 1),
          ],
        }),
      ],
      NOW,
    );

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const samples = built.value.manifest.projects[0]!.samples;
    expect(samples).toHaveLength(1);
    expect(samples[0]!.file).toBe("src/a.ts");
    expect(samples[0]!.targetDiagnostics).toEqual([
      { line: 3, column: 7, code: "TS2322", message: "src/a.ts 的类型错误" },
      { line: 9, column: 2, code: "TS2339", message: "src/a.ts 的类型错误" },
    ]);
    expect(built.value.gold.samples).toHaveLength(1);
    expect(built.value.gold.samples[0]!.pre.verdict).toBe("uncertain");
    expect(built.value.gold.samples[0]!.pre.at).toBe(NOW);
  });

  it("目标文件不在基线中时采集失败", () => {
    const built = buildCorpus(
      [collected({ targetFiles: ["src/ghost.ts"], diagnostics: [diagnostic("src/a.ts", 1, 1)] })],
      NOW,
    );

    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error.message).toContain("不存在");
  });

  it("样本身份无重复、无孤儿条目", () => {
    const built = buildCorpus(
      [
        collected({
          projectId: "p1",
          targetFiles: ["src/a.ts", "src/b.ts"],
          diagnostics: [diagnostic("src/a.ts", 1, 1), diagnostic("src/b.ts", 1, 1)],
        }),
        collected({
          projectId: "p2",
          targetFiles: ["src/a.ts"],
          diagnostics: [diagnostic("src/a.ts", 1, 1)],
        }),
      ],
      NOW,
    );

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const manifestKeys = built.value.manifest.projects.flatMap((item) =>
      item.samples.map((sample) => `${item.projectId}:${sample.file}`),
    );
    const goldKeys = built.value.gold.samples.map((sample) => `${sample.projectId}:${sample.file}`);
    expect(new Set(manifestKeys).size).toBe(manifestKeys.length);
    expect([...goldKeys].sort()).toEqual([...manifestKeys].sort());
  });

  it("清单只保留采集源的客观字段，不写入任何凭据", () => {
    const built = buildCorpus([collected()], NOW);

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const text = JSON.stringify(built.value.manifest);
    expect(text).not.toContain("token");
    expect(text).not.toContain("password");
    expect(text).not.toContain("apiKey");
  });
});

describe("collect: 采集执行", () => {
  it("克隆固定 commit、按序执行 setup 并解析出目标文件诊断", async () => {
    const evalRoot = await mkdtemp(join(tmpdir(), "eval-collect-"));
    dirs.push(evalRoot);
    const runner = new FakeEvalRunner({
      diagnostics: (cwd, spec) =>
        cwd.replace(/\\/g, "/").includes("repos/p1") && spec.args.includes("tsc")
          ? ["src/a.ts(3,7): error TS2322: 类型错误", ""].join("\n")
          : "",
    });

    const result = await collectProject(
      runner,
      evalRoot,
      project({ setup: [{ command: "npm ci" }] }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics).toEqual([
      { file: "src/a.ts", line: 3, column: 7, code: "TS2322", message: "类型错误" },
    ]);
    const specs = runner.calls.map((spec) => `${spec.command} ${spec.args.join(" ")}`.trim());
    expect(specs.some((line) => line.includes("clone"))).toBe(true);
    expect(specs).toContain("npm ci");
    expect(specs.some((line) => line.includes("tsc"))).toBe(true);
  });

  it("克隆目录 HEAD 等于清单 commit 时复用，支持重跑采集", async () => {
    const evalRoot = await mkdtemp(join(tmpdir(), "eval-collect-"));
    dirs.push(evalRoot);
    const runner = new FakeEvalRunner({
      diagnostics: () => "src/a.ts(3,7): error TS2322: 类型错误\n",
    });

    const first = await collectProject(runner, evalRoot, project());
    expect(first.ok).toBe(true);
    await mkdir(join(evalRoot, "repos", "p1"), { recursive: true });
    const second = await collectProject(runner, evalRoot, project());

    expect(second.ok).toBe(true);
    expect(runner.cloneCount()).toBe(1);
  });

  it("采集主入口写出清单与金标准骨架文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "eval-collect-main-"));
    dirs.push(root);
    const sourcePath = join(root, "source.json");
    const outPath = join(root, "manifest.json");
    const goldPath = join(root, "gold.json");
    await writeFile(
      sourcePath,
      JSON.stringify({ schemaVersion: 1, projects: [project()] }),
      "utf8",
    );
    const runner = new FakeEvalRunner({
      diagnostics: (cwd, spec) =>
        cwd.replace(/\\/g, "/").includes("repos/p1") && spec.args.includes("tsc")
          ? "src/a.ts(3,7): error TS2322: 类型错误\n"
          : "",
    });

    const code = await collectMain(
      ["--source", sourcePath, "--out", outPath, "--gold-out", goldPath],
      runner,
      root,
    );

    expect(code).toBe(0);
    const manifest = JSON.parse(await readFile(outPath, "utf8")) as {
      projects: Array<{ samples: Array<{ file: string }> }>;
    };
    const gold = JSON.parse(await readFile(goldPath, "utf8")) as {
      samples: Array<{ file: string; pre: { verdict: string } }>;
    };
    expect(manifest.projects[0]!.samples[0]!.file).toBe("src/a.ts");
    expect(gold.samples[0]!.pre.verdict).toBe("uncertain");
  });
});
