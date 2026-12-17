import type { Result } from "../contracts/result";
import { isNonEmptyString, isPlainObject } from "./json";

export const MANIFEST_SCHEMA_VERSION = 1;

export interface TargetDiagnostic {
  line: number;
  column: number;
  code: string;
  message: string;
}

export interface ManifestSample {
  file: string;
  targetDiagnostics: TargetDiagnostic[];
}

export interface SetupStep {
  command: string;
  env?: Record<string, string>;
}

export interface ManifestProject {
  projectId: string;
  repoUrl: string;
  commit: string;
  command: string;
  cwd: string;
  setup: SetupStep[];
  samples: ManifestSample[];
}

export interface Manifest {
  schemaVersion: number;
  projects: ManifestProject[];
}

export type EvalValidationError = {
  code: "invalid_manifest" | "invalid_gold";
  messages: string[];
};

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const TS_CODE_PATTERN = /^TS\d+$/;
const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export function sampleKey(projectId: string, commit: string, file: string): string {
  return `${projectId}@${commit}:${file}`;
}

export function normalizeFilePath(file: string): string | null {
  const normalized = file.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.length === 0) return null;
  if (normalized.startsWith("/")) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;
  if (normalized.split("/").some((segment) => segment === "" || segment === "..")) return null;
  return normalized;
}

function readString(value: unknown, path: string, messages: string[]): string {
  if (!isNonEmptyString(value)) {
    messages.push(`${path} 必须是非空字符串`);
    return "";
  }
  return value;
}

function readDiagnostic(value: unknown, path: string, messages: string[]): TargetDiagnostic | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const line = value.line;
  const column = value.column;
  let valid = true;
  if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) {
    messages.push(`${path}.line 必须是正整数`);
    valid = false;
  }
  if (typeof column !== "number" || !Number.isInteger(column) || column <= 0) {
    messages.push(`${path}.column 必须是正整数`);
    valid = false;
  }
  const code = readString(value.code, `${path}.code`, messages);
  if (code.length > 0 && !TS_CODE_PATTERN.test(code)) {
    messages.push(`${path}.code 必须是 TS 加数字的错误码，收到 ${JSON.stringify(code)}`);
    valid = false;
  }
  const message = readString(value.message, `${path}.message`, messages);
  if (!valid) return null;
  return { line: line as number, column: column as number, code, message };
}

function readSetupStep(value: unknown, path: string, messages: string[]): SetupStep | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const command = readString(value.command, `${path}.command`, messages);
  const env = value.env;
  if (env === undefined) {
    return { command };
  }
  if (!isPlainObject(env)) {
    messages.push(`${path}.env 必须是 object`);
    return null;
  }
  const entries: Record<string, string> = {};
  let valid = true;
  for (const [key, envValue] of Object.entries(env)) {
    if (typeof envValue !== "string") {
      messages.push(`${path}.env.${key} 必须是字符串`);
      valid = false;
      continue;
    }
    entries[key] = envValue;
  }
  if (!valid) return null;
  return { command, env: entries };
}

function readSample(value: unknown, path: string, messages: string[]): ManifestSample | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const rawFile = readString(value.file, `${path}.file`, messages);
  const file = rawFile.length === 0 ? null : normalizeFilePath(rawFile);
  if (rawFile.length > 0 && file === null) {
    messages.push(`${path}.file 必须是相对仓库根的文件路径，收到 ${JSON.stringify(rawFile)}`);
  }
  const diagnostics = value.targetDiagnostics;
  const parsed: TargetDiagnostic[] = [];
  let valid = file !== null;
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    messages.push(`${path}.targetDiagnostics 必须是非空数组`);
    valid = false;
  } else {
    diagnostics.forEach((item, index) => {
      const diagnostic = readDiagnostic(item, `${path}.targetDiagnostics[${index}]`, messages);
      if (diagnostic === null) valid = false;
      else parsed.push(diagnostic);
    });
  }
  if (!valid || file === null) return null;
  return { file, targetDiagnostics: parsed };
}

