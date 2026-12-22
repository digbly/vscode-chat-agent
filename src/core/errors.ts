/**
 * Error types for the Digbly API client and gateway.
 */

export interface ApiErrorInit {
  status?: number;
  code?: string;
  retryable?: boolean;
  contextOverflow?: boolean;
  cause?: unknown;
}

/** An error returned by the Digbly API or the gateway transport. */
export class ApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly contextOverflow: boolean;

  constructor(message: string, init: ApiErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable ?? false;
    this.contextOverflow = init.contextOverflow ?? false;
  }
}

/** True for an error produced by an aborted fetch/stream (`AbortError`). */
export function isAbortError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.code === "aborted";
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

const CONTEXT_OVERFLOW_PATTERN =
  /context[_\s-]?(length|window|limit)|maximum context|too many tokens|prompt is too long|input is too long|reduce the length|token limit|exceeds? (the )?(model'?s? )?(maximum )?context|context_length_exceeded|max_tokens.*too large/i;

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);

function statusCode(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) {
      return status;
    }
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number" && Number.isFinite(statusCode)) {
      return statusCode;
    }
  }
  return undefined;
}

function looksRetryable(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.retryable;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as { retryable?: unknown; status?: unknown; name?: unknown };
  if (record.retryable === true) {
    return true;
  }
  const status = statusCode(error);
  if (status !== undefined) {
    return RETRYABLE_STATUSES.has(status) || status >= 500;
  }
  // fetch/undici network failures (TypeError: fetch failed) are transient.
  return record.name === "TypeError" || record.name === "FetchError";
}

function looksContextOverflow(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.contextOverflow;
  }
  if (error && typeof error === "object") {
    const flag = (error as { contextOverflow?: unknown }).contextOverflow;
    if (flag === true) {
      return true;
    }
    const status = statusCode(error);
    if (status !== 400 && status !== 413 && status !== 422) {
      return false;
    }
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" && CONTEXT_OVERFLOW_PATTERN.test(message);
  }
  return false;
}

// Re-exported for the loop and host so they can classify errors structurally
// without importing this module's concrete class.
export function classifyError(error: unknown): {
  retryable: boolean;
  contextOverflow: boolean;
  aborted: boolean;
  status?: number;
  message: string;
} {
  return {
    retryable: looksRetryable(error),
    contextOverflow: looksContextOverflow(error),
    aborted: isAbortError(error),
    status: statusCode(error),
    message: error instanceof Error ? error.message : String(error),
  };
}

interface ParsedErrorBody {
  message?: string;
  code?: string;
  type?: string;
}

/** Extract message/code/type from an OpenAI-style or plain JSON error body. */
export function parseErrorBody(rawBody: string): ParsedErrorBody {
  const text = (rawBody ?? "").trim();
  if (!text) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const nested = record.error;
      if (nested && typeof nested === "object") {
        const inner = nested as Record<string, unknown>;
        return {
          message: typeof inner.message === "string" ? inner.message : undefined,
          code: typeof inner.code === "string" ? inner.code : undefined,
          type: typeof inner.type === "string" ? inner.type : undefined,
        };
      }
      return {
        message:
          typeof record.message === "string"
            ? record.message
            : typeof record.detail === "string"
              ? record.detail
              : undefined,
        code: typeof record.code === "string" ? record.code : undefined,
      };
    }
    if (typeof parsed === "string") {
      return { message: parsed };
    }
  } catch {
    // Not JSON: treat the first 500 characters as the message.
  }
  return { message: text.slice(0, 500) };
}

/**
 * Build an `ApiError` from a non-2xx HTTP response.
 *
 * Maps the gateway's OpenAI error envelope and plain JSON/detail bodies to a
 * readable message, a code, retryability and the context-overflow flag.
 */
export function gatewayErrorMessage(status: number, rawBody: string): ApiError {
  const parsed = parseErrorBody(rawBody);
  const detail = parsed.message?.trim();
  let code = parsed.code?.trim() || undefined;
  if (!code) {
    if (status === 401) {
      code = "unauthorized";
    } else if (status === 402) {
      code = "insufficient_credits";
    } else if (status === 403) {
      code = "forbidden";
    } else if (status === 429) {
      code = "rate_limited";
    } else if (status >= 500) {
      code = "server_error";
    }
  }
  const contextOverflow =
    (status === 400 || status === 413 || status === 422) &&
    !!detail &&
    CONTEXT_OVERFLOW_PATTERN.test(detail);
  const retryable = RETRYABLE_STATUSES.has(status) || status >= 500;
  let message: string;
  if (status === 402 && (code === "insufficient_credits" || !detail)) {
    message = detail || "Insufficient credits for this request.";
  } else if (status === 401) {
    message = detail || "Your Digbly session has expired. Sign in again.";
  } else {
    message = detail || `The request failed with HTTP ${status}.`;
  }
  return new ApiError(message, { status, code, retryable, contextOverflow });
}
