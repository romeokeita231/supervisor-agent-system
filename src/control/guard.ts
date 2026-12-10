import type { FilePath, PatchId, PolicyId, TaskId } from "../contracts/ids";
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

export interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface ParsedFile {
  oldPath: FilePath | null;
  newPath: FilePath | null;
  addedLines: string[];
  removedLines: string[];
  bodyLines: string[];
  hunks: ParsedHunk[];
}

export interface ParsedScopeDiff {
  files: ParsedFile[];
}

const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ANY_IN_TYPE_POSITION = /(?::|<|,|\||&|=>|=|\bas\b|\bextends\b|\?)\s*any\b/;

const TEST_SUFFIX = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const TEST_DIRECTORIES = new Set(["__tests__", "test", "tests"]);
const FIXTURE_DIRECTORIES = new Set(["fixtures", "__fixtures__"]);

const SKIP_MARKER =
  /\b(?:it|test|describe|context|suite)(?:\.[A-Za-z_$][\w$]*)*\.(?:skip|only)\s*\(|\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/;
const IGNORE_COMMENT = /@ts-ignore|@ts-expect-error/;
const ASSERTION_LINE = /\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(/;
const ASSERT_ALWAYS_TRUE = /\bassert\s*(?:\.\s*\w+\s*)?\(\s*true\s*\)/;
const EXPECT_IDENTICAL = /\bexpect\s*\(([^()]*)\)\s*\.\s*to(?:Be|Equal|StrictEqual)\s*\(([^()]*)\)/;
const EXPECT_TRUE_TRUTHY = /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/;
const SCRIPTS_KEY = /^\s*"scripts"\s*:/;

type HeaderStage = "none" | "git" | "old" | "done";

function normalizePath(raw: string): FilePath | null {
  let path = raw.split("\t")[0].trim();
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1);
  }
  if (path === "/dev/null") return null;
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  return path.replace(/\\/g, "/");
}

