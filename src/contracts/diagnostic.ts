import type { FilePath } from "./ids";

export interface CommandSpec {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface Diagnostic {
  file: FilePath;
  line: number;
  column: number;
  code: string;
  message: string;
}

export interface EvidenceRef {
  kind: "diff" | "tsc_output" | "file";
  path: string;
  hash?: string;
}

export interface BaselineDiagnostics {
  diagnostics: Diagnostic[];
  errorCodes: string[];
}
