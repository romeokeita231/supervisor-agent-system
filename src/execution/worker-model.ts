import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkerError, WorkerPort, WorkerRequest } from "../contracts/ports";
import type { Result } from "../contracts/result";

export interface ModelHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export interface ModelHttpResponse {
  status: number;
  body: string;
}

export interface ModelHttpClient {
  post(request: ModelHttpRequest): Promise<ModelHttpResponse>;
}

export const MODEL_ENV = {
  baseUrl: "SUPERVISOR_MODEL_BASE_URL",
  apiKey: "SUPERVISOR_MODEL_API_KEY",
  model: "SUPERVISOR_MODEL",
} as const;

type ModelEnv = Record<string, string | undefined>;

const REQUEST_TIMEOUT_MS = 120_000;

const SYSTEM_PROMPT = [
  "你是修复 TypeScript 类型错误的执行方。",
  "只允许修改给定的目标文件，只输出 unified diff（可放在 ```diff 代码块中）。",
  "不要输出解释、命令或额外文本。",
  "如果无法在不修改目标文件之外内容的前提下修复，或没有把握，只输出一行：",
  "BLOCKED: <原因>",
].join("\n");

function fail(code: WorkerError["code"], message: string): Result<never, WorkerError> {
  return { ok: false, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function missingModelEnvKeys(env: ModelEnv): string[] {
  return Object.values(MODEL_ENV).filter((key) => (env[key] ?? "").trim() === "");
}

function createFetchClient(): ModelHttpClient {
  return {
    async post(request) {
      const response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        signal: request.signal,
      });
      return { status: response.status, body: await response.text() };
    },
  };
}

function formatDiagnostics(req: WorkerRequest): string {
  if (req.plan.targetDiagnostics.length === 0) return "（无）";
  return req.plan.targetDiagnostics
    .map(
      (item) =>
        `- ${item.file}:${item.line}:${item.column} ${item.code} ${item.message}`,
    )
    .join("\n");
}

async function readTargetFiles(req: WorkerRequest): Promise<string> {
  const sections: string[] = [];
  for (const file of req.plan.files) {
    try {
      const content = await readFile(join(req.cwd, file), "utf8");
      sections.push(`### ${file}\n\`\`\`ts\n${content}\n\`\`\``);
    } catch {
      sections.push(`### ${file}\n（无法读取该文件）`);
    }
  }
  return sections.join("\n\n");
}

function buildUserPrompt(req: WorkerRequest, fileContents: string): string {
  const feedback =
    req.feedback.length === 0
      ? "（无）"
      : req.feedback.map((item) => `- ${item}`).join("\n");
  return [
    `任务: ${req.taskId}（第 ${req.attemptNo} 次尝试）`,
    `允许修改的文件: ${req.plan.files.join(", ")}`,
    `目标诊断:\n${formatDiagnostics(req)}`,
    `目标文件内容:\n${fileContents}`,
    `上一轮失败提示:\n${feedback}`,
  ].join("\n\n");
}

function extractContent(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.choices)) return null;
  const first: unknown = parsed.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;
  return typeof first.message.content === "string" ? first.message.content : null;
}

const FENCED_BLOCK = /```(?:diff|patch)?[^\S\n]*\r?\n([\s\S]*?)```/i;
const FILE_HEADER = /^--- .+\r?\n^\+\+\+ .+$/m;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;

function isUnifiedDiff(candidate: string): boolean {
  return FILE_HEADER.test(candidate) && HUNK_HEADER.test(candidate);
}

function extractDiff(text: string): string | null {
  const fenced = FENCED_BLOCK.exec(text);
  const candidate = (fenced === null ? text : (fenced[1] ?? text)).trim();
  if (!isUnifiedDiff(candidate)) return null;
  return `${candidate}\n`;
}

const CHANGED_FILE = /^\+\+\+ (.+)$/gm;

function normalizeChangedFile(raw: string): string | null {
  let path = raw.split("\t")[0]!.trim();
  if (path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1);
  }
  if (path === "/dev/null") return null;
  if (path.startsWith("b/")) path = path.slice(2);
  return path.length === 0 ? null : path;
}

function parseChangedFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const match of diff.matchAll(CHANGED_FILE)) {
    const path = normalizeChangedFile(match[1]!);
    if (path !== null) files.add(path);
  }
  return [...files];
}

export function createModelWorkerFromEnv(
  env: ModelEnv,
  client: ModelHttpClient = createFetchClient(),
): WorkerPort {
  return {
    async propose(req) {
      const missing = missingModelEnvKeys(env);
      if (missing.length > 0) {
        return fail("unavailable", `缺少模型配置环境变量: ${missing.join(", ")}`);
      }

      const baseUrl = env[MODEL_ENV.baseUrl]!.trim().replace(/\/+$/, "");
      const apiKey = env[MODEL_ENV.apiKey]!.trim();
      const model = env[MODEL_ENV.model]!.trim();

      const userPrompt = buildUserPrompt(req, await readTargetFiles(req));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      let response: ModelHttpResponse;
      try {
        response = await client.post({
          url: `${baseUrl}/chat/completions`,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              { role: "system", content: SYSTEM_PROMPT },
              { role: "user", content: userPrompt },
            ],
          }),
          signal: controller.signal,
        });
      } catch (error) {
        const message = controller.signal.aborted
          ? "模型请求超时"
          : error instanceof Error
            ? error.message
            : String(error);
        return fail("unavailable", `模型请求失败: ${message}`);
      } finally {
        clearTimeout(timer);
      }

      if (response.status < 200 || response.status >= 300) {
        return fail("unavailable", `模型服务返回 HTTP ${response.status}`);
      }

      const content = extractContent(response.body);
      if (content === null) {
        return fail("invalid_output", "模型响应缺少 choices[0].message.content");
      }

      const text = content.trim();
      const blocked = /^BLOCKED\s*:\s*([\s\S]*)$/i.exec(text);
      if (blocked !== null) {
        return {
          ok: true,
          value: {
            kind: "blocked",
            reason: blocked[1]!.trim() || "模型声明没有把握",
          },
        };
      }

      const diff = extractDiff(text);
      if (diff === null) {
        return fail("invalid_output", "模型输出不是 unified diff");
      }
      const changedFiles = parseChangedFiles(diff);
      if (changedFiles.length === 0) {
        return fail("invalid_output", "模型输出的 diff 未包含可修改的目标文件");
      }

      return { ok: true, value: { kind: "patch", diff, changedFiles } };
    },
  };
}
