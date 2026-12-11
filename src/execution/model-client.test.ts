import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModelClient,
  resolveUsage,
  type ModelHttpClient,
  type ModelHttpRequest,
  type ModelHttpResponse,
} from "./model-client";

const CONFIG = {
  baseUrl: "https://model.example/v1/",
  apiKey: "test-secret",
  model: "test-model",
};

const MESSAGES = [
  { role: "system" as const, content: "system prompt" },
  { role: "user" as const, content: "user prompt" },
];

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

function chatResponse(body: unknown, status = 200): ModelHttpResponse {
  return { status, body: typeof body === "string" ? body : JSON.stringify(body) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("公共模型调用层：请求与响应映射", () => {
  it("正常响应返回正文与 token 用量，并写全请求", async () => {
    const client = fakeClient(() =>
      chatResponse({
        choices: [{ message: { role: "assistant", content: "模型输出" } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 },
      }),
    );

    const result = await createModelClient(CONFIG, client).postChat(MESSAGES, {
      temperature: 0.2,
    });

    expect(result).toEqual({
      ok: true,
      value: { content: "模型输出", usage: { inputTokens: 12, outputTokens: 34 } },
    });
    expect(client.requests).toHaveLength(1);
    const request = client.requests[0]!;
    expect(request.url).toBe("https://model.example/v1/chat/completions");
    expect(request.headers.Authorization).toBe("Bearer test-secret");
    expect(JSON.parse(request.body)).toMatchObject({
      model: "test-model",
      temperature: 0.2,
      messages: MESSAGES,
    });
  });

  it("usage 含成本字段时映射 costUsd", async () => {
    const client = fakeClient(() =>
      chatResponse({
        choices: [{ message: { content: "模型输出" } }],
        usage: { prompt_tokens: 12, completion_tokens: 34, cost_usd: 0.5 },
      }),
    );

    const result = await createModelClient(CONFIG, client).postChat(MESSAGES);

    expect(result).toEqual({
      ok: true,
      value: {
        content: "模型输出",
        usage: { inputTokens: 12, outputTokens: 34, costUsd: 0.5 },
      },
    });
  });

  it("usage 缺失时结果不含 usage", async () => {
    const client = fakeClient(() =>
      chatResponse({ choices: [{ message: { content: "模型输出" } }] }),
    );

    const result = await createModelClient(CONFIG, client).postChat(MESSAGES);

    expect(result).toEqual({ ok: true, value: { content: "模型输出" } });
  });

  it("非 2xx 映射为 unavailable", async () => {
    const client = fakeClient(() => chatResponse("unauthorized", 401));

    const result = await createModelClient(CONFIG, client).postChat(MESSAGES);

    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("正文缺少 choices[0].message.content 映射为 invalid_output", async () => {
    const client = fakeClient(() =>
      chatResponse({ choices: [{ message: { role: "assistant" } }] }),
    );

    const result = await createModelClient(CONFIG, client).postChat(MESSAGES);

    expect(result).toMatchObject({ ok: false, error: { code: "invalid_output" } });
  });

  it("默认 120s 超时映射为 unavailable", async () => {
    vi.useFakeTimers();
    const client = fakeClient(
      (request) =>
        new Promise<ModelHttpResponse>((_, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    let settled = false;
    const pending = createModelClient(CONFIG, client).postChat(MESSAGES);
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(119_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
    if (!result.ok) {
      expect(result.error.message).toContain("超时");
    }
  });
});

describe("用量解析：缺字段按字符数估算", () => {
  it("上下游用量齐全时原样透传，不标记估算", () => {
    expect(
      resolveUsage({ inputTokens: 12, outputTokens: 34, costUsd: 0.5 }, "abcdefgh", "ijklmnop"),
    ).toEqual({ inputTokens: 12, outputTokens: 34, costUsd: 0.5 });
  });

  it("上游没有用量时输入与输出都按字符数除四向上取整", () => {
    expect(resolveUsage(undefined, "abcdefgh", "abcdefghi")).toEqual({
      inputTokens: 2,
      outputTokens: 3,
      estimated: true,
    });
  });

  it("只缺输出用量时只估算输出并标记估算", () => {
    expect(resolveUsage({ inputTokens: 12 }, "abcdefgh", "abcdefghi")).toEqual({
      inputTokens: 12,
      outputTokens: 3,
      estimated: true,
    });
  });

  it("只缺输入用量时只估算输入并保留成本字段", () => {
    expect(resolveUsage({ outputTokens: 5, costUsd: 0.1 }, "abcdefgh", "abcdefghi")).toEqual({
      inputTokens: 2,
      outputTokens: 5,
      costUsd: 0.1,
      estimated: true,
    });
  });

  it("上游已标记估算时保留估算标记", () => {
    expect(resolveUsage({ inputTokens: 12, outputTokens: 34, estimated: true }, "", "")).toEqual({
      inputTokens: 12,
      outputTokens: 34,
      estimated: true,
    });
  });
});
