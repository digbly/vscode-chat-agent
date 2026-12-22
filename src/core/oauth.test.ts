import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  LoopbackReceiver,
  OAuthError,
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  pkceChallenge,
  runOAuthSignIn,
} from "./oauth";

describe("PKCE and authorize URL", () => {
  it("computes the RFC 7636 S256 test vector", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(pkceChallenge(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    const pair = createPkcePair();
    expect(pair.verifier).not.toBe(pair.challenge);
    expect(pkceChallenge(pair.verifier)).toBe(pair.challenge);
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });

  it("builds the authorize URL with the expected parameters", () => {
    const url = new URL(
      buildAuthorizeUrl({
        apiBaseUrl: "https://digbly.com/v1",
        clientId: "digbly-vscode",
        redirectUri: "http://127.0.0.1:5555/callback",
        state: "state-123",
        codeChallenge: "challenge-abc",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://digbly.com/v1/oauth/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("digbly-vscode");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5555/callback");
    expect(url.searchParams.get("state")).toBe("state-123");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-abc");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("openid profile email");
  });
});

describe("loopback sign-in flow", () => {
  let server: Server;
  let baseUrl: string;
  let tokenResponses: Array<{ status: number; body: string }>;
  let lastTokenRequest: { body: string; contentType: string } | null;

  beforeAll(async () => {
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      if (request.url === "/oauth/token" && request.method === "POST") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          lastTokenRequest = {
            body: Buffer.concat(chunks).toString("utf8"),
            contentType: String(request.headers["content-type"] ?? ""),
          };
          const next = tokenResponses.shift() ?? { status: 500, body: "{}" };
          response.writeHead(next.status, { "Content-Type": "application/json" });
          response.end(next.body);
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("no address");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    tokenResponses = [];
    lastTokenRequest = null;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Mock browser: follow redirect_uri back to the extension listener. */
  function browserWith(query: (url: URL) => Record<string, string>) {
    return async (authorizeUrl: string): Promise<void> => {
      const parsed = new URL(authorizeUrl);
      const redirectUri = parsed.searchParams.get("redirect_uri")!;
      const state = parsed.searchParams.get("state")!;
      const params = query(parsed);
      const target = new URL(redirectUri);
      target.searchParams.set("state", params.state ?? state);
      if (params.code !== undefined) target.searchParams.set("code", params.code);
      if (params.error !== undefined) target.searchParams.set("error", params.error);
      if (params.error_description !== undefined) target.searchParams.set("error_description", params.error_description);
      await fetch(target.toString());
      // Give the listener a tick to process the request.
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
  }

  it("completes the flow, validates state and exchanges the code with PKCE", async () => {
    tokenResponses = [
      {
        status: 200,
        body: JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", token_type: "bearer", expires_in: 3600 }),
      },
    ];
    const tokens = await runOAuthSignIn({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      openExternal: browserWith(() => ({ code: "auth-code" })),
      timeoutMs: 5_000,
    });
    expect(tokens.accessToken).toBe("access-1");
    expect(tokens.refreshToken).toBe("refresh-1");
    expect(tokens.expiresAt).toBeGreaterThan(Date.now());
    expect(lastTokenRequest?.contentType).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(lastTokenRequest!.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("auth-code");
    expect(form.get("client_id")).toBe("digbly-vscode");
    expect(form.get("redirect_uri")).toBe("http://127.0.0.1:PORT/callback".replace("PORT", new URL(form.get("redirect_uri")!).port));
    expect(form.get("code_verifier")?.length).toBeGreaterThan(20);
  });

  it("rejects a tampered state without exchanging the code", async () => {
    const receiver = new LoopbackReceiver();
    await receiver.start();
    expect(receiver.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    await receiver.close();

    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        openExternal: browserWith(() => ({ code: "auth-code", state: "tampered" })),
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(lastTokenRequest).toBeNull();
  });

  it("maps access_denied and server errors to readable OAuth errors", async () => {
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        openExternal: browserWith(() => ({ error: "access_denied" })),
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: "access_denied" });

    tokenResponses = [{ status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "The sign-in code is invalid or expired." }) }];
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        openExternal: browserWith(() => ({ code: "stale" })),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/invalid or expired/);
  });

  it("times out when the browser never redirects back", async () => {
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        openExternal: async () => undefined,
        timeoutMs: 150,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("exchanges a code directly and surfaces non-JSON responses", async () => {
    tokenResponses = [{ status: 200, body: "not json" }];
    await expect(
      exchangeAuthorizationCode({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        code: "c",
        codeVerifier: "v",
        redirectUri: "http://127.0.0.1:9/callback",
      }),
    ).rejects.toBeInstanceOf(OAuthError);

    tokenResponses = [{ status: 200, body: JSON.stringify({ access_token: "a" }) }];
    const tokens = await exchangeAuthorizationCode({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      code: "c",
      codeVerifier: "v",
      redirectUri: "http://127.0.0.1:9/callback",
    });
    expect(tokens).toEqual({ accessToken: "a", refreshToken: undefined, tokenType: "bearer", expiresAt: undefined });
  });

  it("rejects a tampered error redirect with invalid_state before showing success", async () => {
    let status = 0;
    let page = "";
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        timeoutMs: 5_000,
        openExternal: async (authorizeUrl: string) => {
          const parsed = new URL(authorizeUrl);
          const target = new URL(parsed.searchParams.get("redirect_uri")!);
          target.searchParams.set("error", "access_denied");
          target.searchParams.set("error_description", "Should not be trusted");
          target.searchParams.set("state", "tampered");
          const response = await fetch(target.toString());
          status = response.status;
          page = await response.text();
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(status).toBe(400);
    expect(page).not.toContain("Sign-in complete");
    expect(page).not.toContain("Should not be trusted");
    expect(page).toContain("Sign-in could not be completed");
  });

  it("shows a neutral error page for a validated access_denied redirect", async () => {
    let status = 0;
    let page = "";
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        timeoutMs: 5_000,
        openExternal: async (authorizeUrl: string) => {
          const parsed = new URL(authorizeUrl);
          const target = new URL(parsed.searchParams.get("redirect_uri")!);
          target.searchParams.set("error", "access_denied");
          target.searchParams.set("state", parsed.searchParams.get("state")!);
          const response = await fetch(target.toString());
          status = response.status;
          page = await response.text();
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      }),
    ).rejects.toMatchObject({ code: "access_denied" });
    expect(status).toBe(400);
    expect(page).not.toContain("Sign-in complete");
    expect(page).toContain("Sign-in was not completed");
  });

  it("prefers the OAuth error_description over raw JSON for token exchange failures", async () => {
    tokenResponses = [
      { status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "The sign-in code is invalid or expired." }) },
    ];
    await expect(
      exchangeAuthorizationCode({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        code: "stale",
        codeVerifier: "v",
        redirectUri: "http://127.0.0.1:9/callback",
      }),
    ).rejects.toMatchObject({ code: "invalid_grant", message: "The sign-in code is invalid or expired." });
  });

  it("cancels an in-progress sign-in through the abort signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runOAuthSignIn({
        apiBaseUrl: baseUrl,
        clientId: "digbly-vscode",
        openExternal: async () => undefined,
        signal: controller.signal,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
  });
});
