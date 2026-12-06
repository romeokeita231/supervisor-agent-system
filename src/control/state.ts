import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Event } from "../contracts/event";
import type { Result } from "../contracts/result";
import type { RunState, StateStore, StateStoreError } from "../contracts/state";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function failure(
  code: StateStoreError["code"],
  error: unknown,
): Result<never, StateStoreError> {
  return {
    ok: false,
    error: {
      code,
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export function createMemoryStateStore(initial: RunState, eventLogPath: string): StateStore {
  let state = clone(initial);

  return {
    async read() {
      return { ok: true, value: clone(state) };
    },

    async write(next) {
      state = clone(next);
      return { ok: true, value: undefined };
    },

    async appendEvent(event) {
      try {
        await mkdir(dirname(eventLogPath), { recursive: true });
        await appendFile(eventLogPath, `${JSON.stringify(event)}\n`, "utf8");
        return { ok: true, value: undefined };
      } catch (error) {
        return failure("event_append_failed", error);
      }
    },
  };
}
