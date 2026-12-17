import type { CommandRunner, WorkerPort, WorkspacePort } from "../contracts/ports";
import type { Result } from "../contracts/result";
import type { Verifier } from "../control/verifier-mech";

export type RepoCommitError = { message: string };

export interface CommitLookupInput {
  cloneRoot: string;
  runId: string;
  patchIds: string[];
}

export interface EvalDeps {
  now: () => Date;
  evalRoot: string;
  repoCommit: () => Promise<Result<string, RepoCommitError>>;
  lookupCommits: (input: CommitLookupInput) => Promise<Result<Map<string, string>, RepoCommitError>>;
  runner: CommandRunner;
  workspace: WorkspacePort;
  worker: WorkerPort;
  verifiers: Verifier[];
  newRunId: () => string;
  /** 运行前校验真实模型/意图配置；重算报告不会调用。 */
  validateRuntimeEnv?: () => string | null;
  /** 编排进度输出；CLI 装配时接 stdout，测试可省略。 */
  log?: (message: string) => void;
}
