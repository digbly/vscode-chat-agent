/**
 * Session and token management for the Digbly API.
 *
 * Tokens live in an injected `TokenStorage` (VS Code `SecretStorage` in the
 * host, an in-memory map in tests). Access tokens are refreshed transparently
 * before expiry or on a `401`; refresh failures clear the session. Token values
 * are never logged.
 */

import { ApiError, gatewayErrorMessage } from "./errors";
import { DEFAULT_OAUTH_TIMEOUT_MS, parseTokenPayload, runOAuthSignIn, type StoredTokens } from "./oauth";
import { normalizeApiBaseUrl } from "./config";
import type { UserInfo } from "../shared/types";

export type { StoredTokens };

export interface TokenStorage {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

export interface AuthServiceOptions {
  apiBaseUrl: string;
  clientId: string;
  storage: TokenStorage;
  openExternal: (url: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  redirectPath?: string;
  now?: () => number;
}

const EXPIRY_MARGIN_MS = 60_000;

function decodeJwtExpiry(token: string): number | undefined {
  // The access token is a JWT; reading `exp` avoids treating a non-expiring or
  // mis-reporting token as expired when `expires_in` is absent.
  const parts = token.split(".");
  if (parts.length !== 3) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredTokens(raw: string | undefined): StoredTokens | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.accessToken !== "string" || !parsed.accessToken) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === "string" && parsed.refreshToken ? parsed.refreshToken : undefined,
      tokenType: typeof parsed.tokenType === "string" && parsed.tokenType ? parsed.tokenType : "bearer",
      expiresAt: typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : undefined,
    };
  } catch {
    return null;
  }
}

export function parseUser(payload: unknown): UserInfo {
  if (!payload || typeof payload !== "object") {
    throw new ApiError("The Digbly server returned an unexpected profile payload.");
  }
  const record = payload as Record<string, unknown>;
  const id = record.id;
  const email = record.email;
  if (typeof id !== "string" || !id || typeof email !== "string" || !email) {
    throw new ApiError("The Digbly server returned an unexpected profile payload.");
  }
  return {
    id,
    email,
    fullName: typeof record.full_name === "string" && record.full_name ? record.full_name : undefined,
  };
}

