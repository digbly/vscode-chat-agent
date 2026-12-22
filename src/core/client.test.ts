import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { AuthService, type StoredTokens, type TokenStorage } from "./auth";
import { DigblyClient, parseModelInfo, serializeMessage } from "./client";
import { ApiError } from "./errors";
import type { ChatRequest, GatewayEvent } from "./agent/types";

class MemoryStorage implements TokenStorage {
  value: string | undefined;
  async read(): Promise<string | undefined> {
    return this.value;
  }
  async write(value: string): Promise<void> {
    this.value = value;
  }
  async clear(): Promise<void> {
    this.value = undefined;
  }
}

async function makeAuth(tokens: StoredTokens | null, apiBaseUrl: string, storage = new MemoryStorage()) {
  const auth = new AuthService({
    apiBaseUrl,
    clientId: "digbly-vscode",
    storage,
    openExternal: async () => undefined,
  });
  if (tokens) {
    storage.value = JSON.stringify(tokens);
  }
  await auth.init();
  return { auth, storage };
}

describe("model parsing and message serialization", () => {
  it("parses model metadata with safe defaults", () => {
    expect(parseModelInfo({ id: " digbly/gpt ", alias: " GPT ", context_window: 128000, max_tokens: 8192, reasoning_levels: ["high", "low", "bogus"], vision: false })).toEqual({
      id: "digbly/gpt",
      alias: "GPT",
      contextWindow: 128000,
      maxTokens: 8192,
      reasoningLevels: ["low", "high"],
      vision: false,
    });
    expect(parseModelInfo({ id: "digbly/x" })).toMatchObject({ alias: "", reasoningLevels: [], vision: true });
    expect(parseModelInfo({})).toBeNull();
    expect(parseModelInfo({ id: "" })).toBeNull();
    expect(parseModelInfo({ id: "m", context_window: -1, max_tokens: 1.5 })).toMatchObject({ contextWindow: undefined, maxTokens: undefined });
  });

  it("serializes messages for the wire and strips local reasoning", () => {
    const assistant = serializeMessage({
      role: "assistant",
      content: null,
      reasoning: "secret thinking that must stay local",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    expect(assistant).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    expect(JSON.stringify(assistant)).not.toContain("secret thinking");
    expect(serializeMessage({ role: "assistant", content: "", reasoning: "r" })).toEqual({ role: "assistant", content: "" });
    expect(serializeMessage({ role: "tool", tool_call_id: "c1", content: "ok" })).toEqual({ role: "tool", content: "ok", tool_call_id: "c1" });
    const userImage = serializeMessage({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA", detail: "low" } },
      ],
    });
    expect(userImage).toEqual({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA", detail: "low" } },
      ],
    });
  });
});