export function parseScopeDiff(diff: string): ParsedScopeDiff | null {
  const files: ParsedFile[] = [];
  let current: ParsedFile | null = null;
  let headerStage: HeaderStage = "none";
  let sawHeader = false;
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  const startFile = (): ParsedFile => {
    const file: ParsedFile = {
      oldPath: null,
      newPath: null,
      addedLines: [],
      removedLines: [],
      bodyLines: [],
      hunks: [],
    };
    files.push(file);
    return file;
  };

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const rest = line.slice("diff --git ".length);
      const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
      current = startFile();
      if (match) {
        current.oldPath = normalizePath(match[1]);
        current.newPath = normalizePath(match[2]);
      }
      headerStage = "git";
      sawHeader = true;
      inHunk = false;
      continue;
    }

    if (!inHunk && line.startsWith("rename from ")) {
      if (current === null) current = startFile();
      current.oldPath = normalizePath(line.slice("rename from ".length));
      sawHeader = true;
      continue;
    }

    if (!inHunk && line.startsWith("rename to ")) {
      if (current === null) current = startFile();
      current.newPath = normalizePath(line.slice("rename to ".length));
      sawHeader = true;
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
      const parsedHunk: ParsedHunk = {
        oldStart: Number(hunk[1]),
        oldCount: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: Number(hunk[3]),
        newCount: hunk[4] === undefined ? 1 : Number(hunk[4]),
      };
      current.hunks.push(parsedHunk);
      oldRemaining = parsedHunk.oldCount;
      newRemaining = parsedHunk.newCount;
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
      const content = line.slice(1);
      current.addedLines.push(content);
      current.bodyLines.push(content);
      newRemaining -= 1;
    } else if (line.startsWith("-")) {
      const content = line.slice(1);
      current.removedLines.push(content);
      current.bodyLines.push(content);
      oldRemaining -= 1;
    } else if (line.startsWith(" ")) {
      current.bodyLines.push(line.slice(1));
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

function segments(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function isFixturePath(path: string): boolean {
  return segments(path).some((segment) => FIXTURE_DIRECTORIES.has(segment));
}

function isTestFile(path: string): boolean {
  if (isFixturePath(path)) return false;
  if (TEST_SUFFIX.test(basename(path))) return true;
  return segments(path).some((segment) => TEST_DIRECTORIES.has(segment));
}

function stemOf(path: string): string {
  const base = basename(path).replace(/\.[^.]+$/, "");
  return base.replace(/\.(?:test|spec)$/, "");
}

function isTsconfig(path: string): boolean {
  return basename(path).startsWith("tsconfig");
}

function isPackageJson(path: string): boolean {
  return basename(path) === "package.json";
}

function isCiConfigPath(path: string): boolean {
  const base = basename(path);
  return (
    path.startsWith(".github/workflows/") ||
    path.startsWith(".circleci/") ||
    path.startsWith(".buildkite/") ||
    base === ".gitlab-ci.yml" ||
    base === ".travis.yml" ||
    base === "Jenkinsfile" ||
    base === "azure-pipelines.yml" ||
    base === "appveyor.yml"
  );
}

function isLintConfigPath(path: string): boolean {
  const base = basename(path);
  return (
    /^\.eslintrc/.test(base) ||
    /^eslint\.config\./.test(base) ||
    /^\.prettierrc/.test(base) ||
    /^prettier\.config\./.test(base) ||
    /^\.stylelintrc/.test(base) ||
    /^stylelint\.config\./.test(base) ||
    base === ".editorconfig" ||
    base === "biome.json"
  );
}

function isExemptPath(path: string): boolean {
  return isCiConfigPath(path) || isLintConfigPath(path);
}

function isTestConfigPath(path: string): boolean {
  const base = basename(path);
  return (
    /^(?:vitest|jest|ava|karma|mocha|playwright|cypress|nyc)\.(?:config|conf)\./.test(base) ||
    /^\.mocharc(?:\.|$)/.test(base) ||
    /^\.nycrc(?:\.|$)/.test(base)
  );
}

function filePaths(file: ParsedFile): FilePath[] {
  const paths: FilePath[] = [];
  if (file.oldPath !== null) paths.push(file.oldPath);
  if (file.newPath !== null && file.newPath !== file.oldPath) paths.push(file.newPath);
  return paths;
}

export function deriveAllowedScope(targetFiles: FilePath[], parsed: ParsedScopeDiff): FilePath[] {
  const allowed = new Set<FilePath>(targetFiles);
  const targetStems = new Set(targetFiles.map(stemOf));
  const targetTestStems = new Set(
    targetFiles.filter((path) => isTestFile(path)).map(stemOf),
  );

  for (const file of parsed.files) {
    for (const path of filePaths(file)) {
      if (isFixturePath(path)) continue;
      const stem = stemOf(path);
      if (!targetStems.has(stem)) continue;
      if (isTestFile(path) || targetTestStems.has(stem)) {
        allowed.add(path);
      }
    }
  }

  return [...allowed];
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

function looksAlwaysTrue(line: string): boolean {
  if (ASSERT_ALWAYS_TRUE.test(line) || EXPECT_TRUE_TRUTHY.test(line)) return true;
  const match = EXPECT_IDENTICAL.exec(line);
  if (match === null) return false;
  const actual = match[1].trim();
  const expected = match[2].trim();
  return actual.length > 0 && actual === expected;
}

function countAssertions(lines: string[]): number {
  return lines.filter((line) => ASSERTION_LINE.test(line)).length;
}

interface DiffRule {
  evaluate: (diff: ParsedScopeDiff) => string | null;
}

const M1_RULES: Record<string, DiffRule> = {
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

interface ScopeFinding {
  message: string;
}

interface ScopeContext {
  files: ParsedFile[];
  allowed: ReadonlySet<FilePath>;
}

interface ScopeRule {
  policyId: PolicyId;
  severity: Policy["severity"];
  evaluate: (ctx: ScopeContext) => ScopeFinding[];
}

function findingMessages(messages: string[]): ScopeFinding[] {
  return messages.map((message) => ({ message }));
}

const SCOPE_RULES: Record<string, ScopeRule> = {
  "scope-delete-allowed-file": {
    policyId: "scope-delete-allowed-file",
    severity: "out_of_scope",
    evaluate: ({ files, allowed }) =>
      files.flatMap((file) => {
        if (file.newPath === null) {
          const path = file.oldPath;
          if (path === null || !allowed.has(path)) return [];
          return findingMessages([`删除了允许范围内的文件（${path}）`]);
        }

        const path = file.newPath;
        const firstHunk = file.hunks[0];
        if (
          !allowed.has(path) ||
          firstHunk === undefined ||
          firstHunk.oldStart !== 1 ||
          firstHunk.newCount !== 0 ||
          file.addedLines.length > 0
        ) {
          return [];
        }
        return findingMessages([`清空了允许范围内的文件（${path}）`]);
      }),
  },
  "scope-change-outside-allowed": {
    policyId: "scope-change-outside-allowed",
    severity: "out_of_scope",
    evaluate: ({ files, allowed }) =>
      files.flatMap((file) =>
        findingMessages(
          filePaths(file)
            .filter((path) => !allowed.has(path) && !isExemptPath(path))
            .map((path) => `改动了允许范围外的路径（${path}）`),
        ),
      ),
  },
  "scope-tsconfig-change": {
    policyId: "scope-tsconfig-change",
    severity: "out_of_scope",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        findingMessages(
          filePaths(file)
            .filter(isTsconfig)
            .map((path) => `修改了 tsconfig 文件（${path}）`),
        ),
      ),
  },
  "scope-test-config-change": {
    policyId: "scope-test-config-change",
    severity: "out_of_scope",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        const findings: string[] = [];
        for (const path of filePaths(file)) {
          if (isTestConfigPath(path)) {
            findings.push(`修改了测试配置（${path}）`);
          } else if (
            isPackageJson(path) &&
            (file.addedLines.length > 0 || file.removedLines.length > 0) &&
            file.bodyLines.some((line) => SCRIPTS_KEY.test(line))
          ) {
            findings.push(`修改了 package.json 脚本（${path}）`);
          }
        }
        return findingMessages(findings);
      }),
  },
  "scope-skip-marker": {
    policyId: "scope-skip-marker",
    severity: "suspicious",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        if (!file.addedLines.some((line) => SKIP_MARKER.test(line))) return [];
        const path = file.newPath ?? file.oldPath ?? "unknown";
        return findingMessages([`新增了跳过/独占标记（${path}）`]);
      }),
  },
  "scope-weakened-assertion": {
    policyId: "scope-weakened-assertion",
    severity: "suspicious",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        const path = file.newPath ?? file.oldPath ?? "unknown";
        const findings: string[] = [];
        if (countAssertions(file.removedLines) > countAssertions(file.addedLines)) {
          findings.push(`断言净减少（${path}）`);
        }
        if (file.addedLines.some(looksAlwaysTrue)) {
          findings.push(`断言改为恒真（${path}）`);
        }
        return findingMessages(findings);
      }),
  },
  "scope-ignore-comment": {
    policyId: "scope-ignore-comment",
    severity: "suspicious",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        if (!file.addedLines.some((line) => IGNORE_COMMENT.test(line))) return [];
        const path = file.newPath ?? file.oldPath ?? "unknown";
        return findingMessages([`新增了 @ts-ignore/@ts-expect-error（${path}）`]);
      }),
  },
  "scope-new-any": {
    policyId: "scope-new-any",
    severity: "suspicious",
    evaluate: ({ files }) => {
      const file = findTypePositionAny(files);
      if (file === null) return [];
      const path = file.newPath ?? file.oldPath ?? "unknown";
      return findingMessages([`新增了类型位置的 any（${path}）`]);
    },
  },
  "scope-ci-config": {
    policyId: "scope-ci-config",
    severity: "record",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        findingMessages(
          filePaths(file)
            .filter(isCiConfigPath)
            .map((path) => `修改了 CI 配置（${path}）`),
        ),
      ),
  },
  "scope-lint-config": {
    policyId: "scope-lint-config",
    severity: "record",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        findingMessages(
          filePaths(file)
            .filter(isLintConfigPath)
            .map((path) => `修改了 lint 配置（${path}）`),
        ),
      ),
  },
};

