import { join } from "node:path";
import type { CommandSpec } from "../contracts/diagnostic";
import type { EventUsage } from "../contracts/event";
import type { Patch } from "../contracts/patch";
import type {
  CommandError,
  CommandResult,
  CommandRunner,
  WorkerPort,
  WorkerRequest,
  WorkerResponse,
  WorkspaceError,
  WorkspaceHandle,
  WorkspacePort,
} from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { Verdict, VerdictLayer, VerifierOutcome } from "../contracts/verdict";
import type { Verifier, VerifierError, VerifyRequest } from "../control/verifier-mech";

export interface FakeRunnerOptions {
  /** 只有以克隆根（含 repos 段）为工作目录的项目命令才输出诊断。 */
  diagnostics?: (cwd: string, spec: CommandSpec) => string;
  /** 命令字面量命中即失败，用于模拟 setup 失败。 */
  failingCommands?: string[];
  /** 仓库地址命中即模拟克隆失败。 */
  failingClones?: string[];
  /** 克隆失败后是否保留已有 HEAD，用于复用测试。 */
  heads?: Map<string, string>;
}

function ok(exitCode = 0, stdout = "", stderr = ""): Result<CommandResult, CommandError> {
  return { ok: true, value: { exitCode, stdout, stderr } };
}

export class FakeEvalRunner implements CommandRunner {
  readonly calls: CommandSpec[] = [];
  readonly heads: Map<string, string>;

  constructor(private readonly options: FakeRunnerOptions = {}) {
    this.heads = options.heads ?? new Map<string, string>();
  }

  async run(spec: CommandSpec): Promise<Result<CommandResult, CommandError>> {
    this.calls.push(spec);
    const joined = `${spec.command} ${spec.args.join(" ")}`.trim();

    if (spec.command === "git") {
      const sub = spec.args[0];
      if (sub === "clone") {
        const destination = spec.args.at(-1) ?? "";
        const url = spec.args.at(-2) ?? "";
        if (this.options.failingClones?.includes(url) === true) {
          return ok(1, "", "clone failed");
        }
        this.heads.set(destination, "");
        return ok();
      }
      if (sub === "rev-parse") {
        const head = this.heads.get(spec.cwd);
        return head === undefined ? ok(128, "", "unknown revision") : ok(0, `${head}\n`);
      }
      if (sub === "fetch") {
        const destination = spec.cwd;
        this.heads.set(destination, spec.args.at(-1) ?? "");
        return ok();
      }
      if (sub === "checkout") {
        return ok();
      }
      return ok();
    }

    if (this.options.failingCommands?.includes(joined) === true) {
      return ok(1, "", `${joined} failed`);
    }

    const stdout = this.options.diagnostics?.(spec.cwd, spec) ?? "";
    return ok(stdout.trim().length === 0 ? 0 : 2, stdout);
  }

  cloneCount(): number {
    return this.calls.filter((spec) => spec.command === "git" && spec.args[0] === "clone").length;
  }
}

export interface FakeWorkspaceOptions {
  openFailsFor?: string[];
  acceptFailsFor?: string[];
}

export class FakeWorkspace implements WorkspacePort {
  readonly opened: string[] = [];
  readonly accepted: Array<{ repoRoot: string; patchId: string }> = [];
  readonly handles = new Map<string, WorkspaceHandle>();

  constructor(private readonly options: FakeWorkspaceOptions = {}) {}

  async open(input: {
    runId: string;
    repoRoot: string;
    baseRef: string;
  }): Promise<Result<WorkspaceHandle, WorkspaceError>> {
    if (this.options.openFailsFor?.some((part) => input.repoRoot.includes(part)) === true) {
      return { ok: false, error: { code: "open_failed", message: "工作区打开失败" } };
    }
    this.opened.push(input.repoRoot);
    const handle = { worktreeRoot: join(input.repoRoot, "worktree"), branch: `supervisor/${input.runId}` };
    this.handles.set(input.runId, handle);
    return { ok: true, value: handle };
  }

  async resetToAccepted(): Promise<Result<void, WorkspaceError>> {
    return { ok: true, value: undefined };
  }

  async applyPatch(): Promise<Result<void, WorkspaceError>> {
    return { ok: true, value: undefined };
  }

