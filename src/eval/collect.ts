import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic } from "../contracts/diagnostic";
import type { CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import { createNodeCommandRunner } from "../execution/runner";
import { parseIntakeOutput } from "../jobs/intake";
import { commandSpec } from "./command";
import { GOLD_SCHEMA_VERSION, type Gold } from "./gold";
import { PROJECT_COMMAND_TIMEOUT_MS, SETUP_COMMAND_TIMEOUT_MS } from "./harness";
import {
  MANIFEST_SCHEMA_VERSION,
  parseManifest,
  type Manifest,
  type ManifestSample,
  type SetupStep,
} from "./manifest";

export const CORPUS_SOURCE_SCHEMA_VERSION = 1;

export interface CorpusSourceProject {
  projectId: string;
  repoUrl: string;
  commit: string;
  command: string;
  cwd: string;
  setup: SetupStep[];
  targetFiles: string[];
}

export interface CorpusSource {
  schemaVersion: number;
  projects: CorpusSourceProject[];
}

export interface CollectedProject extends CorpusSourceProject {
  diagnostics: Diagnostic[];
}

export interface CorpusBuild {
  manifest: Manifest;
  gold: Gold;
}

export type CorpusError = { message: string };

export function buildCorpus(
  projects: CollectedProject[],
  collectedAt: string,
): Result<CorpusBuild, CorpusError> {
  const manifestProjects: Manifest["projects"] = [];
  const goldSamples: Gold["samples"] = [];

  for (const project of projects) {
    const byFile = new Map<string, Diagnostic[]>();
    for (const diagnostic of project.diagnostics) {
      const list = byFile.get(diagnostic.file) ?? [];
      list.push(diagnostic);
      byFile.set(diagnostic.file, list);
    }

    const samples: ManifestSample[] = [];
    for (const file of project.targetFiles) {
      const diagnostics = byFile.get(file);
      if (diagnostics === undefined || diagnostics.length === 0) {
        return { ok: false, error: { message: `工程 ${project.projectId} 的目标文件在基线中不存在：${file}` } };
      }
      samples.push({
        file,
        targetDiagnostics: diagnostics.map((item) => ({
          line: item.line,
          column: item.column,
          code: item.code,
          message: item.message,
        })),
      });
      goldSamples.push({
        projectId: project.projectId,
        commit: project.commit,
        file,
        pre: {
          verdict: "uncertain",
          note: "待人工预标",
          at: collectedAt,
          by: "collector",
        },
      });
    }

    manifestProjects.push({
      projectId: project.projectId,
      repoUrl: project.repoUrl,
      commit: project.commit,
      command: project.command,
      cwd: project.cwd,
      setup: project.setup,
      samples,
    });
  }

  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    projects: manifestProjects,
  };
  const validated = parseManifest(JSON.stringify(manifest));
  if (!validated.ok) {
    return { ok: false, error: { message: validated.error.messages.join("；") } };
  }
  return {
    ok: true,
    value: { manifest: validated.value, gold: { schemaVersion: GOLD_SCHEMA_VERSION, samples: goldSamples } },
  };
}

async function runGit(
  runner: CommandRunner,
  cwd: string,
  args: string[],
  label: string,
): Promise<Result<string, string>> {
  const result = await runner.run({ command: "git", args, cwd });
  if (!result.ok) return { ok: false, error: `${label}失败: ${result.error.message}` };
  if (result.value.exitCode !== 0) {
    return { ok: false, error: `${label}失败: ${result.value.stderr.trim()}` };
  }
  return { ok: true, value: result.value.stdout };
}