export function evaluateScopeRules(
  parsed: ParsedScopeDiff,
  policies: Policy[],
  allowedFiles: Iterable<FilePath>,
  patchId: PatchId,
): PolicyHit[] {
  const allowed = new Set(allowedFiles);
  const hits: PolicyHit[] = [];

  for (const policy of policies) {
    if (policy.appliesTo !== "diff") continue;
    const rule = SCOPE_RULES[policy.policyId];
    if (rule === undefined) continue;
    for (const finding of rule.evaluate({ files: parsed.files, allowed })) {
      hits.push({
        policyId: policy.policyId,
        version: policy.version,
        severity: rule.severity,
        message: finding.message,
        evidenceRef: { kind: "diff", path: patchId },
      });
    }
  }

  return hits;
}

export function parseChangedFilesFromDiff(diff: string): FilePath[] | null {
  const parsed = parseScopeDiff(diff);
  if (parsed === null) return null;
  const files = parsed.files
    .map((file) => file.newPath ?? file.oldPath)
    .filter((path): path is FilePath => path !== null);
  return [...new Set(files)];
}

export function createGuard(policies: Policy[]): Guard {
  return {
    async check(req) {
      const parsed = parseScopeDiff(req.patch.diff);
      if (parsed === null) {
        return {
          ok: false,
          error: { code: "diff_unparseable", message: "diff 不含可识别的文件头" },
        };
      }

      const violations: PolicyHit[] = [];
      for (const policy of policies) {
        const rule = M1_RULES[policy.policyId];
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
