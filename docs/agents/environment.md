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

## `gh` CLI

- Repo inference fails because `origin` is a `gh-proxy.com` mirror. Always pass `-R romeokeita231/supervisor-agent-system`.
- `--json` field names are lowercase (`assignees`, not `Assignees`). Run `gh issue view --json` with no value once to list valid fields.
- `--json` and `--comments` are mutually exclusive; use one per call.

## Validation

- `npm run typecheck` and `npm test` are the only acceptance commands.
- `npm test` on this machine takes about 40s and prints every test name; when only a pass/fail signal is needed, prefer `npx vitest run --reporter=dot`.
