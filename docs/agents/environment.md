# Environment

Toolchain facts this repo's agents keep rediscovering. Read before running shell commands or `gh`.

## Shell

- Windows PowerShell 5.1 (`powershell.exe`), not `pwsh`. Bash syntax fails.
- `cmd /c` is blocked by the sandbox. Use PowerShell cmdlets instead.
- Verify command success with `$LASTEXITCODE`, e.g. `npm run typecheck; if ($LASTEXITCODE -eq 0) { npm test }`.

## Dependencies and worktrees

- Install once at the repo root with `npm install`; the root `node_modules` serves `src/` and test runs.
- Agent worktrees live under `.worktrees/`. Do not create junctions or symlinks for `node_modules`: `New-Item -ItemType Junction` can resolve to Trae's own module cache and leave `tsc` unfindable.
- `.worktrees/` and `.supervisor/` are git-ignored; `vitest.config.ts` excludes `.worktrees/**` so root test runs do not collect worktree copies.
- A freshly created worktree is not usable as `cwd` in the same call (`cwd does not exist`): stay at the repo root with `git -C .worktrees/<name> ...`, or set `cwd` on a later call.
- `git branch -f <branch>` fails when `<branch>` is checked out in another worktree: fast-forward it from the checkout that holds it with `git merge --ff-only <fix-branch>`.
- After that fast-forward, `git branch -d <fix-branch>` can still report "not fully merged": confirm with `git merge-base --is-ancestor <fix-branch> <branch>`, then `git branch -D`.
- Removing a worktree leaves its branch behind: follow `git worktree remove --force .worktrees/<name>` with `git branch -D <name>`, then check `git worktree list` and `git branch --list '<prefix>*'`.

## Git push

- `origin` 走 `gh-proxy.com`。直接 `git push` 会触发 Git Credential Manager 的交互式对话框，沙箱会取消它并报 `fatal: User cancelled dialog`（exit 128）。
- 改用 gh 的 token 推送，token 放进变量，不要写进命令文本或日志：

  ```powershell
  $t = gh auth token
  git -c credential.helper= push "https://x-access-token:$t@github.com/romeokeita231/supervisor-agent-system.git" <local>:refs/heads/<remote>
  ```

- 拉取远端 `main` 同理：

  ```powershell
  git -c credential.helper= fetch "https://x-access-token:$t@github.com/romeokeita231/supervisor-agent-system.git" main:refs/remotes/origin/main
  ```

## `gh` CLI

- Repo inference fails because `origin` is a `gh-proxy.com` mirror. Always pass `-R romeokeita231/supervisor-agent-system`.
- `--json` field names are lowercase (`assignees`, not `Assignees`). Run `gh issue view --json` with no value once to list valid fields.
- `--json` and `--comments` are mutually exclusive; use one per call.
- 改 issue/PR body 只用 `gh issue edit <n> --body-file <file>`，body 以 UTF-8 文件维护后原样提交。
- 不要把 `gh ... --jq .body` 的输出存进变量再写回：PowerShell 把多行输出收成 `string[]`，写回时按空格拼接，换行全部丢失（issue #1 就是这样被压成单行的）。PS 5.1 的 `>` 还会写成 UTF-16，同样不可用。

## Validation

- `npm run check` runs typecheck, lint, deadcode, and tests with a branch/line coverage gate on `src/control/supervisor.ts`; it is the only acceptance command.
- CI runs the same `npm run check` on `windows-latest` and `ubuntu-latest`. A test that depends on file permissions, path normalization, or rename-over-existing-file semantics must pass on both platforms.
- `npm run test:ci` prints one dot per test instead of every test name; use it when only a pass/fail signal is needed.
