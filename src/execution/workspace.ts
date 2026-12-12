import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AcceptedPatch, ArtifactRef, Patch } from "../contracts/patch";
import type { WorkspaceError, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";

interface GitOutput {
  stdout: string;
  stderr: string;
}

interface WorktreeRecord {
  repoRoot: string;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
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

async function canonicalPath(path: string): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function samePath(left: string, right: string): Promise<boolean> {
  const leftPath = await canonicalPath(left);
  const rightPath = await canonicalPath(right);
  return process.platform === "win32"
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listWorktrees(repoRoot: string): Promise<Result<WorktreeEntry[], string>> {
  const listed = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) {
    return { ok: false, error: listed.error };
  }

  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of listed.value.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current !== null) {
        entries.push(current);
      }
      current = { path: line.slice("worktree ".length).trim(), branch: null };
    } else if (current !== null && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    }
  }
  if (current !== null) {
    entries.push(current);
  }
  return { ok: true, value: entries };
}

async function isRegistered(entries: WorktreeEntry[], path: string): Promise<boolean> {
  for (const entry of entries) {
    if (await samePath(entry.path, path)) {
      return true;
    }
  }
  return false;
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
      const branchRef = `refs/heads/${branch}`;
      const repoRoot = resolve(input.repoRoot);

      const base = await runGit(input.repoRoot, [
        "rev-parse",
        "--verify",
        `${input.baseRef}^{commit}`,
      ]);
      if (!base.ok) {
        return fail("open_failed", `无法解析基线 ${input.baseRef}: ${base.error}`);
      }
      const baseCommit = base.value.stdout.trim();

      const listed = await listWorktrees(input.repoRoot);
      if (!listed.ok) {
        return fail("open_failed", `无法列出工作区: ${listed.error}`);
      }

      const existing = listed.value.find((entry) => entry.branch === branchRef);
      if (existing !== undefined && (await pathExists(existing.path))) {
        const worktreeRoot = await canonicalPath(existing.path);
        records.set(recordKey(worktreeRoot), { repoRoot });
        return { ok: true, value: { worktreeRoot, branch } };
      }
      if (existing !== undefined) {
        const pruned = await runGit(input.repoRoot, ["worktree", "prune"]);
        if (!pruned.ok) {
          return fail("open_failed", pruned.error);
        }
      }

      let worktreeRoot: string;
      try {
        const created = await mkdtemp(
          join(tmpdir(), `supervisor-${sanitizeRunId(input.runId)}-`),
        );
        worktreeRoot = await canonicalPath(created);
      } catch (error) {
        return fail(
          "open_failed",
          `无法创建临时目录: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const branchExists = await runGit(input.repoRoot, ["rev-parse", "--verify", branchRef]);
      const args = branchExists.ok
        ? ["worktree", "add", worktreeRoot, branch]
        : ["worktree", "add", "-b", branch, worktreeRoot, baseCommit];
      const added = await runGit(input.repoRoot, args);
      if (!added.ok) {
        await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
        await runGit(input.repoRoot, ["worktree", "prune"]);
        return fail("open_failed", added.error);
      }

      records.set(recordKey(worktreeRoot), { repoRoot });
      return { ok: true, value: { worktreeRoot, branch } };
    },

    async resetToAccepted(handle) {
      if (!records.has(recordKey(handle.worktreeRoot))) {
        return fail("reset_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }

      const reset = await runGit(handle.worktreeRoot, ["reset", "--hard", "HEAD"]);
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
        const alreadyApplied = await runGit(handle.worktreeRoot, [
          "apply",
          "--reverse",
          "--check",
          patchFile.file,
        ]);
        if (alreadyApplied.ok) {
          return { ok: true, value: undefined };
        }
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
      if (!records.has(recordKey(handle.worktreeRoot))) {
        return fail("accept_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }

      const status = await runGit(handle.worktreeRoot, ["status", "--porcelain"]);
      if (!status.ok) {
        return fail("accept_failed", status.error);
      }
      if (status.value.stdout.trim() === "") {
        const lastCommit = await runGit(handle.worktreeRoot, ["log", "-1", "--format=%s"]);
        if (!lastCommit.ok) {
          return fail("accept_failed", lastCommit.error);
        }
        if (lastCommit.value.stdout.trim() === `supervisor: accept patch ${patch.patchId}`) {
          const head = await runGit(handle.worktreeRoot, ["rev-parse", "HEAD"]);
          if (!head.ok) {
            return fail("accept_failed", head.error);
          }
          return { ok: true, value: { patchId: patch.patchId, commit: head.value.stdout.trim() } };
        }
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

      return { ok: true, value: { patchId: patch.patchId, commit: head.value.stdout.trim() } };
    },

    async produce(handle): Promise<Result<ArtifactRef, WorkspaceError>> {
      if (!records.has(recordKey(handle.worktreeRoot))) {
        return fail("produce_failed", `未打开的工作区: ${handle.worktreeRoot}`);
      }
      return { ok: true, value: { kind: "branch", ref: handle.branch } };
    },

    async close(handle) {
      const key = recordKey(handle.worktreeRoot);
      const record = records.get(key);
      const repoRoot = record?.repoRoot ?? key;
      records.delete(key);

      if (record === undefined && !(await pathExists(handle.worktreeRoot))) {
        return { ok: true, value: undefined };
      }

      const listed = await listWorktrees(repoRoot);
      if (!listed.ok) {
        return fail("close_failed", listed.error);
      }
      const registered = await isRegistered(listed.value, handle.worktreeRoot);
      if (registered) {
        const removed = await runGit(repoRoot, [
          "worktree",
          "remove",
          "--force",
          handle.worktreeRoot,
        ]);
        if (!removed.ok && (await pathExists(handle.worktreeRoot))) {
          return fail("close_failed", removed.error);
        }
      }

      const pruned = await runGit(repoRoot, ["worktree", "prune"]);
      if (!pruned.ok) {
        return fail("close_failed", pruned.error);
      }
      return { ok: true, value: undefined };
    },
  };
}
