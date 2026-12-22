import { describe, expect, it } from "vitest";

import { DEFAULT_API_BASE_URL, ConfigError, normalizeApiBaseUrl } from "./config";
import { ApiError, classifyError, gatewayErrorMessage, isAbortError, parseErrorBody } from "./errors";

describe("normalizeApiBaseUrl", () => {
  it("normalizes valid URLs", () => {
    expect(normalizeApiBaseUrl("")).toBe(DEFAULT_API_BASE_URL);
    expect(normalizeApiBaseUrl("   ")).toBe(DEFAULT_API_BASE_URL);
    expect(normalizeApiBaseUrl("https://digbly.com")).toBe("https://digbly.com/v1");
    expect(normalizeApiBaseUrl("https://digbly.com/")).toBe("https://digbly.com/v1");
    expect(normalizeApiBaseUrl("https://digbly.com/v1/")).toBe("https://digbly.com/v1");
    expect(normalizeApiBaseUrl("https://digbly.com/api/v1")).toBe("https://digbly.com/api/v1");
    expect(normalizeApiBaseUrl("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeApiBaseUrl("http://localhost:8000/v1")).toBe("http://localhost:8000/v1");
    expect(normalizeApiBaseUrl("http://[::1]:8000/v1")).toBe("http://[::1]:8000/v1");
    expect(normalizeApiBaseUrl("  https://digbly.com/v1  ")).toBe("https://digbly.com/v1");
  });

  it("rejects unsafe or malformed URLs", () => {
    expect(() => normalizeApiBaseUrl("not a url")).toThrow(ConfigError);
    expect(() => normalizeApiBaseUrl("ftp://digbly.com/v1")).toThrow(/http or https/);
    expect(() => normalizeApiBaseUrl("http://digbly.com/v1")).toThrow(/HTTPS/);
    expect(() => normalizeApiBaseUrl("http://10.0.0.5:8000/v1")).toThrow(/HTTPS/);
    expect(() => normalizeApiBaseUrl("https://user:pass@digbly.com/v1")).toThrow(/credentials/);
    expect(() => normalizeApiBaseUrl("https://digbly.com/v1?x=1")).toThrow(/query string/);
    expect(() => normalizeApiBaseUrl("https://digbly.com/v1#frag")).toThrow(/query string or fragment/);
  });
});

describe("error mapping", () => {
  it("parses OpenAI-style, plain and non-JSON error bodies", () => {
    expect(parseErrorBody('{"error":{"message":"Bad key","code":"invalid","type":"auth"}}')).toEqual({
      message: "Bad key",
      code: "invalid",
      type: "auth",
    });
    expect(parseErrorBody('{"detail":"Not found"}')).toEqual({ message: "Not found", code: undefined });
    expect(parseErrorBody("plain failure")).toEqual({ message: "plain failure" });
    expect(parseErrorBody("")).toEqual({});
  });

  it("maps statuses to codes, retryability and context overflow", () => {
    const unauthorized = gatewayErrorMessage(401, '{"detail":"Token expired"}');
    expect(unauthorized).toBeInstanceOf(ApiError);
    expect(unauthorized).toMatchObject({ status: 401, code: "unauthorized", retryable: false });
    expect(unauthorized.message).toBe("Token expired");

    const credits = gatewayErrorMessage(402, '{"error":{"message":"You need more credits","code":"insufficient_credits"}}');
    expect(credits).toMatchObject({ status: 402, code: "insufficient_credits", retryable: false });
    expect(credits.message).toContain("more credits");

    const rate = gatewayErrorMessage(429, "");
    expect(rate).toMatchObject({ status: 429, code: "rate_limited", retryable: true });

    const server = gatewayErrorMessage(503, '{"error":{"message":"upstream down"}}');
    expect(server).toMatchObject({ status: 503, retryable: true });

    const overflow = gatewayErrorMessage(400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens","code":"context_length_exceeded"}}');
    expect(overflow.contextOverflow).toBe(true);
    expect(overflow.retryable).toBe(false);

    const bad = gatewayErrorMessage(400, '{"error":{"message":"Unknown model"}}');
    expect(bad.contextOverflow).toBe(false);
  });

  it("classifies errors structurally and detects aborts", () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isAbortError(abort)).toBe(true);
    expect(isAbortError(new ApiError("cancelled", { code: "aborted" }))).toBe(true);
    expect(isAbortError(new Error("x"))).toBe(false);

    const network = new TypeError("fetch failed");
    expect(classifyError(network)).toMatchObject({ retryable: true, contextOverflow: false, aborted: false });

    expect(classifyError(new ApiError("x", { status: 400, contextOverflow: true }))).toMatchObject({
      retryable: false,
      contextOverflow: true,
    });
  });
});
