import type { CommandRunner } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { CommitLookupInput, RepoCommitError } from "./deps";

export const ACCEPT_PATCH_SUBJECT_PREFIX = "supervisor: accept patch ";

export function parseAcceptCommits(stdout: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf("\t");
    if (separator < 0) continue;
    const commit = line.slice(0, separator).trim();
    const subject = line.slice(separator + 1);
    if (subject.startsWith(ACCEPT_PATCH_SUBJECT_PREFIX)) {
      found.set(subject.slice(ACCEPT_PATCH_SUBJECT_PREFIX.length), commit);
    }
  }
  return found;
}

export function createRepoCommit(
  runner: CommandRunner,
  cwd: string,
): () => Promise<Result<string, RepoCommitError>> {
  return async () => {
    const result = await runner.run({ command: "git", args: ["rev-parse", "HEAD"], cwd });
    if (!result.ok) {
      return { ok: false, error: { message: result.error.message } };
    }
    if (result.value.exitCode !== 0) {
      return {
        ok: false,
        error: {
          message: result.value.stderr.trim() || `git rev-parse 退出码 ${result.value.exitCode}`,
        },
      };
    }
    return { ok: true, value: result.value.stdout.trim() };
  };
}

export function createCommitLookup(
  runner: CommandRunner,
): (input: CommitLookupInput) => Promise<Result<Map<string, string>, RepoCommitError>> {
  return async ({ cloneRoot, runId, patchIds }) => {
    const result = await runner.run({
      command: "git",
      args: ["log", "--format=%H%x09%s", `supervisor/${runId}`],
      cwd: cloneRoot,
    });
    if (!result.ok) {
      return { ok: false, error: { message: result.error.message } };
    }
    if (result.value.exitCode !== 0) {
      return {
        ok: false,
        error: {
          message: result.value.stderr.trim() || `git log 退出码 ${result.value.exitCode}`,
        },
      };
    }
    const found = parseAcceptCommits(result.value.stdout);
    const missing = patchIds.filter((patchId) => !found.has(patchId));
    if (missing.length > 0) {
      return {
        ok: false,
        error: { message: `提交反查失败，缺少补丁 ${missing.join(", ")} 的接受提交` },
      };
    }
    return { ok: true, value: found };
  };
}
