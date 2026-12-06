import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AcceptedPatch, ArtifactRef, Patch } from "../contracts/patch";
import type { WorkspaceError, WorkspaceHandle, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";

interface GitOutput {
  stdout: string;
  stderr: string;
}

interface WorktreeRecord {
  repoRoot: string;
  acceptedCommit: string;
}

function runGit(cwd: string, args: string[]): Promise<Result<GitOutput, string>> {
  return new Promise((settle) => {
    execFile("git", args, { cwd, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        settle({ ok: false, error: stderr.trim() || error.message });
        return;
      }
      settle({ ok: true, value: { stdout, stderr } });
    });
  });
}

function fail(code: WorkspaceError["code"], message: string): Result<never, WorkspaceError> {
  return { ok: false, error: { code, message } };
}

function sanitizeRunId(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/g, "_");
}

async function writeTempPatch(diff: string): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "supervisor-patch-"));
  try {
    const file = join(dir, "patch.diff");
    await writeFile(file, diff, "utf8");
    return { dir, file };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function createGitWorkspace(): WorkspacePort {
  const records = new Map<string, WorktreeRecord>();
  const recordKey = (worktreeRoot: string): string => resolve(worktreeRoot);

  return {
    async open(input) {
      const branch = `supervisor/${input.runId}`;
      const base = await runGit(input.repoRoot, ["rev-parse", "--verify", `${input.baseRef}^{commit}`]);
      if (!base.ok) {
        return fail("open_failed", `无法解析基线 ${input.baseRef}: ${base.error}`);
      }
      const baseCommit = base.value.stdout.trim();

      let worktreeRoot: string;
      try {
        worktreeRoot = await mkdtemp(
          join(tmpdir(), `supervisor-${sanitizeRunId(input.runId)}-`),
        );
      } catch (error) {
        return fail(
          "open_failed",
          `无法创建临时目录: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const added = await runGit(input.repoRoot, [
        "worktree",
        "add",
        "-b",
        branch,
        worktreeRoot,
        baseCommit,
      ]);
      if (!added.ok) {
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
        await runGit(input.repoRoot, ["worktree", "prune"]).catch(() => undefined);
        return fail("open_failed", added.error);
      }

      records.set(recordKey(worktreeRoot), {
        repoRoot: resolve(input.repoRoot),
        acceptedCommit: baseCommit,
      });

      return { ok: true, value: { worktreeRoot, branch } };
    },

    async resetToAccepted(handle) {
      const record = records.get(recordKey(handle.worktreeRoot));
      if (record === undefined) {
        return fail("reset_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }

      const reset = await runGit(handle.worktreeRoot, ["reset", "--hard", record.acceptedCommit]);
      if (!reset.ok) {
        return fail("reset_failed", reset.error);
      }
      const clean = await runGit(handle.worktreeRoot, ["clean", "-fd"]);
      if (!clean.ok) {
        return fail("reset_failed", clean.error);
      }
      return { ok: true, value: undefined };
    },

    async applyPatch(handle, patch: Patch) {
      let patchFile: { dir: string; file: string };
      try {
        patchFile = await writeTempPatch(patch.diff);
      } catch (error) {
        return fail(
          "apply_failed",
          `无法准备临时补丁文件: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        const applied = await runGit(handle.worktreeRoot, ["apply", patchFile.file]);
        if (!applied.ok) {
          return fail("apply_failed", applied.error);
        }
        return { ok: true, value: undefined };
      } finally {
        await rm(patchFile.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async acceptPatch(handle, patch: Patch): Promise<Result<AcceptedPatch, WorkspaceError>> {
      const record = records.get(recordKey(handle.worktreeRoot));
      if (record === undefined) {
        return fail("accept_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }

      const staged = await runGit(handle.worktreeRoot, ["add", "-A"]);
      if (!staged.ok) {
        return fail("accept_failed", staged.error);
      }
      const committed = await runGit(handle.worktreeRoot, [
        "commit",
        "--allow-empty",
        "-m",
        `supervisor: accept patch ${patch.patchId}`,
      ]);
      if (!committed.ok) {
        return fail("accept_failed", committed.error);
      }
      const head = await runGit(handle.worktreeRoot, ["rev-parse", "HEAD"]);
      if (!head.ok) {
        return fail("accept_failed", head.error);
      }

      const commit = head.value.stdout.trim();
      record.acceptedCommit = commit;
      return { ok: true, value: { patchId: patch.patchId, commit } };
    },

    async produce(handle): Promise<Result<ArtifactRef, WorkspaceError>> {
      const record = records.get(recordKey(handle.worktreeRoot));
      if (record === undefined) {
        return fail("produce_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }
      return { ok: true, value: { kind: "branch", ref: handle.branch } };
    },

    async close(handle) {
      const record = records.get(recordKey(handle.worktreeRoot));
      const repoRoot = record?.repoRoot ?? handle.worktreeRoot;

      const removed = await runGit(repoRoot, [
        "worktree",
        "remove",
        "--force",
        handle.worktreeRoot,
      ]);
      if (!removed.ok) {
        return fail("close_failed", removed.error);
      }
      const pruned = await runGit(repoRoot, ["worktree", "prune"]);
      if (!pruned.ok) {
        return fail("close_failed", pruned.error);
      }

      records.delete(recordKey(handle.worktreeRoot));
      return { ok: true, value: undefined };
    },
  };
}
