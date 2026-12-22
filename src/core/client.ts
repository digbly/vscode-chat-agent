/**
 * Digbly API client: model catalog and the OpenAI-compatible streaming gateway.
 *
 * One attempt per call. The caller (agent loop or host) owns retries; only a
 * `401` is retried once inside the client after refreshing the session.
 */

import type { ModelInfo } from "../shared/types";
import { ApiError, gatewayErrorMessage, isAbortError } from "./errors";
import { normalizeApiBaseUrl } from "./config";
import { SSE_DONE, SseParser } from "./sse";
import type {
  ChatGateway,
  ChatRequest,
  GatewayEvent,
  ModelContentPart,
  ModelMessage,
  TokenUsage,
  ToolSchema,
} from "./agent/types";

export interface AuthTokenProvider {
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
  refreshAfterUnauthorized?(failedToken: string): Promise<string | null>;
}

const KNOWN_REASONING_LEVELS = ["off", "low", "medium", "high"] as const;

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function parseReasoningLevels(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }
    const level = item.trim().toLowerCase();
    if ((KNOWN_REASONING_LEVELS as readonly string[]).includes(level)) {
      seen.add(level);
    }
  }
  return KNOWN_REASONING_LEVELS.filter((level) => seen.has(level));
}

/** Parse one `/v1/models` entry; `null` when it has no usable id. */
export function parseModelInfo(payload: unknown): ModelInfo | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "string" || !id.trim()) {
    return null;
  }
  return {
    id: id.trim(),
    alias: typeof record.alias === "string" ? record.alias.trim() : "",
    contextWindow: positiveInt(record.context_window),
    maxTokens: positiveInt(record.max_tokens),
    reasoningLevels: parseReasoningLevels(record.reasoning_levels),
    vision: typeof record.vision === "boolean" ? record.vision : true,
  };
}

/** Serialize one logical message for the OpenAI wire format. */
export function serializeMessage(message: ModelMessage): Record<string, unknown> {
  const result: Record<string, unknown> = { role: message.role };
  let content: string | ModelContentPart[] | null;
  if (Array.isArray(message.content)) {
    content = message.content.map((part) =>
      part.type === "text" ? { type: "text", text: part.text } : { type: "image_url", image_url: { ...part.image_url } },
    );
  } else {
    content = message.content ?? null;
  }
  if (content === "" && message.role === "assistant") {
    content = message.tool_calls && message.tool_calls.length > 0 ? null : "";
  }
  result.content = content;
  if (message.tool_calls && message.tool_calls.length > 0) {
    result.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.function.name, arguments: call.function.arguments },
    }));
  }
  if (message.role === "tool" && message.tool_call_id !== undefined) {
    result.tool_call_id = message.tool_call_id;
  }
  // `reasoning` is local history only and is never sent back to the provider.
  return result;
}

function abortedError(): ApiError {
  return new ApiError("The request was cancelled.", { code: "aborted" });
}

export interface DigblyClientOptions {
  apiBaseUrl: string;
  auth: AuthTokenProvider;
  clientType?: "desktop" | "web";
  fetchImpl?: typeof fetch;
}

export class DigblyClient implements ChatGateway {
  private apiBaseUrl: string;
  private readonly auth: AuthTokenProvider;
  private readonly clientType: "desktop" | "web";
  private readonly fetchImpl: typeof fetch;

