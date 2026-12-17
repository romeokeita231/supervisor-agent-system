import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isDirectRun(moduleUrl: string): boolean {
  const entry = process.argv.at(1);
  if (entry === undefined) return false;
  const entryPath = resolve(entry);
  const modulePath = fileURLToPath(moduleUrl);
  return process.platform === "win32"
    ? entryPath.toLowerCase() === modulePath.toLowerCase()
    : entryPath === modulePath;
}
