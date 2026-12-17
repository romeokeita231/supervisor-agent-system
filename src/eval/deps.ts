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
}
