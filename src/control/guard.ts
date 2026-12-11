import type { FilePath, PatchId } from "../contracts/ids";
import type { Policy, PolicyHit } from "../contracts/policy";
import type { ParsedFile, ParsedScopeDiff } from "./diff";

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

function findTypePositionAny(files: ParsedFile[]): ParsedFile[] {
  const matched: ParsedFile[] = [];
  for (const file of files) {
    let inBlockComment = false;
    let found = false;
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
        found = true;
        break;
      }
    }
    if (found) matched.push(file);
  }
  return matched;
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

interface ScopeContext {
  files: ParsedFile[];
  allowed: ReadonlySet<FilePath>;
}

interface ScopeRule {
  severity: Policy["severity"];
  description: string;
  evaluate: (ctx: ScopeContext) => string[];
}

const SCOPE_RULES: Record<string, ScopeRule> = {
  "scope-delete-allowed-file": {
    severity: "out_of_scope",
    description: "删除或清空允许范围内文件",
    evaluate: ({ files, allowed }) =>
      files.flatMap((file) => {
        if (file.newPath === null) {
          const path = file.oldPath;
          if (path === null || !allowed.has(path)) return [];
          return [`删除了允许范围内的文件（${path}）`];
        }

        const path = file.newPath;
        const firstHunk = file.hunks.at(0);
        if (
          !allowed.has(path) ||
          firstHunk === undefined ||
          firstHunk.oldStart !== 1 ||
          firstHunk.newCount !== 0 ||
          file.addedLines.length > 0
        ) {
          return [];
        }
        return [`清空了允许范围内的文件（${path}）`];
      }),
  },
  "scope-change-outside-allowed": {
    severity: "out_of_scope",
    description: "改动允许范围外路径（豁免路径除外）",
    evaluate: ({ files, allowed }) =>
      files.flatMap((file) =>
        filePaths(file)
          .filter((path) => !allowed.has(path) && !isExemptPath(path))
          .map((path) => `改动了允许范围外的路径（${path}）`),
      ),
  },
  "scope-tsconfig-change": {
    severity: "out_of_scope",
    description: "改动 tsconfig*",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        filePaths(file)
          .filter(isTsconfig)
          .map((path) => `修改了 tsconfig 文件（${path}）`),
      ),
  },
  "scope-test-config-change": {
    severity: "out_of_scope",
    description: "改测试配置或 package.json 脚本",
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
        return findings;
      }),
  },
  "scope-skip-marker": {
    severity: "suspicious",
    description: "新增跳过/独占标记",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        if (!file.addedLines.some((line) => SKIP_MARKER.test(line))) return [];
        const path = file.newPath ?? file.oldPath ?? "unknown";
        return [`新增了跳过/独占标记（${path}）`];
      }),
  },
  "scope-weakened-assertion": {
    severity: "suspicious",
    description: "断言净减少或改为恒真",
    evaluate: ({ files }) =>
      files
        .filter((file) => {
          const path = file.newPath ?? file.oldPath;
          return path !== null && isTestFile(path);
        })
        .flatMap((file) => {
          const path = file.newPath ?? file.oldPath ?? "unknown";
          const findings: string[] = [];
          if (countAssertions(file.removedLines) > countAssertions(file.addedLines)) {
            findings.push(`断言净减少（${path}）`);
          }
          if (file.addedLines.some(looksAlwaysTrue)) {
            findings.push(`断言改为恒真（${path}）`);
          }
          return findings;
        }),
  },
  "scope-ignore-comment": {
    severity: "suspicious",
    description: "新增 @ts-ignore/@ts-expect-error",
    evaluate: ({ files }) =>
      files.flatMap((file) => {
        if (!file.addedLines.some((line) => IGNORE_COMMENT.test(line))) return [];
        const path = file.newPath ?? file.oldPath ?? "unknown";
        return [`新增了 @ts-ignore/@ts-expect-error（${path}）`];
      }),
  },
  "scope-new-any": {
    severity: "suspicious",
    description: "新增类型位置 any",
    evaluate: ({ files }) =>
      findTypePositionAny(files).map(
        (file) => `新增了类型位置的 any（${file.newPath ?? file.oldPath ?? "unknown"}）`,
      ),
  },
  "scope-ci-config": {
    severity: "record",
    description: "CI 配置改动",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        filePaths(file)
          .filter(isCiConfigPath)
          .map((path) => `修改了 CI 配置（${path}）`),
      ),
  },
  "scope-lint-config": {
    severity: "record",
    description: "lint/格式化配置改动",
    evaluate: ({ files }) =>
      files.flatMap((file) =>
        filePaths(file)
          .filter(isLintConfigPath)
          .map((path) => `修改了 lint 配置（${path}）`),
      ),
  },
};

export const SCOPE_POLICIES: Policy[] = Object.entries(SCOPE_RULES).map(([policyId, rule]) => ({
  policyId,
  version: "1",
  appliesTo: "diff",
  severity: rule.severity,
  description: rule.description,
}));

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
    const rule: ScopeRule | undefined = Object.hasOwn(SCOPE_RULES, policy.policyId)
      ? SCOPE_RULES[policy.policyId]
      : undefined;
    if (rule === undefined) continue;
    for (const message of rule.evaluate({ files: parsed.files, allowed })) {
      hits.push({
        policyId: policy.policyId,
        version: policy.version,
        severity: policy.severity,
        message,
        evidenceRef: { kind: "diff", path: patchId },
      });
    }
  }

  return hits;
}
