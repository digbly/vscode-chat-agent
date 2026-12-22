/**
 * OAuth2 authorization code + PKCE (S256) sign-in for the VS Code extension.
 *
 * The extension is a public client: it binds an ephemeral loopback listener on
 * 127.0.0.1, opens the Digbly sign-in page in the system browser, and receives
 * the one-time code on `/callback`. The authorization code is exchanged with
 * the PKCE verifier for an access + refresh token pair.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gatewayErrorMessage, parseErrorBody } from "./errors";

export const DEFAULT_OAUTH_SCOPE = "openid profile email";
export const DEFAULT_REDIRECT_PATH = "/callback";
/** Upper bound for the token exchange after the browser redirect arrives. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;
export const DEFAULT_OAUTH_TIMEOUT_MS = 300_000;

export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch milliseconds when the access token stops being valid. */
  expiresAt?: number;
}

export class OAuthError extends Error {
  readonly code: string;

  constructor(message: string, code = "oauth_error") {
    super(message);
    this.name = "OAuthError";
    this.code = code;
  }
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Generate a PKCE code verifier and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/** Generate an unguessable `state` value for CSRF protection. */
export function generateState(): string {
  return base64url(randomBytes(32));
}

/** Return the Digbly sign-in URL for the given authorization request. */
export function buildAuthorizeUrl(options: {
  apiBaseUrl: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    code_challenge: options.codeChallenge,
    code_challenge_method: "S256",
    scope: options.scope ?? DEFAULT_OAUTH_SCOPE,
  });
  return `${options.apiBaseUrl.replace(/\/+$/, "")}/oauth/authorize?${params.toString()}`;
}

/** Read the token endpoint's JSON body into `StoredTokens`. */
export function parseTokenPayload(payload: unknown, now = Date.now()): StoredTokens {
  if (!payload || typeof payload !== "object") {
    throw new OAuthError("The Digbly server returned an invalid token response.", "invalid_token_response");
  }
  const record = payload as Record<string, unknown>;
  const accessToken = record.access_token;
  if (typeof accessToken !== "string" || !accessToken) {
    throw new OAuthError("The Digbly server did not return an access token.", "invalid_token_response");
  }
  const expiresIn = typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
    ? record.expires_in
    : undefined;
  return {
    accessToken,
    refreshToken: typeof record.refresh_token === "string" && record.refresh_token ? record.refresh_token : undefined,
    tokenType: typeof record.token_type === "string" && record.token_type ? record.token_type : "bearer",
    expiresAt: expiresIn !== undefined ? now + Math.max(0, expiresIn) * 1000 : undefined,
  };
}

