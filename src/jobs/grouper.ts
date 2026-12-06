import type { Diagnostic } from "../contracts/diagnostic";
import type { TaskPlan } from "../contracts/task";

export function groupByFile(diagnostics: Diagnostic[]): TaskPlan[] {
  const byFile = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    const existing = byFile.get(diagnostic.file);
    if (existing) {
      existing.push(diagnostic);
    } else {
      byFile.set(diagnostic.file, [diagnostic]);
    }
  }

  return [...byFile.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((file) => ({
      taskId: file,
      files: [file],
      targetDiagnostics: byFile.get(file) ?? [],
    }));
}