  constructor(options: DigblyClientOptions) {
    this.apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
    this.auth = options.auth;
    this.clientType = options.clientType ?? "desktop";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  setApiBaseUrl(url: string): void {
    this.apiBaseUrl = normalizeApiBaseUrl(url);
  }

  getApiBaseUrl(): string {
    return this.apiBaseUrl;
  }

  /**
   * Request one authenticated resource with a single 401 refresh retry.
   * Returns the final response so callers can inspect its status/body.
   */
  private async authorizedFetch(
    token: string,
    path: string,
    init: RequestInit,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const perform = async (accessToken: string): Promise<Response> => {
      try {
        return await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
          ...init,
          headers: { ...extraHeaders, Authorization: `Bearer ${accessToken}` },
        });
      } catch (error) {
        if (isAbortError(error)) {
          throw abortedError();
        }
        throw new ApiError(
          `Could not reach the Digbly server: ${error instanceof Error ? error.message : String(error)}`,
          { code: "network_error", retryable: true, cause: error },
        );
      }
    };
    const response = await perform(token);
    if (response.status !== 401) {
      return response;
    }
    await response.text().catch(() => undefined);
    const refreshed = this.auth.refreshAfterUnauthorized
      ? await this.auth.refreshAfterUnauthorized(token)
      : await this.auth.refreshAccessToken();
    if (!refreshed) {
      throw new ApiError("Your Digbly session has expired. Sign in again.", {
        status: 401,
        code: "unauthorized",
      });
    }
    return perform(refreshed);
  }

  /** GET `/models` and parse the model metadata the gateway exposes. */
  async listModels(): Promise<ModelInfo[]> {
    const token = await this.auth.getAccessToken();
    if (!token) {
      throw new ApiError("You are not signed in to Digbly.", { status: 401, code: "unauthorized" });
    }
    const response = await this.authorizedFetch(token, "/models", { method: "GET" }, { Accept: "application/json" });
    const raw = await response.text();
    if (!response.ok) {
      throw gatewayErrorMessage(response.status, raw);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new ApiError("The API returned an unexpected models payload.", { code: "invalid_models_payload" });
    }
    const data = payload && typeof payload === "object" ? (payload as { data?: unknown }).data : undefined;
    if (!Array.isArray(data)) {
      throw new ApiError("The API returned an unexpected models payload.", { code: "invalid_models_payload" });
    }
    const models: ModelInfo[] = [];
    for (const item of data) {
      const parsed = parseModelInfo(item);
      if (parsed) {
        models.push(parsed);
      }
    }
    return models;
  }

  /**
   * Open one streaming completion and yield parsed gateway events.
   *
   * Emits `text`, `reasoning`, `tool_call` fragments, `usage`, and one `finish`
   * event. A stream that closes without `[DONE]` and without a finish reason
   * throws a retryable `ApiError`; an abort ends with an aborted `ApiError`.
   */
  async *streamChat(request: ChatRequest): AsyncIterable<GatewayEvent> {
    const signal = request.signal;
    if (signal?.aborted) {
      throw abortedError();
    }
    const token = await this.auth.getAccessToken();
    if (!token) {
      throw new ApiError("You are not signed in to Digbly.", { status: 401, code: "unauthorized" });
    }
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(serializeMessage),
      stream: true,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool: ToolSchema) => ({
        type: tool.type,
        function: { ...tool.function },
      }));
    }
    if (request.reasoningEffort) {
      body.reasoning_effort = request.reasoningEffort;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-Client-Type": this.clientType,
    };
    if (request.conversationId) {
      headers["X-Conversation-Id"] = request.conversationId;
    }
    const response = await this.authorizedFetch(
      token,
      "/chat/completions",
      { method: "POST", body: JSON.stringify(body), signal },
      headers,
    );
    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      throw gatewayErrorMessage(response.status, raw);
    }
    const stream = response.body as ReadableStream<Uint8Array> | null;
    if (!stream) {
      throw new ApiError("The Digbly gateway returned an empty stream.", {
        code: "stream_closed",
        retryable: true,
      });
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = new SseParser();
    let sawDone = false;
    let sawFinish = false;
    let receivedAnyFrame = false;

    const mapChunk = function* (chunk: Record<string, unknown>): Generator<GatewayEvent> {
      const usage = chunk.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const mapped: TokenUsage = {};
        if (typeof usage.prompt_tokens === "number") mapped.promptTokens = usage.prompt_tokens;
        if (typeof usage.completion_tokens === "number") mapped.completionTokens = usage.completion_tokens;
        if (typeof usage.total_tokens === "number") mapped.totalTokens = usage.total_tokens;
        if (mapped.promptTokens !== undefined || mapped.completionTokens !== undefined || mapped.totalTokens !== undefined) {
          yield { type: "usage", usage: mapped };
        }
      }
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const rawChoice of choices) {
        if (!rawChoice || typeof rawChoice !== "object") {
          continue;
        }
        const choice = rawChoice as Record<string, unknown>;
        const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
        if (typeof delta.content === "string" && delta.content.length > 0) {
          yield { type: "text", text: delta.content };
        }
        const reasoningDelta =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : undefined;
        if (reasoningDelta && reasoningDelta.length > 0) {
          yield { type: "reasoning", text: reasoningDelta };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const rawCall of delta.tool_calls) {
            if (!rawCall || typeof rawCall !== "object") {
              continue;
            }
            const call = rawCall as Record<string, unknown>;
            const fn = (call.function ?? {}) as Record<string, unknown>;
            const index = typeof call.index === "number" ? call.index : 0;
            const fragment: GatewayEvent = {
              type: "tool_call",
              index,
              id: typeof call.id === "string" && call.id ? call.id : undefined,
              name: typeof fn.name === "string" && fn.name ? fn.name : undefined,
              argumentsDelta: typeof fn.arguments === "string" ? fn.arguments : undefined,
            };
            yield fragment;
          }
        }
        const finishReason = choice.finish_reason;
        if (typeof finishReason === "string" && finishReason && !sawFinish) {
          sawFinish = true;
          yield { type: "finish", finishReason };
        }
      }
    };

    try {
      while (true) {
        if (signal?.aborted) {
          throw abortedError();
        }
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await reader.read();
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            throw abortedError();
          }
          throw new ApiError(
            `The connection was interrupted: ${error instanceof Error ? error.message : String(error)}`,
            { code: "stream_closed", retryable: true, cause: error },
          );
        }
        if (readResult.done) {
          break;
        }
        const text = decoder.decode(readResult.value, { stream: true });
        const frames = parser.push(text);
        for (const frame of frames) {
          const data = frame.data.trim();
          if (!data) {
            continue;
          }
          receivedAnyFrame = true;
          if (data === SSE_DONE) {
            sawDone = true;
            continue;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            // Malformed JSON frames are ignored; the stream integrity checks
            // below still catch a stream that never finishes.
            continue;
          }
          if (!chunk || typeof chunk !== "object") {
            continue;
          }
          yield* mapChunk(chunk as Record<string, unknown>);
        }
        if (sawDone) {
          // Drain any trailing bytes from the reader without parsing more.
          break;
        }
      }
      const tail = decoder.decode();
      if (tail) {
        const tailFrames = parser.push(tail);
        for (const frame of tailFrames) {
          const data = frame.data.trim();
          if (!data || data === SSE_DONE) {
            continue;
          }
          try {
            const chunk = JSON.parse(data) as Record<string, unknown>;
            if (chunk && typeof chunk === "object") {
              yield* mapChunk(chunk);
            }
          } catch {
            // Ignore malformed trailing frames.
          }
        }
      }
      for (const frame of parser.end()) {
        const data = frame.data.trim();
        if (!data || data === SSE_DONE) {
          continue;
        }
        try {
          const chunk = JSON.parse(data) as Record<string, unknown>;
          if (chunk && typeof chunk === "object") {
            yield* mapChunk(chunk);
          }
        } catch {
          // Ignore malformed trailing frames.
        }
      }
      if (!sawDone && !sawFinish) {
        throw new ApiError(
          receivedAnyFrame
            ? "The response stream ended unexpectedly before the answer finished."
            : "The response stream ended unexpectedly before the answer finished.",
          { code: "stream_closed", retryable: true },
        );
      }
      if (!sawFinish) {
        sawFinish = true;
        yield { type: "finish" };
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw abortedError();
      }
      throw error;
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed/cancelled.
      }
      reader.releaseLock?.();
    }
  }
}