/** One-shot loopback listener that waits for the OAuth redirect. */
function safeStateEqual(actual: string, expected: string | undefined): boolean {
  if (!expected) {
    return false;
  }
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class LoopbackReceiver {
  private server: Server | null = null;
  private redirectPath: string;
  private expectedState: string | undefined;
  private pendingResolve: ((query: Record<string, string> | null) => void) | null = null;
  private received: Record<string, string> | null = null;
  private closed = false;

  constructor(options: { redirectPath?: string; expectedState?: string } = {}) {
    const cleaned = (options.redirectPath ?? DEFAULT_REDIRECT_PATH).trim();
    this.redirectPath = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
    this.expectedState = options.expectedState;
  }

  get redirectUri(): string {
    const address = this.server?.address();
    if (!address || typeof address === "string") {
      throw new OAuthError("The sign-in listener is not ready.", "listener_not_ready");
    }
    return `http://127.0.0.1:${address.port}${this.redirectPath}`;
  }

  /** Bind an ephemeral loopback port and begin listening. */
  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    const server = createServer((request, response) => this.handle(request, response));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    let pathname = "/";
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
      pathname = url.pathname;
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Bad request");
      return;
    }
    if (pathname !== this.redirectPath) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    // Validate `state` before showing any outcome to the browser. A tampered
    // or stale redirect cannot report success, and an error is only shown as
    // the server's answer when it belongs to this sign-in attempt.
    const stateOk =
      this.expectedState !== undefined && safeStateEqual(query.state ?? "", this.expectedState);
    const error = (query.error ?? "").trim();
    const hasCode = Boolean((query.code ?? "").trim());

    if (!stateOk) {
      this.respond(response, 400, "Sign-in could not be completed. You can close this window and return to VS Code.");
    } else if (error || !hasCode) {
      this.respond(response, 400, "Sign-in was not completed. You can close this window and return to VS Code.");
    } else {
      this.respond(
        response,
        200,
        "Sign-in complete. You can close this window and return to VS Code.",
      );
    }
    this.received = query;
    const resolve = this.pendingResolve;
    this.pendingResolve = null;
    if (resolve) {
      resolve(query);
    }
    void this.close();
  }

  private respond(response: ServerResponse, status: number, message: string): void {
    const body = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Digbly</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:90vh;margin:0">
<div style="text-align:center"><h2>Digbly</h2><p>${message}</p></div>
</body></html>`;
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      Connection: "close",
      "Cache-Control": "no-store",
    });
    response.end(body);
  }

  /** Wait for the redirect query; returns `null` on cancel/abort. */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<Record<string, string> | null> {
    if (this.received) {
      return Promise.resolve(this.received);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: Record<string, string> | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pendingResolve = null;
        resolve(value);
      };
      const timer = setTimeout(() => {
        void this.close();
        finish(null);
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        void this.close();
        finish(null);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingResolve = (query) => finish(query);
    });
  }

  /** Stop listening; safe to call more than once. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }).catch(() => undefined);
    }
  }
}

/** Exchange an authorization code for tokens (form-encoded `POST /oauth/token`). */
export async function exchangeAuthorizationCode(options: {
  apiBaseUrl: string;
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<StoredTokens> {
  const fetchFn = options.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    code_verifier: options.codeVerifier,
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
  });
  // The token exchange is bounded separately from the browser wait so a
  // stalled server cannot leave a sign-in hanging forever.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), TOKEN_EXCHANGE_TIMEOUT_MS);
  timer.unref?.();
  let response: Response;
  try {
    response = await fetchFn(`${options.apiBaseUrl.replace(/\/+$/, "")}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: controller.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw new OAuthError("Sign-in was cancelled.", "cancelled");
    }
    if (controller.signal.aborted) {
      throw new OAuthError("The Digbly server did not answer the sign-in exchange in time. Please try again.", "timeout");
    }
    throw new OAuthError(
      `Could not reach the Digbly server: ${error instanceof Error ? error.message : String(error)}`,
      "network_error",
    );
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
  let raw = await response.text();
  if (!response.ok) {
    // OAuth errors use `{ error, error_description }`; prefer the readable
    // description over the raw JSON body.
    let detail = "";
    let code = "";
    try {
      const payload = JSON.parse(raw) as { error?: unknown; error_description?: unknown };
      if (payload && typeof payload === "object") {
        if (typeof payload.error_description === "string") {
          detail = payload.error_description.trim();
        }
        if (typeof payload.error === "string") {
          code = payload.error;
        }
      }
    } catch {
      // Fall through to the shared parser for non-OAuth error bodies.
    }
    if (!detail) {
      const parsed = parseErrorBody(raw);
      detail = parsed.message || raw.trim().slice(0, 300);
      code = code || parsed.code || "";
    }
    throw new OAuthError(
      detail || "The sign-in code could not be exchanged for a session.",
      code || `http_${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new OAuthError("The Digbly server returned an invalid token response.", "invalid_token_response");
  }
  return parseTokenPayload(payload);
}

/**
 * Run one interactive sign-in: bind the loopback listener, hand the authorize
 * URL to `openExternal`, wait for the redirect, validate `state` and exchange
 * the code for tokens.
 */
export async function runOAuthSignIn(options: {
  apiBaseUrl: string;
  clientId: string;
  openExternal: (url: string) => Promise<void> | void;
  signal?: AbortSignal;
  timeoutMs?: number;
  redirectPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<StoredTokens> {
  const state = generateState();
  const receiver = new LoopbackReceiver({ redirectPath: options.redirectPath, expectedState: state });
  const { verifier, challenge } = createPkcePair();
  try {
    await receiver.start();
    // Capture the redirect URI before the callback handler closes the listener.
    const redirectUri = receiver.redirectUri;
    const authorizeUrl = buildAuthorizeUrl({
      apiBaseUrl: options.apiBaseUrl,
      clientId: options.clientId,
      redirectUri,
      state,
      codeChallenge: challenge,
    });
    // Wait for the callback before opening the browser so a fast redirect is
    // never missed; the wait promise starts listening immediately.
    const waiting = receiver.wait(options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS, options.signal);
    await options.openExternal(authorizeUrl);
    const query = await waiting;
    if (options.signal?.aborted) {
      throw new OAuthError("Sign-in was cancelled.", "cancelled");
    }
    if (query === null) {
      throw new OAuthError("Timed out waiting for confirmation in the browser. Please try again.", "timeout");
    }
    // Validate `state` before trusting any other parameter from the redirect.
    if (!safeStateEqual(query.state ?? "", state)) {
      throw new OAuthError("The sign-in response is invalid. Please try again.", "invalid_state");
    }
    const error = (query.error ?? "").trim();
    if (error) {
      if (error === "access_denied") {
        throw new OAuthError("You cancelled sign-in in the browser.", "access_denied");
      }
      const detail = (query.error_description ?? "").trim() || error;
      throw new OAuthError(`The server rejected sign-in: ${detail}`, error);
    }
    const code = (query.code ?? "").trim();
    if (!code) {
      throw new OAuthError("The server did not return a sign-in code.", "missing_code");
    }
    return await exchangeAuthorizationCode({
      apiBaseUrl: options.apiBaseUrl,
      clientId: options.clientId,
      code,
      codeVerifier: verifier,
      redirectUri,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });
  } finally {
    await receiver.close();
  }
}

/** Helper for tests: compute the S256 challenge of a verifier. */
export function pkceChallenge(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

/** Re-exported so callers that need an OAuth HTTP error can build one. */
export { gatewayErrorMessage };
