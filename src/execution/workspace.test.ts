import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Patch } from "../contracts/patch";
import type { WorkspaceHandle, WorkspacePort } from "../contracts/ports";
import { createGitWorkspace } from "./workspace";

const TIMEOUT_MS = 30_000;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolvePromise(stdout);
    });
  });
}

function readText(path: string): Promise<string> {
  return readFile(path, "utf8").then((text) => text.replace(/\r\n/g, "\n"));
}

function makePatch(diff: string, taskId: string): Patch {
  return {
    patchId: `sha256:${createHash("sha256").update(diff).digest("hex")}`,
    taskId,
    attemptNo: 1,
    diff,
    changedFiles: [taskId],
  };
}

const PATCH_A = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1 @@",
  "-alpha",
  "+alpha changed",
  "",
].join("\n");

const PATCH_B = [
  "diff --git a/b.txt b/b.txt",
  "--- a/b.txt",
  "+++ b/b.txt",
  "@@ -1 +1 @@",
  "-beta v2",
  "+beta patched",
  "",
].join("\n");

const INVALID_PATCH = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1 @@",
  "-content that does not exist",
  "+replacement",
  "",
].join("\n");

async function createRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "workspace-repo-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Workspace Test"]);
  await git(root, ["config", "user.email", "workspace-test@example.com"]);
  await writeFile(join(root, "a.txt"), "alpha\n", "utf8");
  await writeFile(join(root, "b.txt"), "beta\n", "utf8");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", "initial"]);
  await writeFile(join(root, "b.txt"), "beta v2\n", "utf8");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", "second"]);
  return root;
}

async function openWorkspace(
  workspace: WorkspacePort,
  repoRoot: string,
  runId: string,
): Promise<WorkspaceHandle> {
  const opened = await workspace.open({ runId, repoRoot, baseRef: "HEAD" });
  if (!opened.ok) throw new Error(`open failed: ${opened.error.message}`);
  return opened.value;
}

function countWorktrees(porcelain: string): number {
  return porcelain.split(/\r?\n/).filter((line) => line.startsWith("worktree ")).length;
}

async function branchCount(repoRoot: string, branch: string): Promise<number> {
  const listed = await git(repoRoot, ["branch", "--list", branch]);
  return listed.split(/\r?\n/).filter((line) => line.trim() !== "").length;
}

const repos: string[] = [];
const handles: WorkspaceHandle[] = [];
const workspaces: WorkspacePort[] = [];

function track(workspace: WorkspacePort, handle: WorkspaceHandle): WorkspaceHandle {
  workspaces.push(workspace);
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (let index = 0; index < handles.length; index += 1) {
    await workspaces[index].close(handles[index]);
  }
  handles.length = 0;
  workspaces.length = 0;
  for (const repo of repos) {
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  repos.length = 0;
});