export class AuthService {
  private apiBaseUrl: string;
  private clientId: string;
  private tokens: StoredTokens | null = null;
  private refreshPromise: Promise<string | null> | null = null;
  private readonly storage: TokenStorage;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: AuthServiceOptions) {
    this.apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
    this.clientId = options.clientId.trim();
    this.storage = options.storage;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  setApiBaseUrl(url: string): void {
    this.apiBaseUrl = normalizeApiBaseUrl(url);
  }

  getApiBaseUrl(): string {
    return this.apiBaseUrl;
  }

  setClientId(clientId: string): void {
    this.clientId = clientId.trim();
  }

  /** Load persisted tokens; corrupt storage is treated as signed out. */
  async init(): Promise<StoredTokens | null> {
    const raw = await this.storage.read().catch(() => undefined);
    this.tokens = parseStoredTokens(raw);
    if (!this.tokens && raw) {
      await this.storage.clear().catch(() => undefined);
    }
    return this.tokens;
  }

  isSignedIn(): boolean {
    return this.tokens !== null;
  }

  getStoredTokens(): StoredTokens | null {
    return this.tokens ? { ...this.tokens } : null;
  }

  private expiryOf(tokens: StoredTokens): number | undefined {
    return tokens.expiresAt ?? decodeJwtExpiry(tokens.accessToken);
  }

  private isExpired(tokens: StoredTokens, marginMs = EXPIRY_MARGIN_MS): boolean {
    const expiry = this.expiryOf(tokens);
    if (expiry === undefined) {
      return false;
    }
    return this.now() + marginMs >= expiry;
  }

  private async persist(tokens: StoredTokens): Promise<void> {
    this.tokens = tokens;
    await this.storage.write(JSON.stringify(tokens)).catch(() => undefined);
  }

  private async clearTokens(): Promise<void> {
    this.tokens = null;
    await this.storage.clear().catch(() => undefined);
  }

  /** Return a usable access token, refreshing when expired. `null` = signed out. */
  async getAccessToken(): Promise<string | null> {
    const tokens = this.tokens;
    if (!tokens) {
      return null;
    }
    if (!this.isExpired(tokens)) {
      return tokens.accessToken;
    }
    if (!tokens.refreshToken) {
      await this.clearTokens();
      return null;
    }
    return this.refreshAccessToken();
  }

  /**
   * Refresh the token pair and persist the rotated pair. Returns the new access
   * token, or `null` when the session was revoked (tokens are cleared).
   * Throws `ApiError` (retryable) on network/server failures so callers can
   * report them without signing the user out.
   */
  async refreshAccessToken(): Promise<string | null> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }
    const tokens = this.tokens;
    if (!tokens?.refreshToken) {
      return null;
    }
    this.refreshPromise = this.doRefresh(tokens.refreshToken).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async doRefresh(refreshToken: string): Promise<string | null> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.clientId,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
      });
    } catch (error) {
      throw new ApiError(
        `Could not reach the Digbly server: ${error instanceof Error ? error.message : String(error)}`,
        { code: "network_error", retryable: true, cause: error },
      );
    }
    const raw = await response.text();
    if (!response.ok) {
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        // invalid_grant / invalid_client: the session cannot be recovered.
        await this.clearTokens();
        return null;
      }
      throw gatewayErrorMessage(response.status, raw);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new ApiError("The Digbly server returned an invalid token response.", { retryable: true });
    }
    const next = parseTokenPayload(payload, this.now());
    if (!next.refreshToken) {
      next.refreshToken = refreshToken;
    }
    await this.persist(next);
    return next.accessToken;
  }

  /**
   * Called by the client after a `401` with the access token that failed.
   * A concurrent refresh that already rotated away from `failedToken` satisfies
   * the request without rotating the pair a second time.
   */
  async refreshAfterUnauthorized(failedToken: string): Promise<string | null> {
    if (!this.tokens) {
      return null;
    }
    if (this.tokens.accessToken !== failedToken) {
      // Another caller already rotated the pair while this request was in flight.
      return this.tokens.accessToken;
    }
    return this.refreshAccessToken();
  }

  /** Run interactive browser sign-in and return the signed-in profile. */
  async signIn(): Promise<UserInfo> {
    const tokens = await runOAuthSignIn({
      apiBaseUrl: this.apiBaseUrl,
      clientId: this.clientId,
      openExternal: this.options.openExternal,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS,
      redirectPath: this.options.redirectPath,
      fetchImpl: this.fetchImpl,
    });
    await this.persist(tokens);
    try {
      return await this.getUser();
    } catch (error) {
      // A token that cannot read the profile cannot drive the chat.
      await this.clearTokens();
      throw error;
    }
  }

  /** Fetch the current account profile; refreshes once on 401. */
  async getUser(): Promise<UserInfo> {
    const first = this.tokens;
    if (!first) {
      throw new ApiError("You are not signed in to Digbly.", { status: 401, code: "unauthorized" });
    }
    const attempt = async (token: string): Promise<Response> => {
      return this.fetchImpl(`${this.apiBaseUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
    };
    let token = await this.getAccessToken();
    if (!token) {
      throw new ApiError("You are not signed in to Digbly.", { status: 401, code: "unauthorized" });
    }
    let response: Response;
    try {
      response = await attempt(token);
    } catch (error) {
      throw new ApiError(
        `Could not reach the Digbly server: ${error instanceof Error ? error.message : String(error)}`,
        { code: "network_error", retryable: true, cause: error },
      );
    }
    if (response.status === 401) {
      await response.text().catch(() => undefined);
      const refreshed = await this.refreshAfterUnauthorized(token);
      if (!refreshed) {
        throw new ApiError("Your Digbly session has expired. Sign in again.", { status: 401, code: "unauthorized" });
      }
      token = refreshed;
      try {
        response = await attempt(token);
      } catch (error) {
        throw new ApiError(
          `Could not reach the Digbly server: ${error instanceof Error ? error.message : String(error)}`,
          { code: "network_error", retryable: true, cause: error },
        );
      }
    }
    const raw = await response.text();
    if (!response.ok) {
      throw gatewayErrorMessage(response.status, raw);
    }
    try {
      return parseUser(JSON.parse(raw));
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      throw new ApiError("The Digbly server returned an unexpected profile payload.");
    }
  }

  /** Revoke the refresh token server-side (best effort) and clear local state. */
  async signOut(): Promise<void> {
    const tokens = this.tokens;
    try {
      if (tokens?.refreshToken) {
        await this.fetchImpl(`${this.apiBaseUrl}/auth/logout`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(tokens.accessToken ? { Authorization: `Bearer ${tokens.accessToken}` } : {}),
          },
          body: JSON.stringify({ refresh_token: tokens.refreshToken }),
        }).catch(() => undefined);
      }
    } finally {
      await this.clearTokens();
    }
  }

  /** Test helper: seed tokens without running the browser flow. */
  async setTokensForTest(tokens: StoredTokens | null): Promise<void> {
    if (tokens) {
      await this.persist(tokens);
    } else {
      await this.clearTokens();
    }
  }
}
