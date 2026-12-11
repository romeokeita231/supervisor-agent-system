import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerdictLayer } from "./contracts/verdict";
import type { Verifier } from "./control/verifier-mech";
import { main, runCommand } from "./cli";

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const withErrors = fileURLToPath(new URL("../test/fixtures/with-errors", import.meta.url));
const clean = fileURLToPath(new URL("../test/fixtures/clean", import.meta.url));
const missing = fileURLToPath(new URL("../test/fixtures/does-not-exist", import.meta.url));

const tscCommand = `${quote(process.execPath)} ${quote(tscBin)} --noEmit`;

function quote(value: string): string {
  return `"${value}"`;
}

let stdout: string;
let stderr: string;

beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("cli baseline scan", () => {
  it(
    "对含类型错误的 fixture 输出诊断总数、文件数与按路径排序的任务清单，退出码 1",
    async () => {
      const code = await main(["--repo", withErrors, "--command", tscCommand]);

      expect(code).toBe(1);
      expect(stdout).toContain("诊断总数: 2");
      expect(stdout).toContain("涉及文件数: 2");
      expect(stdout).toContain("broken-a.ts");
      expect(stdout).toContain("broken-b.ts");
      expect(stdout.indexOf("broken-a.ts")).toBeLessThan(stdout.indexOf("broken-b.ts"));
    },
    60_000,
  );

  it(
    "对无类型错误的 fixture 输出无需处理，退出码 0",
    async () => {
      const code = await main(["--repo", clean, "--command", tscCommand]);

      expect(code).toBe(0);
      expect(stdout).toContain("诊断总数: 0");
      expect(stdout).toContain("无需处理");
    },
    60_000,
  );

  it(
    "命令无法在目标目录运行时报致命错误，退出码 2",
    async () => {
      const code = await main(["--repo", missing, "--command", tscCommand]);

      expect(code).toBe(2);
      expect(stderr).toContain("command_unavailable");
    },
    60_000,
  );
});

describe("cli run: 模型执行方装配", () => {
  it("--worker model 缺少模型环境变量时退出码 2 并提示缺失变量", async () => {
    vi.stubEnv("SUPERVISOR_MODEL_BASE_URL", "");
    vi.stubEnv("SUPERVISOR_MODEL_API_KEY", "");
    vi.stubEnv("SUPERVISOR_MODEL", "");

    const code = await main(["run", "--repo", withErrors, "--worker", "model"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_MODEL_BASE_URL");
    expect(stderr).toContain("SUPERVISOR_MODEL_API_KEY");
    expect(stderr).toContain("SUPERVISOR_MODEL");
  });
});

function fakeVerifier(layer: VerdictLayer): Verifier {
  return {
    layer,
    verify: async () => {
      throw new Error("判定链不合法时不应调用判定器");
    },
  };
}

describe("cli run: 开跑前校验", () => {
  it("缺少任一意图配置键时退出码 2 并提示缺失键名", async () => {
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "");

    const code = await main(["run", "--worker", "scripted"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_INTENT_MODEL");
  });

  it("--worker model 下意图模型名与执行方模型名相同则退出码 2", async () => {
    vi.stubEnv("SUPERVISOR_MODEL_BASE_URL", "https://model.example.com/v1");
    vi.stubEnv("SUPERVISOR_MODEL_API_KEY", "model-key");
    vi.stubEnv("SUPERVISOR_MODEL", "shared-model");
    vi.stubEnv("SUPERVISOR_INTENT_BASE_URL", "https://intent.example.com/v1");
    vi.stubEnv("SUPERVISOR_INTENT_API_KEY", "intent-key");
    vi.stubEnv("SUPERVISOR_INTENT_MODEL", "shared-model");

    const code = await main(["run", "--worker", "model"]);

    expect(code).toBe(2);
    expect(stderr).toContain("SUPERVISOR_INTENT_MODEL");
    expect(stderr).toContain("SUPERVISOR_MODEL");
  });

  it("判定链缺少层时退出码 2", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("mec"), fakeVerifier("scope")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("intent");
  });

  it("判定链层序不合法时退出码 2", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("scope"), fakeVerifier("mec"), fakeVerifier("intent")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("顺序");
  });

  it("判定链层重复时退出码 2，同时报重复与顺序错误", async () => {
    const code = await runCommand(["--worker", "scripted"], {
      verifiers: [fakeVerifier("mec"), fakeVerifier("mec"), fakeVerifier("intent")],
    });

    expect(code).toBe(2);
    expect(stderr).toContain("重复");
    expect(stderr).toContain("顺序");
  });
});
