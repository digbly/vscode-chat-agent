import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { AuthService, parseUser, type TokenStorage } from "./auth";
import { ApiError } from "./errors";

class MemoryStorage implements TokenStorage {
  value: string | undefined;
  cleared = 0;
  async read(): Promise<string | undefined> {
    return this.value;
  }
  async write(value: string): Promise<void> {
    this.value = value;
  }
  async clear(): Promise<void> {
    this.cleared += 1;
    this.value = undefined;
  }
}

describe("parseUser", () => {
  it("maps the profile payload", () => {
    expect(parseUser({ id: "u1", email: "a@b.c", full_name: "Ada" })).toEqual({ id: "u1", email: "a@b.c", fullName: "Ada" });
    expect(parseUser({ id: "u1", email: "a@b.c", full_name: null })).toEqual({ id: "u1", email: "a@b.c", fullName: undefined });
    expect(() => parseUser({})).toThrow(ApiError);
    expect(() => parseUser(null)).toThrow(ApiError);
  });
});

describe("AuthService", () => {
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

  function service(storage = new MemoryStorage(), now = () => Date.now()) {
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async () => undefined,
      now,
    });
    return { auth, storage };
  }

  it("loads persisted tokens and treats corrupt storage as signed out", async () => {
    const storage = new MemoryStorage();
    storage.value = JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 });
    const { auth } = service(storage);
    expect(auth.isSignedIn()).toBe(false);
    const tokens = await auth.init();
    expect(tokens?.accessToken).toBe("a");
    expect(auth.isSignedIn()).toBe(true);
    expect(await auth.getAccessToken()).toBe("a");

    storage.value = "{bad json";
    const second = service(storage);
    expect(await second.auth.init()).toBeNull();
    expect(storage.value).toBeUndefined();
    expect(storage.cleared).toBeGreaterThan(0);
  });

  it("refreshes an expired token, rotates the pair and passes the client id", async () => {
    const storage = new MemoryStorage();
    const { auth } = service(storage);
    await auth.setTokensForTest({ accessToken: "old", refreshToken: "refresh-1", expiresAt: Date.now() - 10_000 });
    handler = (url, _request, body, response) => {
      if (url === "/v1/oauth/token") {
        const form = new URLSearchParams(body);
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("refresh-1");
        expect(form.get("client_id")).toBe("digbly-vscode");
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ access_token: "new-access", refresh_token: "refresh-2", token_type: "bearer", expires_in: 3600 }));
        return;
      }
      response.writeHead(404);
      response.end();
    };
    expect(await auth.getAccessToken()).toBe("new-access");
    expect(auth.getStoredTokens()).toMatchObject({ accessToken: "new-access", refreshToken: "refresh-2" });
    expect(JSON.parse(storage.value!)).toMatchObject({ accessToken: "new-access", refreshToken: "refresh-2" });
  });

  it("deduplicates concurrent refreshes", async () => {
    const storage = new MemoryStorage();
    const { auth } = service(storage);
    await auth.setTokensForTest({ accessToken: "old", refreshToken: "refresh-1", expiresAt: Date.now() - 10_000 });
    handler = (url, _request, _body, response) => {
      if (url === "/v1/oauth/token") {
        setTimeout(() => {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ access_token: "new-access", refresh_token: "refresh-2", expires_in: 3600 }));
        }, 20);
        return;
      }
      response.writeHead(404);
      response.end();
    };
    const [first, second] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    expect(first).toBe("new-access");
    expect(second).toBe("new-access");
    expect(requests.filter((entry) => entry.url === "/v1/oauth/token")).toHaveLength(1);
  });

  it("clears the session on an invalid refresh grant but keeps it on a server outage", async () => {
    const storage = new MemoryStorage();
    const { auth } = service(storage);
    await auth.setTokensForTest({ accessToken: "old", refreshToken: "revoked", expiresAt: Date.now() - 10_000 });
    handler = (_url, _request, _body, response) => {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }));
    };
    expect(await auth.refreshAccessToken()).toBeNull();
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();

    await auth.setTokensForTest({ accessToken: "old", refreshToken: "refresh", expiresAt: Date.now() - 10_000 });
    handler = (_url, _request, _body, response) => {
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "upstream down" } }));
    };
    await expect(auth.refreshAccessToken()).rejects.toMatchObject({ status: 503, retryable: true });
    expect(auth.isSignedIn()).toBe(true);
  });

  it("fetches the profile and refreshes once on 401", async () => {
    const { auth } = service();
    await auth.setTokensForTest({ accessToken: "stale", refreshToken: "refresh-1", expiresAt: Date.now() + 3600_000 });
    let meCalls = 0;
    handler = (url, request, _body, response) => {
      if (url === "/v1/auth/me") {
        meCalls += 1;
        if (request.headers.authorization === "Bearer stale") {
          response.writeHead(401, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ detail: "expired" }));
          return;
        }
        expect(request.headers.authorization).toBe("Bearer fresh");
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "u1", email: "a@b.c", full_name: "Ada" }));
        return;
      }
      if (url === "/v1/oauth/token") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ access_token: "fresh", refresh_token: "refresh-2", expires_in: 3600 }));
        return;
      }
      response.writeHead(404);
      response.end();
    };
    const user = await auth.getUser();
    expect(user).toEqual({ id: "u1", email: "a@b.c", fullName: "Ada" });
    expect(meCalls).toBe(2);
  });

  it("signs out: revokes the refresh token best-effort and always clears local tokens", async () => {
    const storage = new MemoryStorage();
    const { auth } = service(storage);
    await auth.setTokensForTest({ accessToken: "a", refreshToken: "r" });
    handler = (url, _request, body, response) => {
      if (url === "/v1/auth/logout") {
        expect(JSON.parse(body)).toEqual({ refresh_token: "r" });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ message: "Logged out" }));
        return;
      }
      response.writeHead(404);
      response.end();
    };
    await auth.signOut();
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();

    await auth.setTokensForTest({ accessToken: "a", refreshToken: "r2" });
    // Server unreachable: local sign-out still completes.
    handler = (_url, _request, _body, response) => {
      response.destroy();
    };
    await auth.signOut();
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();
  });

  it("maps network failures from getAccessToken refresh to a retryable ApiError", async () => {
    const storage = new MemoryStorage();
    const auth = new AuthService({
      apiBaseUrl: "http://127.0.0.1:9/v1",
      clientId: "digbly-vscode",
      storage,
      openExternal: async () => undefined,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await auth.setTokensForTest({ accessToken: "old", refreshToken: "r", expiresAt: Date.now() - 10_000 });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "network_error", retryable: true });
    expect(auth.isSignedIn()).toBe(true);
  });

  it("signIn runs the OAuth flow, persists tokens and returns the profile", async () => {
    const storage = new MemoryStorage();
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async (authorizeUrl: string) => {
        const parsed = new URL(authorizeUrl);
        const redirect = new URL(parsed.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "code-1");
        redirect.searchParams.set("state", parsed.searchParams.get("state")!);
        await fetch(redirect.toString());
      },
      timeoutMs: 3_000,
    });
    handler = (url, request, body, response) => {
      if (url === "/v1/oauth/token") {
        expect(new URLSearchParams(body).get("code")).toBe("code-1");
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 }));
        return;
      }
      if (url === "/v1/auth/me") {
        expect(request.headers.authorization).toBe("Bearer access-1");
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "u1", email: "a@b.c" }));
        return;
      }
      response.writeHead(404);
      response.end();
    };
    const user = await auth.signIn();
    expect(user).toEqual({ id: "u1", email: "a@b.c", fullName: undefined });
    expect(auth.isSignedIn()).toBe(true);
    expect(JSON.parse(storage.value!)).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" });
  });

  it("keeps fresh tokens when the profile call fails transiently but drops them on 401", async () => {
    const storage = new MemoryStorage();
    let profileMode: "network" | "unauthorized" = "network";
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async (authorizeUrl: string) => {
        const parsed = new URL(authorizeUrl);
        const redirect = new URL(parsed.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "code-transient");
        redirect.searchParams.set("state", parsed.searchParams.get("state")!);
        await fetch(redirect.toString());
      },
      timeoutMs: 3_000,
      fetchImpl: async (resource, init) => {
        const url = typeof resource === "string" ? resource : resource instanceof URL ? resource.toString() : resource.url;
        if (url.endsWith("/v1/auth/me")) {
          if (profileMode === "network") {
            throw new TypeError("fetch failed");
          }
          return new Response(JSON.stringify({ detail: "unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        return fetch(resource, init);
      },
    });
    handler = (url, _request, body, response) => {
      if (url === "/v1/oauth/token") {
        if (new URLSearchParams(body).get("grant_type") === "refresh_token") {
          response.writeHead(400, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ access_token: "access-t1", refresh_token: "refresh-t1", expires_in: 3600 }));
        return;
      }
      response.writeHead(404);
      response.end();
    };

    await expect(auth.signIn()).rejects.toThrow(/Could not reach/);
    expect(auth.isSignedIn()).toBe(true);
    expect(storage.value).toContain("access-t1");

    // A revoked session (401 + failed refresh) drops the stored tokens.
    profileMode = "unauthorized";
    await expect(auth.signIn()).rejects.toThrow();
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();
  });

  it("adopts a rotated pair from another window instead of clearing the shared secret", async () => {
    const storage = new MemoryStorage();
    const expired = { accessToken: "old-access", refreshToken: "refresh-r1", tokenType: "bearer", expiresAt: Date.now() - 60_000 };
    storage.value = JSON.stringify(expired);
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async () => undefined,
    });
    expect(await auth.init()).toMatchObject({ accessToken: "old-access" });
    // Another VS Code window rotated R1 -> R2 in the shared SecretStorage.
    const rotated = { accessToken: "new-access", refreshToken: "refresh-r2", tokenType: "bearer", expiresAt: Date.now() + 3_600_000 };
    storage.value = JSON.stringify(rotated);
    handler = (_url, _request, _body, response) => {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant", error_description: "stale refresh token" }));
    };
    const token = await auth.refreshAccessToken();
    expect(token).toBe("new-access");
    expect(auth.getStoredTokens()?.refreshToken).toBe("refresh-r2");
    expect(JSON.parse(storage.value!)).toMatchObject({ refreshToken: "refresh-r2" });
  });

  it("reports session loss only when the failed refresh token is still the stored one", async () => {
    const storage = new MemoryStorage();
    storage.value = JSON.stringify({
      accessToken: "old-access",
      refreshToken: "refresh-r1",
      tokenType: "bearer",
      expiresAt: Date.now() - 60_000,
    });
    let lost = 0;
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async () => undefined,
      onSessionLost: () => {
        lost += 1;
      },
    });
    await auth.init();
    handler = (_url, _request, _body, response) => {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant" }));
    };
    expect(await auth.refreshAccessToken()).toBeNull();
    expect(lost).toBe(1);
    expect(auth.isSignedIn()).toBe(false);
    expect(storage.value).toBeUndefined();
  });

  it("cancels browser sign-in through the abort signal and persists nothing", async () => {
    const storage = new MemoryStorage();
    const auth = new AuthService({
      apiBaseUrl: baseUrl,
      clientId: "digbly-vscode",
      storage,
      openExternal: async () => undefined,
      timeoutMs: 3_000,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(auth.signIn({ signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(storage.value).toBeUndefined();
    expect(auth.isSignedIn()).toBe(false);
  });
});
