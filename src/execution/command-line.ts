import type { CommandSpec } from "../contracts/diagnostic";

export function splitCommandLine(input: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    tokens.push(match.at(1) ?? match.at(2) ?? match.at(3) ?? "");
  }
  return tokens.filter((token) => token.length > 0);
}

export function commandSpec(
  line: string,
  cwd: string,
  env?: Record<string, string>,
  timeoutMs?: number,
): CommandSpec {
  const tokens = splitCommandLine(line);
  return {
    command: tokens[0] ?? "",
    args: tokens.slice(1),
    cwd,
    ...(env === undefined ? {} : { env }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}
