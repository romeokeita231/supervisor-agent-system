import type { EventUsage } from "../contracts/event";
import type { Result } from "../contracts/result";

export interface ModelHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export interface ModelHttpResponse {
  status: number;
  body: string;
}

export interface ModelHttpClient {
  post(request: ModelHttpRequest): Promise<ModelHttpResponse>;
}

export interface ModelClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface PostChatOptions {
  temperature?: number;
  timeoutMs?: number;
}

export interface ChatCompletion {
  content: string;
  usage?: EventUsage;
}

export type ModelClientError = {
  code: "unavailable" | "invalid_output";
  message: string;
};

export interface ModelClient {
  postChat(
    messages: ChatMessage[],
    options?: PostChatOptions,
  ): Promise<Result<ChatCompletion, ModelClientError>>;
}

const REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_TEMPERATURE = 0;

function createFetchClient(): ModelHttpClient {
  return {
    async post(request) {
      const response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        signal: request.signal,
      });
      return { status: response.status, body: await response.text() };
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseUsageRecord(raw: unknown): EventUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const usage: EventUsage = {};
  if (typeof raw.inputTokens === "number") usage.inputTokens = raw.inputTokens;
  if (typeof raw.outputTokens === "number") usage.outputTokens = raw.outputTokens;
  if (typeof raw.costUsd === "number") usage.costUsd = raw.costUsd;
  if (typeof raw.estimated === "boolean") usage.estimated = raw.estimated;
  return Object.keys(usage).length === 0 ? undefined : usage;
}

function extractUsage(parsed: Record<string, unknown>): EventUsage | undefined {
  if (!isRecord(parsed.usage)) return undefined;
  return parseUsageRecord({
    inputTokens: parsed.usage.prompt_tokens,
    outputTokens: parsed.usage.completion_tokens,
    costUsd: parsed.usage.cost_usd,
  });
}

const CHARS_PER_TOKEN = 4;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function resolveUsage(
  usage: EventUsage | undefined,
  inputText: string,
  outputText: string,
): EventUsage {
  const inputTokens = usage?.inputTokens ?? estimateTokens(inputText);
  const outputTokens = usage?.outputTokens ?? estimateTokens(outputText);
  const estimated =
    usage?.estimated === true ||
    usage?.inputTokens === undefined ||
    usage?.outputTokens === undefined;
  return {
    inputTokens,
    outputTokens,
    ...(usage?.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
    ...(estimated ? { estimated: true } : {}),
  };
}

function parseChatCompletion(body: string): ChatCompletion | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.choices)) return null;
  const first: unknown = parsed.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;
  if (typeof first.message.content !== "string") return null;
  const usage = extractUsage(parsed);
  return usage === undefined
    ? { content: first.message.content }
    : { content: first.message.content, usage };
}

export function createModelClient(
  config: ModelClientConfig,
  http: ModelHttpClient = createFetchClient(),
): ModelClient {
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
  const apiKey = config.apiKey.trim();
  const model = config.model.trim();

  return {
    async postChat(messages, options = {}) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );

      let response: ModelHttpResponse;
      try {
        response = await http.post({
          url: `${baseUrl}/chat/completions`,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: options.temperature ?? DEFAULT_TEMPERATURE,
            messages,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        const message = controller.signal.aborted
          ? "模型请求超时"
          : error instanceof Error
            ? error.message
            : String(error);
        return {
          ok: false,
          error: { code: "unavailable", message: `模型请求失败: ${message}` },
        };
      } finally {
        clearTimeout(timer);
      }

      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          error: { code: "unavailable", message: `模型服务返回 HTTP ${response.status}` },
        };
      }

      const completion = parseChatCompletion(response.body);
      if (completion === null) {
        return {
          ok: false,
          error: {
            code: "invalid_output",
            message: "模型响应缺少 choices[0].message.content",
          },
        };
      }

      return { ok: true, value: completion };
    },
  };
}