describe("createGitWorkspace", () => {
  it(
    "应用补丁后主仓库保持干净，改动只落在 worktree",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-apply"));

      const applied = await workspace.applyPatch(handle, makePatch(PATCH_A, "a.txt"));
      expect(applied.ok).toBe(true);

      expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
      expect(await readText(join(repo, "a.txt"))).toBe("alpha\n");
      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
    },
    TIMEOUT_MS,
  );

  it(
    "归位到「基线 + 已验收」，丢弃未验收改动",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-reset"));

      const patchA = makePatch(PATCH_A, "a.txt");
      expect((await workspace.applyPatch(handle, patchA)).ok).toBe(true);
      const accepted = await workspace.acceptPatch(handle, patchA);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      expect(accepted.value.patchId).toBe(patchA.patchId);
      expect((await git(handle.worktreeRoot, ["rev-parse", "HEAD"])).trim()).toBe(
        accepted.value.commit,
      );

      expect((await workspace.applyPatch(handle, makePatch(PATCH_B, "b.txt"))).ok).toBe(true);
      expect(await readText(join(handle.worktreeRoot, "b.txt"))).toBe("beta patched\n");

      expect((await workspace.resetToAccepted(handle)).ok).toBe(true);
      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
      expect(await readText(join(handle.worktreeRoot, "b.txt"))).toBe("beta v2\n");
      expect((await git(handle.worktreeRoot, ["status", "--porcelain"])).trim()).toBe("");
      expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    },
    TIMEOUT_MS,
  );

  it(
    "没有改动时归位回到原始基线",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-baseline"));

      expect((await workspace.resetToAccepted(handle)).ok).toBe(true);
      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha\n");
      expect(await readText(join(handle.worktreeRoot, "b.txt"))).toBe("beta v2\n");
    },
    TIMEOUT_MS,
  );

  it(
    "关闭后 worktree 被清理、分支保留、主仓库干净",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = await openWorkspace(workspace, repo, "run-close");
      expect((await workspace.applyPatch(handle, makePatch(PATCH_A, "a.txt"))).ok).toBe(true);

      const closed = await workspace.close(handle);
      expect(closed.ok).toBe(true);

      await expect(stat(handle.worktreeRoot)).rejects.toThrow();
      expect((await git(repo, ["branch", "--list", "supervisor/run-close"])).trim()).toContain(
        "supervisor/run-close",
      );
      expect((await git(repo, ["worktree", "list"])).includes(handle.worktreeRoot)).toBe(false);
      expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    },
    TIMEOUT_MS,
  );

  it(
    "无效 diff 返回 apply_failed 的 Result 而不抛异常",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-invalid"));

      const applied = await workspace.applyPatch(handle, makePatch(INVALID_PATCH, "a.txt"));
      expect(applied.ok).toBe(false);
      if (applied.ok) return;
      expect(applied.error.code).toBe("apply_failed");
      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha\n");
    },
    TIMEOUT_MS,
  );

  it(
    "同一补丁连续应用两次都成功，文件内容只改一次",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-apply-twice"));
      const patch = makePatch(PATCH_A, "a.txt");

      expect((await workspace.applyPatch(handle, patch)).ok).toBe(true);
      expect((await workspace.applyPatch(handle, patch)).ok).toBe(true);

      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
    },
    TIMEOUT_MS,
  );

  it(
    "同一补丁重复验收返回同一提交，分支不新增提交",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-accept-twice"));
      const base = (await git(handle.worktreeRoot, ["rev-parse", "HEAD"])).trim();
      const patch = makePatch(PATCH_A, "a.txt");

      expect((await workspace.applyPatch(handle, patch)).ok).toBe(true);
      const first = await workspace.acceptPatch(handle, patch);
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const second = await workspace.acceptPatch(handle, patch);
      expect(second.ok).toBe(true);
      if (!second.ok) return;

      expect(second.value).toEqual(first.value);
      expect((await git(handle.worktreeRoot, ["rev-list", "--count", `${base}..HEAD`])).trim()).toBe(
        "1",
      );
    },
    TIMEOUT_MS,
  );

  it(
    "同一 runId 重复打开复用同一目录与分支",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const first = track(workspace, await openWorkspace(workspace, repo, "run-idempotent"));
      const second = track(workspace, await openWorkspace(workspace, repo, "run-idempotent"));

      expect(second.worktreeRoot).toBe(first.worktreeRoot);
      expect(second.branch).toBe("supervisor/run-idempotent");
      expect(await branchCount(repo, "supervisor/run-idempotent")).toBe(1);
      expect(countWorktrees(await git(repo, ["worktree", "list", "--porcelain"]))).toBe(2);
    },
    TIMEOUT_MS,
  );

  it(
    "关闭后新实例打开同一 runId 复用已有分支",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const first = createGitWorkspace();
      const handle = track(first, await openWorkspace(first, repo, "run-reopen"));
      const patch = makePatch(PATCH_A, "a.txt");
      expect((await first.applyPatch(handle, patch)).ok).toBe(true);
      const accepted = await first.acceptPatch(handle, patch);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      expect((await first.close(handle)).ok).toBe(true);

      const second = createGitWorkspace();
      const reopened = track(second, await openWorkspace(second, repo, "run-reopen"));

      expect(reopened.branch).toBe("supervisor/run-reopen");
      expect((await git(reopened.worktreeRoot, ["rev-parse", "HEAD"])).trim()).toBe(
        accepted.value.commit,
      );
      expect(await readText(join(reopened.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
      expect(await branchCount(repo, "supervisor/run-reopen")).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    "worktree 目录被删除后重开按分支头重建",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const first = createGitWorkspace();
      const handle = track(first, await openWorkspace(first, repo, "run-rebuild"));
      const patch = makePatch(PATCH_A, "a.txt");
      expect((await first.applyPatch(handle, patch)).ok).toBe(true);
      const accepted = await first.acceptPatch(handle, patch);
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;

      await rm(handle.worktreeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      expect(countWorktrees(await git(repo, ["worktree", "list", "--porcelain"]))).toBe(2);

      const second = createGitWorkspace();
      const reopened = track(second, await openWorkspace(second, repo, "run-rebuild"));

      expect(reopened.worktreeRoot).not.toBe(handle.worktreeRoot);
      expect((await git(reopened.worktreeRoot, ["rev-parse", "HEAD"])).trim()).toBe(
        accepted.value.commit,
      );
      expect(await readText(join(reopened.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
      expect(await branchCount(repo, "supervisor/run-rebuild")).toBe(1);
      expect(countWorktrees(await git(repo, ["worktree", "list", "--porcelain"]))).toBe(2);
    },
    TIMEOUT_MS,
  );

  it(
    "归位丢弃未提交改动与未跟踪文件",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = track(workspace, await openWorkspace(workspace, repo, "run-discard"));
      const patchA = makePatch(PATCH_A, "a.txt");
      expect((await workspace.applyPatch(handle, patchA)).ok).toBe(true);
      expect((await workspace.acceptPatch(handle, patchA)).ok).toBe(true);

      expect((await workspace.applyPatch(handle, makePatch(PATCH_B, "b.txt"))).ok).toBe(true);
      await writeFile(join(handle.worktreeRoot, "untracked.txt"), "junk\n", "utf8");

      expect((await workspace.resetToAccepted(handle)).ok).toBe(true);
      expect(await readText(join(handle.worktreeRoot, "a.txt"))).toBe("alpha changed\n");
      expect(await readText(join(handle.worktreeRoot, "b.txt"))).toBe("beta v2\n");
      expect((await git(handle.worktreeRoot, ["status", "--porcelain"])).trim()).toBe("");
      await expect(stat(join(handle.worktreeRoot, "untracked.txt"))).rejects.toThrow();
    },
    TIMEOUT_MS,
  );

  it(
    "重复 close 视为成功",
    async () => {
      const repo = await createRepo();
      repos.push(repo);
      const workspace = createGitWorkspace();
      const handle = await openWorkspace(workspace, repo, "run-close-twice");

      expect((await workspace.close(handle)).ok).toBe(true);
      expect((await workspace.close(handle)).ok).toBe(true);

      const missing = await workspace.close({
        worktreeRoot: join(repo, "no-such-worktree"),
        branch: "supervisor/run-missing",
      });
      expect(missing.ok).toBe(true);
      expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    },
    TIMEOUT_MS,
  );
});
