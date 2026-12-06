import type { FilePath, PatchId, TaskId } from "./ids";

export interface Patch {
  patchId: PatchId;
  taskId: TaskId;
  attemptNo: number;
  diff: string;
  changedFiles: FilePath[];
}

export interface AcceptedPatch {
  patchId: PatchId;
  commit: string;
}

export interface ArtifactRef {
  kind: "branch" | "patch";
  ref: string;
  path?: string;
}