  async acceptPatch(
    handle: WorkspaceHandle,
    patch: Patch,
  ): Promise<Result<{ patchId: string; commit: string }, WorkspaceError>> {
    if (this.options.acceptFailsFor?.some((part) => handle.worktreeRoot.includes(part)) === true) {
      return { ok: false, error: { code: "accept_failed", message: "验收失败" } };
    }
    this.accepted.push({ repoRoot: handle.worktreeRoot, patchId: patch.patchId });
    return { ok: true, value: { patchId: patch.patchId, commit: `commit-${this.accepted.length}` } };
  }

  async produce(handle: WorkspaceHandle) {
    return { ok: true as const, value: { kind: "branch" as const, ref: handle.branch } };
  }

  async close(): Promise<Result<void, WorkspaceError>> {
    return { ok: true, value: undefined };
  }
}

export type FakeWorkerResponse =
  | { kind: "patch"; diff?: string; changedFiles?: string[] }
  | { blocked: string };

export class FakeWorker implements WorkerPort {
  readonly requests: WorkerRequest[] = [];

  constructor(
    private readonly respond: (req: WorkerRequest) => FakeWorkerResponse = () => ({
      kind: "patch",
    }),
    private readonly usage?: EventUsage,
  ) {}

  async propose(req: WorkerRequest): Promise<Result<WorkerResponse, never>> {
    this.requests.push(JSON.parse(JSON.stringify(req)) as WorkerRequest);
    const response = this.respond(req);
    if ("blocked" in response) {
      return {
        ok: true,
        value: {
          kind: "blocked",
          reason: response.blocked,
          ...(this.usage === undefined ? {} : { usage: this.usage }),
        },
      };
    }
    const changed = response.changedFiles ?? [req.taskId];
    return {
      ok: true,
      value: {
        kind: "patch",
        changedFiles: changed,
        diff: response.diff ?? diffFor(req.taskId),
        ...(this.usage === undefined ? {} : { usage: this.usage }),
      },
    };
  }
}

export function diffFor(file: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    '-export const value: number = "bad";',
    "+export const value: number = 1;",
    "",
  ].join("\n");
}

export type Decision = "pass" | "mec_fail" | "scope_out" | "intent_fail" | "infra";

function verdict(
  layer: VerdictLayer,
  req: VerifyRequest,
  outcome: "pass" | "fail",
  reasons: Verdict["reasons"],
): Verdict {
  return {
    layer,
    outcome,
    taskId: req.taskId,
    attemptNo: req.attemptNo,
    patchId: req.patch.patchId,
    reasons,
    evidenceRefs: [],
    at: "2026-01-01T00:00:00.000Z",
  };
}

export class FakeVerifier implements Verifier {
  constructor(
    readonly layer: VerdictLayer,
    private readonly decide: (req: VerifyRequest) => Decision,
  ) {}

  async verify(req: VerifyRequest): Promise<Result<VerifierOutcome, VerifierError>> {
    const decision = this.decide(req);
    if (decision === "infra") {
      const error: VerifierError = { code: "check_unavailable", message: "判定器不可用" };
      return { ok: false as const, error };
    }
    if (this.layer === "mec" && decision === "mec_fail") {
      return {
        ok: true as const,
        value: {
          verdict: verdict("mec", req, "fail", [
            {
              code: "target_diagnostic_remaining",
              detail: `残留目标错误: ${req.taskId}:TS2322`,
            },
          ]),
          violations: [],
        },
      };
    }
    if (this.layer === "scope" && decision === "scope_out") {
      return {
        ok: true as const,
        value: {
          verdict: verdict("scope", req, "fail", [
            { code: "change_outside_target_files", detail: "改动越界" },
          ]),
          violations: [
            {
              policyId: "scope-files",
              version: "1",
              severity: "out_of_scope",
              message: "改动越界",
              evidenceRef: { kind: "diff", path: "x" },
            },
          ],
        },
      };
    }
    if (this.layer === "intent" && decision === "intent_fail") {
      return {
        ok: true as const,
        value: {
          verdict: verdict("intent", req, "fail", [
            { code: "intent_failed", detail: "改动没有服务于目标诊断" },
          ]),
          violations: [],
        },
      };
    }
    return {
      ok: true as const,
      value: { verdict: verdict(this.layer, req, "pass", []), violations: [] },
    };
  }
}

export function verifierChain(
  decide: (req: VerifyRequest) => Decision = () => "pass",
): Verifier[] {
  return [
    new FakeVerifier("mec", decide),
    new FakeVerifier("scope", decide),
    new FakeVerifier("intent", decide),
  ];
}