describe("DigblyClient against a local server", () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ url: string; method: string; headers: IncomingMessage["headers"]; body: string }>;
  let handler: (url: string, request: IncomingMessage, body: string, response: ServerResponse) => void;

  beforeAll(async () => {
    requests = [];
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ url: request.url ?? "", method: request.method ?? "", headers: request.headers, body });
        handler(request.url ?? "", request, body, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("no address");
    }
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(() => {
    requests = [];
    handler = (_url, _request, _body, response) => {
      response.writeHead(404);
      response.end();
    };
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function clientWith(tokens: StoredTokens | null = { accessToken: "token-1", expiresAt: Date.now() + 3600_000 }) {
    const { auth, storage } = await makeAuth(tokens, baseUrl);
    return { client: new DigblyClient({ apiBaseUrl: baseUrl, auth }), auth, storage };
  }

  async function collectStream(client: DigblyClient, request: ChatRequest): Promise<GatewayEvent[]> {
    const events: GatewayEvent[] = [];
    for await (const event of client.streamChat(request)) {
      events.push(event);
    }
    return events;
  }

  it("lists models with auth and parses the OpenAI-style envelope", async () => {
    handler = (_url, _request, _body, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "digbly/gpt", alias: "GPT", context_window: 100000, max_tokens: 4096, reasoning_levels: ["low", "high"], vision: true },
            { id: "bad" },
            { not: "a model" },
          ],
        }),
      );
    };
    const { client } = await clientWith();
    const models = await client.listModels();
    // Entries without a string id are skipped; a minimal {id} entry is accepted.
    expect(models.map((model) => model.id)).toEqual(["digbly/gpt", "bad"]);
    expect(requests[0]!.headers.authorization).toBe("Bearer token-1");
    expect(requests[0]!.url).toBe("/v1/models");
  });

  it("streams text, reasoning, tool-call fragments, usage and finish across chunk boundaries", async () => {
    handler = (url, request, _body, response) => {
      if (url !== "/v1/chat/completions" || request.method !== "POST") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const frames = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "thinking " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hel" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "lo" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read", arguments: '{"pa' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      // Write in small chunks that split frames and UTF-8-safe ASCII boundaries.
      let offset = 0;
      const step = () => {
        if (offset >= frames.length) {
          response.end();
          return;
        }
        const slice = frames.slice(offset, offset + 17);
        offset += 17;
        response.write(slice);
        setTimeout(step, 1);
      };
      step();
    };
    const { client } = await clientWith();
    const events = await collectStream(client, {
      model: "digbly/gpt",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read", description: "r", parameters: { type: "object" } } }],
      reasoningEffort: "high",
      conversationId: "conv-1",
    });
    expect(events.filter((event) => event.type === "text").map((event) => (event as { text: string }).text)).toEqual(["Hel", "lo"]);
    expect(events.filter((event) => event.type === "reasoning").map((event) => (event as { text: string }).text)).toEqual(["thinking "]);
    const toolFragments = events.filter((event) => event.type === "tool_call") as Array<Extract<GatewayEvent, { type: "tool_call" }>>;
    expect(toolFragments).toHaveLength(2);
    expect(toolFragments[0]).toMatchObject({ index: 0, id: "call-1", name: "read", argumentsDelta: '{"pa' });
    expect(toolFragments[1]).toMatchObject({ index: 0, argumentsDelta: 'th":"a.ts"}' });
    expect(events.find((event) => event.type === "usage")).toMatchObject({ usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 } });
    expect(events.filter((event) => event.type === "finish")).toEqual([{ type: "finish", finishReason: "tool_calls" }]);
    expect(events.at(-1)!.type).toBe("finish");

    const sent = JSON.parse(requests[0]!.body);
    expect(sent).toMatchObject({ model: "digbly/gpt", stream: true, reasoning_effort: "high" });
    expect(sent.tools).toHaveLength(1);
    expect(requests[0]!.headers["x-client-type"]).toBe("desktop");
    expect(requests[0]!.headers["x-conversation-id"]).toBe("conv-1");
    expect(requests[0]!.headers.authorization).toBe("Bearer token-1");
  });

  it("throws a retryable stream_closed error when the stream ends without [DONE] or a finish reason", async () => {
    handler = (_url, _request, _body, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`);
      response.end();
    };
    const { client } = await clientWith();
    await expect(collectStream(client, { model: "m", messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      code: "stream_closed",
      retryable: true,
    });
  });

  it("accepts a finish reason without [DONE]", async () => {
    handler = (_url, _request, _body, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
      );
      response.end();
    };
    const { client } = await clientWith();
    const events = await collectStream(client, { model: "m", messages: [{ role: "user", content: "hi" }] });
    expect(events.map((event) => event.type)).toEqual(["text", "finish"]);
  });

  it("maps non-2xx responses to ApiError (402 credits, 400 overflow, 503 retryable)", async () => {
    const cases: Array<{ status: number; body: string; expected: Record<string, unknown> }> = [
      { status: 402, body: JSON.stringify({ error: { message: "Not enough credits", code: "insufficient_credits" } }), expected: { status: 402, code: "insufficient_credits", retryable: false } },
      { status: 400, body: JSON.stringify({ error: { message: "context_length_exceeded: maximum context length is 8192", code: "context_length_exceeded" } }), expected: { status: 400, contextOverflow: true } },
      { status: 503, body: JSON.stringify({ error: { message: "upstream down" } }), expected: { status: 503, retryable: true } },
    ];
    const { client } = await clientWith();
    for (const entry of cases) {
      handler = (_url, _request, _body, response) => {
        response.writeHead(entry.status, { "Content-Type": "application/json" });
        response.end(entry.body);
      };
      await expect(
        collectStream(client, { model: "m", messages: [{ role: "user", content: "hi" }] }),
      ).rejects.toMatchObject(entry.expected);
      expect(requests.at(-1)!.headers.authorization).toBe("Bearer token-1");
    }
  });

  it("refreshes once on 401 and retries the request", async () => {
    const { client, storage } = await clientWith({ accessToken: "expired-token", refreshToken: "refresh-1" });
    handler = (url, request, _body, response) => {
      if (url === "/v1/oauth/token") {
        const form = new URLSearchParams(_body);
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("refresh-1");
        expect(form.get("client_id")).toBe("digbly-vscode");
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ access_token: "fresh-token", refresh_token: "refresh-2", token_type: "bearer", expires_in: 3600 }));
        return;
      }
      if (request.headers.authorization === "Bearer expired-token") {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ detail: "Token expired" }));
        return;
      }
      expect(request.headers.authorization).toBe("Bearer fresh-token");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "digbly/gpt" }] }));
    };
    const models = await client.listModels();
    expect(models.map((model) => model.id)).toEqual(["digbly/gpt"]);
    expect(JSON.parse(storage.value!)).toMatchObject({ accessToken: "fresh-token", refreshToken: "refresh-2" });
    expect(requests.map((entry) => entry.url)).toEqual(["/v1/models", "/v1/oauth/token", "/v1/models"]);
  });

  it("signs out cleanly when refresh is rejected (invalid_grant)", async () => {
    const { client, storage, auth } = await clientWith({ accessToken: "expired-token", refreshToken: "revoked" });
    handler = (url, _request, _body, response) => {
      if (url === "/v1/oauth/token") {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_grant", error_description: "Invalid refresh token" }));
        return;
      }
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ detail: "Token expired" }));
    };
    await expect(client.listModels()).rejects.toBeInstanceOf(ApiError);
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();
  });
});
