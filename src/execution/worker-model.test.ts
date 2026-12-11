import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkerRequest } from "../contracts/ports";
import {
  createModelWorkerFromEnv,
  type ModelHttpClient,
  type ModelHttpRequest,
  type ModelHttpResponse,
} from "./worker-model";

const BASE_ENV = {
  SUPERVISOR_MODEL_BASE_URL: "https://model.example/v1/",
  SUPERVISOR_MODEL_API_KEY: "test-secret",
  SUPERVISOR_MODEL: "test-model",
};

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface FakeClient extends ModelHttpClient {
  requests: ModelHttpRequest[];
}

function fakeClient(
  handler: (request: ModelHttpRequest) => ModelHttpResponse | Promise<ModelHttpResponse>,
): FakeClient {
  const requests: ModelHttpRequest[] = [];
  return {
    requests,
    async post(request) {
      requests.push(request);
      return handler(request);
    },
  };
}

function chatResponse(content: string, status = 200): ModelHttpResponse {
  return {
    status,
    body: JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
  };
}

function chatResponseWithUsage(
  content: string,
  usage: Record<string, number>,
  status = 200,
): ModelHttpResponse {
  return {
    status,
    body: JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage }),
  };
}

async function makeRequest(feedback: string[] = []): Promise<WorkerRequest> {
  const dir = await mkdtemp(join(tmpdir(), "supervisor-worker-model-"));
  created.push(dir);
  const file = join(dir, "a.ts");
  await writeFile(file, 'export const a: number = "not a number";\n', "utf8");
  return {
    taskId: "a.ts",
    attemptNo: 1,
    plan: {
      taskId: "a.ts",
      files: ["a.ts"],
      targetDiagnostics: [
        {
          file: "a.ts",
          line: 1,
          column: 14,
          code: "TS2322",
          message: "Type 'string' is not assignable to type 'number'.",
        },
      ],
    },
    feedback,
    cwd: dir,
  };
}

const FENCED_DIFF = [
  "```diff",
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1 +1 @@",
  '-export const a: number = "not a number";',
  "+export const a: number = 42;",
  "diff --git a/old.ts b/old.ts",
  "deleted file mode 100644",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-export const old = 1;",
  "```",
].join("\n");

describe("模型执行方：响应映射", () => {
  it("返回带 ```diff 围栏的 unified diff 时产出 patch，changedFiles 排除 /dev/null", async () => {
    const client = fakeClient(() => chatResponse(FENCED_DIFF));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result.ok).toBe(true);
    if (result.ok && result.value.kind === "patch") {
      expect(result.value.diff).toContain("+export const a: number = 42;");
      expect(result.value.diff).not.toContain("```");
      expect(result.value.changedFiles).toEqual(["a.ts"]);
    } else {
      throw new Error("期望得到 patch 响应");
    }

    expect(client.requests).toHaveLength(1);
    const request = client.requests[0]!;
    expect(request.url).toBe("https://model.example/v1/chat/completions");
    expect(request.headers.Authorization).toBe("Bearer test-secret");
    expect(request.body).toContain('"model":"test-model"');
    expect(request.body).toContain('export const a: number = \\"not a number\\";');
    expect(request.body).toContain("TS2322");
  });

  it("把计划、目标文件内容与上一轮失败提示一并交给模型", async () => {
    const client = fakeClient(() => chatResponse(FENCED_DIFF));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);
    const feedback = "target_diagnostic_remaining: a.ts:TS2322 仍在";

    await worker.propose(await makeRequest([feedback]));

    expect(client.requests[0]?.body).toContain(feedback);
  });

  it("模型声明没把握时映射为 blocked", async () => {
    const client = fakeClient(() => chatResponse("BLOCKED: 需要确认接口契约"));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result.ok).toBe(true);
    if (result.ok && result.value.kind === "blocked") {
      expect(result.value.reason).toContain("需要确认接口契约");
    } else {
      throw new Error("期望得到 blocked 响应");
    }
  });

  it("非 diff 输出映射为 invalid_output", async () => {
    const client = fakeClient(() => chatResponse("我已经修复了这个问题，请检查。"));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result).toMatchObject({ ok: false, error: { code: "invalid_output" } });
  });
});

describe("模型执行方：用量回传", () => {
  it("patch 分支透传上游用量，不标记估算", async () => {
    const client = fakeClient(() =>
      chatResponseWithUsage(FENCED_DIFF, {
        prompt_tokens: 120,
        completion_tokens: 40,
        cost_usd: 0.02,
      }),
    );
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result.ok).toBe(true);
    if (!(result.ok && result.value.kind === "patch")) {
      throw new Error("期望得到 patch 响应");
    }
    expect(result.value.usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      costUsd: 0.02,
    });
  });

  it("blocked 分支也回传用量，缺输出用量时按正文估算", async () => {
    const content = "BLOCKED: 需要确认接口契约";
    const client = fakeClient(() => chatResponseWithUsage(content, { prompt_tokens: 200 }));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result.ok).toBe(true);
    if (!(result.ok && result.value.kind === "blocked")) {
      throw new Error("期望得到 blocked 响应");
    }
    expect(result.value.usage).toEqual({
      inputTokens: 200,
      outputTokens: Math.ceil(content.length / 4),
      estimated: true,
    });
  });

  it("上游没有用量时按字符数估算并标记估算", async () => {
    const client = fakeClient(() => chatResponse(FENCED_DIFF));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result.ok).toBe(true);
    if (!(result.ok && result.value.kind === "patch")) {
      throw new Error("期望得到 patch 响应");
    }
    expect(result.value.usage).toEqual({
      inputTokens: expect.any(Number),
      outputTokens: Math.ceil(FENCED_DIFF.length / 4),
      estimated: true,
    });
    expect(result.value.usage?.inputTokens).toBeGreaterThan(0);
  });
});

describe("模型执行方：基础设施失败", () => {
  it("HTTP 401 映射为 unavailable", async () => {
    const client = fakeClient(() => chatResponse("", 401));
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("网络异常映射为 unavailable 且不抛异常", async () => {
    const client = fakeClient(() => {
      throw new Error("connect ECONNREFUSED");
    });
    const worker = createModelWorkerFromEnv(BASE_ENV, client);

    const result = await worker.propose(await makeRequest());

    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it.each(["SUPERVISOR_MODEL_BASE_URL", "SUPERVISOR_MODEL_API_KEY", "SUPERVISOR_MODEL"])(
    "缺少 %s 时映射为 unavailable 且不发起请求",
    async (key) => {
      const env = { ...BASE_ENV, [key]: "" };
      const client = fakeClient(() => chatResponse(FENCED_DIFF));
      const worker = createModelWorkerFromEnv(env, client);

      const result = await worker.propose(await makeRequest());

      expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
      if (!result.ok) {
        expect(result.error.message).toContain(key);
      }
      expect(client.requests).toHaveLength(0);
    },
  );
});