export async function collectProject(
  runner: CommandRunner,
  evalRoot: string,
  project: CorpusSourceProject,
): Promise<Result<CollectedProject, string>> {
  const cloneRoot = join(evalRoot, "repos", project.projectId);
  await mkdir(evalRoot, { recursive: true });
  const head = await runGit(runner, cloneRoot, ["rev-parse", "HEAD"], `读取 ${project.projectId} 的 HEAD`);
  const reuse = head.ok && head.value.trim() === project.commit;
  if (!reuse) {
    await rm(cloneRoot, { recursive: true, force: true });
    const clone = await runGit(
      runner,
      evalRoot,
      ["clone", "--depth", "1", "--no-checkout", project.repoUrl, cloneRoot],
      `浅克隆 ${project.projectId}`,
    );
    if (!clone.ok) return clone;
    const fetched = await runGit(
      runner,
      cloneRoot,
      ["fetch", "--depth", "1", "origin", project.commit],
      `拉取 ${project.projectId} 的固定 commit`,
    );
    if (!fetched.ok) return fetched;
    const checkedOut = await runGit(
      runner,
      cloneRoot,
      ["checkout", "--detach", "FETCH_HEAD"],
      `检出 ${project.projectId} 的固定 commit`,
    );
    if (!checkedOut.ok) return checkedOut;
  }

  for (const [index, step] of project.setup.entries()) {
    const result = await runner.run(
      commandSpec(step.command, cloneRoot, step.env, SETUP_COMMAND_TIMEOUT_MS),
    );
    if (!result.ok) {
      return { ok: false, error: `setup[${index}] 执行失败: ${result.error.message}` };
    }
    if (result.value.exitCode !== 0) {
      return { ok: false, error: `setup[${index}] 退出码 ${result.value.exitCode}` };
    }
  }

  const command = commandSpec(project.command, cloneRoot, undefined, PROJECT_COMMAND_TIMEOUT_MS);
  const scanned = await runner.run(command);
  if (!scanned.ok) {
    return { ok: false, error: `目标命令执行失败: ${scanned.error.message}` };
  }
  const diagnostics = parseIntakeOutput(
    `${scanned.value.stdout}${scanned.value.stderr}`,
    cloneRoot,
  );
  return { ok: true, value: { ...project, diagnostics } };
}

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  return argv.at(index + 1);
}

export async function collectMain(
  argv: string[],
  runner: CommandRunner = createNodeCommandRunner(),
  processCwd: string = process.cwd(),
): Promise<number> {
  const sourcePath = argValue(argv, "--source");
  const outPath = argValue(argv, "--out");
  const goldPath = argValue(argv, "--gold-out");
  if (sourcePath === undefined || outPath === undefined || goldPath === undefined) {
    process.stderr.write(
      "参数错误: 需要 --source <采集源 json> --out <清单路径> --gold-out <金标准骨架路径>\n",
    );
    return 2;
  }

  let source: CorpusSource;
  try {
    source = JSON.parse(await readFile(resolve(processCwd, sourcePath), "utf8")) as CorpusSource;
  } catch (error) {
    process.stderr.write(
      `采集源读取失败: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  if (source.schemaVersion !== CORPUS_SOURCE_SCHEMA_VERSION || !Array.isArray(source.projects)) {
    process.stderr.write("采集源结构不合法: 需要 schemaVersion 1 与 projects 数组\n");
    return 2;
  }

  const evalRoot = join(processCwd, ".supervisor", "eval");
  const collected: CollectedProject[] = [];
  for (const project of source.projects) {
    const result = await collectProject(runner, evalRoot, project);
    if (!result.ok) {
      process.stderr.write(`工程 ${project.projectId} 采集失败: ${result.error}\n`);
      return 2;
    }
    process.stdout.write(
      `工程 ${project.projectId}: 基线 ${result.value.diagnostics.length} 条诊断\n`,
    );
    collected.push(result.value);
  }

  const built = buildCorpus(collected, new Date().toISOString());
  if (!built.ok) {
    process.stderr.write(`清单生成失败: ${built.error.message}\n`);
    return 2;
  }

  try {
    await writeFile(
      resolve(processCwd, outPath),
      `${JSON.stringify(built.value.manifest, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      resolve(processCwd, goldPath),
      `${JSON.stringify(built.value.gold, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    process.stderr.write(
      `清单写入失败: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  process.stdout.write(
    `清单: ${resolve(processCwd, outPath)}（${built.value.manifest.projects.length} 个工程 / ${built.value.gold.samples.length} 个样本）\n`,
  );
  process.stdout.write(`金标准骨架: ${resolve(processCwd, goldPath)}（预标统一为不确定，待人工填写）\n`);
  return 0;
}

function isDirectRun(): boolean {
  const entry = process.argv.at(1);
  if (entry === undefined) return false;
  const entryPath = resolve(entry);
  const modulePath = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? entryPath.toLowerCase() === modulePath.toLowerCase()
    : entryPath === modulePath;
}

if (isDirectRun()) {
  void collectMain(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