function readProject(value: unknown, path: string, messages: string[]): ManifestProject | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const projectId = readString(value.projectId, `${path}.projectId`, messages);
  if (
    projectId.length > 0 &&
    (!PROJECT_ID_PATTERN.test(projectId) || projectId === "." || projectId === "..")
  ) {
    messages.push(
      `${path}.projectId 只能包含字母、数字、点、下划线、短横线，且不能是 . 或 ..，收到 ${JSON.stringify(projectId)}`,
    );
  }
  const repoUrl = readString(value.repoUrl, `${path}.repoUrl`, messages);
  const commit = readString(value.commit, `${path}.commit`, messages);
  if (commit.length > 0 && !COMMIT_PATTERN.test(commit)) {
    messages.push(`${path}.commit 必须是 40 位十六进制完整 commit，收到 ${JSON.stringify(commit)}`);
  }
  const command = readString(value.command, `${path}.command`, messages);
  const cwd = readString(value.cwd, `${path}.cwd`, messages);
  if (cwd.length > 0 && cwd !== "." && cwd !== "./") {
    messages.push(`${path}.cwd 只能是仓库根（"."），收到 ${JSON.stringify(cwd)}`);
  }

  const setup: SetupStep[] = [];
  if (!Array.isArray(value.setup)) {
    messages.push(`${path}.setup 必须是数组`);
  } else {
    value.setup.forEach((item, index) => {
      const step = readSetupStep(item, `${path}.setup[${index}]`, messages);
      if (step !== null) setup.push(step);
    });
  }

  const samples: ManifestSample[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(value.samples) || value.samples.length === 0) {
    messages.push(`${path}.samples 必须是非空数组`);
  } else {
    value.samples.forEach((item, index) => {
      const sample = readSample(item, `${path}.samples[${index}]`, messages);
      if (sample === null) return;
      if (seen.has(sample.file)) {
        messages.push(`${path} 内样本重复：${sample.file}`);
        return;
      }
      seen.add(sample.file);
      samples.push(sample);
    });
  }

  if (
    projectId.length === 0 ||
    repoUrl.length === 0 ||
    commit.length === 0 ||
    command.length === 0 ||
    cwd.length === 0 ||
    samples.length === 0
  ) {
    return null;
  }
  return { projectId, repoUrl, commit, command, cwd, setup, samples };
}

export function parseManifest(text: string): Result<Manifest, EvalValidationError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_manifest",
        messages: [`清单不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`],
      },
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: { code: "invalid_manifest", messages: ["清单顶层必须是 object"] } };
  }
  const messages: string[] = [];
  if (parsed.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    messages.push(
      `schemaVersion 必须是 ${MANIFEST_SCHEMA_VERSION}，收到 ${JSON.stringify(parsed.schemaVersion)}`,
    );
  }
  if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
    messages.push("projects 必须是非空数组");
  }

  const projects: ManifestProject[] = [];
  const projectIds = new Set<string>();
  if (Array.isArray(parsed.projects)) {
    parsed.projects.forEach((item, index) => {
      const project = readProject(item, `projects[${index}]`, messages);
      if (project === null) return;
      if (projectIds.has(project.projectId)) {
        messages.push(`工程标识重复：${project.projectId}`);
        return;
      }
      projectIds.add(project.projectId);
      projects.push(project);
    });
  }

  if (messages.length > 0) {
    return { ok: false, error: { code: "invalid_manifest", messages } };
  }
  return { ok: true, value: { schemaVersion: MANIFEST_SCHEMA_VERSION, projects } };
}

export function manifestSampleKeys(manifest: Manifest): string[] {
  return manifest.projects.flatMap((project) =>
    project.samples.map((sample) => sampleKey(project.projectId, project.commit, sample.file)),
  );
}
