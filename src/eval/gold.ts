import type { Result } from "../contracts/result";
import { canonicalJson, sha256 } from "./hash";
import {
  isPlainObject,
  manifestSampleKeys,
  sampleKey,
  type EvalValidationError,
  type Manifest,
} from "./manifest";

export const GOLD_SCHEMA_VERSION = 1;

export type PrelabelVerdict = "accept" | "reject" | "uncertain";
export type ReviewVerdict = "correct" | "false_accept";

export interface PrelabelEntry {
  verdict: PrelabelVerdict;
  note: string;
  at: string;
  by: string;
}

export interface ReviewEntry {
  verdict: ReviewVerdict;
  note: string;
  at: string;
  by: string;
}

export interface GoldSample {
  projectId: string;
  commit: string;
  file: string;
  pre: PrelabelEntry;
  post?: ReviewEntry;
}

export interface Gold {
  schemaVersion: number;
  samples: GoldSample[];
}

const PRELABEL_VERDICTS: readonly PrelabelVerdict[] = ["accept", "reject", "uncertain"];
const REVIEW_VERDICTS: readonly ReviewVerdict[] = ["correct", "false_accept"];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readIdentity(
  value: Record<string, unknown>,
  path: string,
  messages: string[],
): { projectId: string; commit: string; file: string } | null {
  const projectId = value.projectId;
  const commit = value.commit;
  const file = value.file;
  let valid = true;
  if (!isNonEmptyString(projectId)) {
    messages.push(`${path}.projectId 必须是非空字符串`);
    valid = false;
  }
  if (!isNonEmptyString(commit)) {
    messages.push(`${path}.commit 必须是非空字符串`);
    valid = false;
  }
  if (!isNonEmptyString(file)) {
    messages.push(`${path}.file 必须是非空字符串`);
    valid = false;
  }
  if (!valid) return null;
  return { projectId: projectId as string, commit: commit as string, file: file as string };
}

function readEntry<TVerdict extends string>(
  value: unknown,
  path: string,
  verdicts: readonly TVerdict[],
  messages: string[],
): { verdict: TVerdict; note: string; at: string; by: string } | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const verdict = value.verdict;
  let valid = true;
  if (!verdicts.includes(verdict as TVerdict)) {
    messages.push(`${path}.verdict 必须是 ${verdicts.join(" / ")}，收到 ${JSON.stringify(verdict)}`);
    valid = false;
  }
  if (typeof value.note !== "string") {
    messages.push(`${path}.note 必须是字符串`);
    valid = false;
  }
  if (!isNonEmptyString(value.at)) {
    messages.push(`${path}.at 必须是非空字符串`);
    valid = false;
  }
  if (!isNonEmptyString(value.by)) {
    messages.push(`${path}.by 必须是非空字符串`);
    valid = false;
  }
  if (!valid) return null;
  return {
    verdict: verdict as TVerdict,
    note: value.note as string,
    at: value.at as string,
    by: value.by as string,
  };
}

export function preFingerprint(pre: PrelabelEntry): string {
  return sha256(canonicalJson(pre));
}

function readSample(
  value: unknown,
  path: string,
  messages: string[],
): GoldSample | null {
  if (!isPlainObject(value)) {
    messages.push(`${path} 必须是 object`);
    return null;
  }
  const identity = readIdentity(value, path, messages);
  const pre = readEntry(value.pre, `${path}.pre`, PRELABEL_VERDICTS, messages);

  let post: ReviewEntry | undefined;
  let postValid = true;
  if (value.post !== undefined) {
    const parsed = readEntry(value.post, `${path}.post`, REVIEW_VERDICTS, messages);
    if (parsed === null) postValid = false;
    else post = parsed;
  }

  if (identity === null || pre === null || !postValid) return null;
  return { ...identity, pre, ...(post === undefined ? {} : { post }) };
}

export function parseGold(text: string, manifest: Manifest): Result<Gold, EvalValidationError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_gold",
        messages: [`金标准不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`],
      },
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: { code: "invalid_gold", messages: ["金标准顶层必须是 object"] } };
  }

  const messages: string[] = [];
  if (parsed.schemaVersion !== GOLD_SCHEMA_VERSION) {
    messages.push(
      `schemaVersion 必须是 ${GOLD_SCHEMA_VERSION}，收到 ${JSON.stringify(parsed.schemaVersion)}`,
    );
  }
  if (!Array.isArray(parsed.samples)) {
    messages.push("samples 必须是数组");
  }

  const samples: GoldSample[] = [];
  const seen = new Set<string>();
  if (Array.isArray(parsed.samples)) {
    parsed.samples.forEach((item, index) => {
      const sample = readSample(item, `samples[${index}]`, messages);
      if (sample === null) return;
      const key = sampleKey(sample.projectId, sample.commit, sample.file);
      if (seen.has(key)) {
        messages.push(`金标准样本重复：${key}`);
        return;
      }
      seen.add(key);
      samples.push(sample);
    });
  }

  const expected = new Set(manifestSampleKeys(manifest));
  for (const key of seen) {
    if (!expected.has(key)) {
      messages.push(`金标准存在清单外样本：${key}`);
    }
  }
  for (const key of expected) {
    if (!seen.has(key)) {
      messages.push(`清单样本缺少预标：${key}`);
    }
  }

  if (messages.length > 0) {
    return { ok: false, error: { code: "invalid_gold", messages } };
  }
  return { ok: true, value: { schemaVersion: GOLD_SCHEMA_VERSION, samples } };
}

export function goldByKey(gold: Gold): Map<string, GoldSample> {
  const map = new Map<string, GoldSample>();
  for (const sample of gold.samples) {
    map.set(sampleKey(sample.projectId, sample.commit, sample.file), sample);
  }
  return map;
}
