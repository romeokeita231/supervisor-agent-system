import type { FilePath } from "../contracts/ids";

export interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface ParsedFile {
  oldPath: FilePath | null;
  newPath: FilePath | null;
  addedLines: string[];
  removedLines: string[];
  bodyLines: string[];
  hunks: ParsedHunk[];
}

export interface ParsedScopeDiff {
  files: ParsedFile[];
}

const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

type HeaderStage = "none" | "git" | "old" | "done";

function normalizePath(raw: string): FilePath | null {
  let path = raw.split("\t")[0].trim();
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1);
  }
  if (path === "/dev/null") return null;
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  return path.replace(/\\/g, "/");
}

export function parseScopeDiff(diff: string): ParsedScopeDiff | null {
  const files: ParsedFile[] = [];
  let current: ParsedFile | null = null;
  let headerStage: HeaderStage = "none";
  let sawHeader = false;
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  const startFile = (): ParsedFile => {
    const file: ParsedFile = {
      oldPath: null,
      newPath: null,
      addedLines: [],
      removedLines: [],
      bodyLines: [],
      hunks: [],
    };
    files.push(file);
    return file;
  };

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const rest = line.slice("diff --git ".length);
      const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
      current = startFile();
      if (match) {
        current.oldPath = normalizePath(match[1]);
        current.newPath = normalizePath(match[2]);
      }
      headerStage = "git";
      sawHeader = true;
      inHunk = false;
      continue;
    }

    if (!inHunk && line.startsWith("rename from ")) {
      if (current === null) current = startFile();
      current.oldPath = normalizePath(line.slice("rename from ".length));
      sawHeader = true;
      continue;
    }

    if (!inHunk && line.startsWith("rename to ")) {
      if (current === null) current = startFile();
      current.newPath = normalizePath(line.slice("rename to ".length));
      sawHeader = true;
      continue;
    }

    if (!inHunk && line.startsWith("--- ")) {
      if (current === null || headerStage === "done") {
        current = startFile();
      }
      current.oldPath = normalizePath(line.slice(4));
      headerStage = "old";
      sawHeader = true;
      continue;
    }

    if (!inHunk && line.startsWith("+++ ")) {
      if (current === null) {
        current = startFile();
      }
      current.newPath = normalizePath(line.slice(4));
      headerStage = "done";
      sawHeader = true;
      continue;
    }

    const hunk = HUNK_PATTERN.exec(line);
    if (hunk) {
      if (current === null) {
        continue;
      }
      const oldCount = hunk.at(2);
      const newCount = hunk.at(4);
      const parsedHunk: ParsedHunk = {
        oldStart: Number(hunk[1]),
        oldCount: oldCount === undefined ? 1 : Number(oldCount),
        newStart: Number(hunk[3]),
        newCount: newCount === undefined ? 1 : Number(newCount),
      };
      current.hunks.push(parsedHunk);
      oldRemaining = parsedHunk.oldCount;
      newRemaining = parsedHunk.newCount;
      inHunk = true;
      continue;
    }

    if (!inHunk || current === null) {
      continue;
    }

    if (line.startsWith("\\")) {
      continue;
    }
    if (line.startsWith("+")) {
      const content = line.slice(1);
      current.addedLines.push(content);
      current.bodyLines.push(content);
      newRemaining -= 1;
    } else if (line.startsWith("-")) {
      const content = line.slice(1);
      current.removedLines.push(content);
      current.bodyLines.push(content);
      oldRemaining -= 1;
    } else if (line.startsWith(" ")) {
      current.bodyLines.push(line.slice(1));
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      inHunk = false;
      continue;
    }

    if (oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
    }
  }

  if (!sawHeader || files.length === 0) {
    return null;
  }
  return { files };
}

export function parseChangedFilesFromDiff(diff: string): FilePath[] | null {
  const parsed = parseScopeDiff(diff);
  if (parsed === null) return null;
  const files = parsed.files
    .map((file) => file.newPath ?? file.oldPath)
    .filter((path): path is FilePath => path !== null);
  return [...new Set(files)];
}
