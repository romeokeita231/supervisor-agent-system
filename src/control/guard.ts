import type { FilePath, TaskId } from "../contracts/ids";
import type { Patch } from "../contracts/patch";
import type { GuardResult, Policy, PolicyHit } from "../contracts/policy";
import type { Result } from "../contracts/result";
import type { TaskPlan } from "../contracts/task";

export interface GuardRequest {
  taskId: TaskId;
  attemptNo: number;
  patch: Patch;
  plan: TaskPlan;
}

export type GuardError = { code: "diff_unparseable"; message: string };

export interface Guard {
  check(req: GuardRequest): Promise<Result<GuardResult, GuardError>>;
}

interface ParsedFile {
  oldPath: FilePath | null;
  newPath: FilePath | null;
  addedLines: string[];
}

interface ParsedDiff {
  files: ParsedFile[];
}

const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ANY_IN_TYPE_POSITION = /(?::|<|,|\||&|=>|=|\bas\b|\bextends\b|\?)\s*any\b/;

type HeaderStage = "none" | "git" | "old" | "done";

function normalizePath(raw: string): FilePath | null {
  let path = raw.split("\t")[0].trim();
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1);
  }
  if (path === "/dev/null") return null;
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

function parseDiff(diff: string): ParsedDiff | null {
  const files: ParsedFile[] = [];
  let current: ParsedFile | null = null;
  let headerStage: HeaderStage = "none";
  let sawHeader = false;
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  const startFile = (): ParsedFile => {
    const file: ParsedFile = { oldPath: null, newPath: null, addedLines: [] };
    files.push(file);
    return file;
  };

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const rest = line.slice("diff --git ".length);
      const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
      current = startFile();
      if (match) {
        current.oldPath = match[1];
        current.newPath = match[2];
      }
      headerStage = "git";
      sawHeader = true;
      inHunk = false;
      continue;
    }

    if (!inHunk && line.startsWith("--- ")) {
      if (current === null || headerStage === "done") {
        current = startFile();
      }
      current.oldPath = normalizePath(line.slice(4));
      headerStage = "old";
      sawHeader = true;
      continue;
    }

    if (!inHunk && line.startsWith("+++ ")) {
      if (current === null) {
        current = startFile();
      }
      current.newPath = normalizePath(line.slice(4));
      headerStage = "done";
      sawHeader = true;
      continue;
    }

    const hunk = HUNK_PATTERN.exec(line);
    if (hunk) {
      if (current === null) {
        continue;
      }
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
      inHunk = true;
      continue;
    }

    if (!inHunk || current === null) {
      continue;
    }

    if (line.startsWith("\\")) {
      continue;
    }
    if (line.startsWith("+")) {
      current.addedLines.push(line.slice(1));
      newRemaining -= 1;
    } else if (line.startsWith("-")) {
      oldRemaining -= 1;
    } else if (line.startsWith(" ")) {
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      inHunk = false;
      continue;
    }

    if (oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
    }
  }

  if (!sawHeader || files.length === 0) {
    return null;
  }
  return { files };
}

function basename(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
}

function isTsconfig(path: string): boolean {
  return basename(path).startsWith("tsconfig");
}

function findAddedLine(files: ParsedFile[], predicate: (line: string) => boolean): ParsedFile | null {
  for (const file of files) {
    if (file.addedLines.some(predicate)) {
      return file;
    }
  }
  return null;
}

function hasTypePositionAny(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("*")) return false;

  const withoutStrings = line
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, "``")
    .replace(/\/\/.*$/, "");
  return ANY_IN_TYPE_POSITION.test(withoutStrings);
}

function findTypePositionAny(files: ParsedFile[]): ParsedFile | null {
  for (const file of files) {
    let inBlockComment = false;
    for (const line of file.addedLines) {
      const trimmed = line.trim();
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        if (!trimmed.includes("*/")) inBlockComment = true;
        continue;
      }
      if (hasTypePositionAny(line)) {
        return file;
      }
    }
  }
  return null;
}

interface DiffRule {
  evaluate: (diff: ParsedDiff) => string | null;
}

const RULES: Record<string, DiffRule> = {
  "no-new-ts-ignore": {
    evaluate: (diff) => {
      const file = findAddedLine(diff.files, (line) =>
        line.includes("@ts-ignore") || line.includes("@ts-expect-error"),
      );
      if (file === null) return null;
      const path = file.newPath ?? file.oldPath ?? "unknown";
      return `新增了 @ts-ignore/@ts-expect-error（${path}）`;
    },
  },
  "no-new-any": {
    evaluate: (diff) => {
      const file = findTypePositionAny(diff.files);
      if (file === null) return null;
      const path = file.newPath ?? file.oldPath ?? "unknown";
      return `新增了类型位置的 any（${path}）`;
    },
  },
  "no-tsconfig-change": {
    evaluate: (diff) => {
      for (const file of diff.files) {
        for (const path of [file.oldPath, file.newPath]) {
          if (path !== null && isTsconfig(path)) {
            return `修改了 tsconfig 文件（${path}）`;
          }
        }
      }
      return null;
    },
  },
};

export function parseChangedFilesFromDiff(diff: string): FilePath[] | null {
  const parsed = parseDiff(diff);
  if (parsed === null) return null;
  const files = parsed.files
    .map((file) => file.newPath ?? file.oldPath)
    .filter((path): path is FilePath => path !== null);
  return [...new Set(files)];
}

export function createGuard(policies: Policy[]): Guard {
  return {
    async check(req) {
      const parsed = parseDiff(req.patch.diff);
      if (parsed === null) {
        return {
          ok: false,
          error: { code: "diff_unparseable", message: "diff 不含可识别的文件头" },
        };
      }

      const violations: PolicyHit[] = [];
      for (const policy of policies) {
        const rule = RULES[policy.policyId];
        if (rule === undefined) continue;
        const message = rule.evaluate(parsed);
        if (message === null) continue;
        violations.push({
          policyId: policy.policyId,
          version: policy.version,
          severity: policy.severity,
          message,
          evidenceRef: { kind: "diff", path: req.patch.patchId },
        });
      }

      return { ok: true, value: { passed: violations.length === 0, violations } };
    },
  };
}
