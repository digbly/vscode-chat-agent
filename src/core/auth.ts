/**
 * Session and token management for the Digbly API.
 *
 * Tokens live in an injected `TokenStorage` (VS Code `SecretStorage` in the
 * host, an in-memory map in tests). Access tokens are refreshed transparently
 * before expiry or on a `401`; refresh failures clear the session. Token values
 * are never logged.
 */

import { ApiError, gatewayErrorMessage } from "./errors";
import {
  DEFAULT_OAUTH_TIMEOUT_MS,
  OAuthError,
  parseTokenPayload,
  runOAuthSignIn,
  type StoredTokens,
} from "./oauth";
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
  /** Called when the session is revoked and local tokens have been cleared. */
  onSessionLost?: () => void;
}

const EXPIRY_MARGIN_MS = 60_000;
const LOGOUT_TIMEOUT_MS = 5_000;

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
  /** Bumped by sign-out so an in-flight sign-in or refresh cannot resurrect tokens. */
  private sessionEpoch = 0;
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

  private async loseSession(): Promise<void> {
    await this.clearTokens();
    this.options.onSessionLost?.();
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
      await this.loseSession();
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
    const epoch = this.sessionEpoch;
    this.refreshPromise = this.doRefresh(tokens.refreshToken, epoch, true).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  /**
   * Adopt a token pair another VS Code window may have rotated into storage.
   * Returns the stored pair when it differs from `attemptedRefreshToken` and is
   * still usable, otherwise `null`.
   */
  private async adoptStoredTokens(
    attemptedRefreshToken: string,
    epoch: number,
    allowRetry: boolean,
  ): Promise<string | null> {
    if (epoch !== this.sessionEpoch) {
      return null;
    }
    const stored = parseStoredTokens(await this.storage.read().catch(() => undefined));
    if (!stored || !stored.accessToken) {
      return null;
    }
    if (stored.refreshToken === attemptedRefreshToken) {
      return null;
    }
    // Another window rotated the pair: use its tokens instead of clearing the
    // shared secret that now holds a valid session.
    this.tokens = stored;
    if (!this.isExpired(stored, 0)) {
      return stored.accessToken;
    }
    if (allowRetry && stored.refreshToken) {
      return this.doRefresh(stored.refreshToken, epoch, false);
    }
    return null;
  }

  private async doRefresh(
    refreshToken: string,
    epoch: number,
    allowAdopt: boolean,
  ): Promise<string | null> {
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
        // Another window (or a prior refresh) may already have rotated the
        // shared pair. Re-read storage before treating the session as lost.
        const adopted = await this.adoptStoredTokens(refreshToken, epoch, allowAdopt);
        if (adopted) {
          return adopted;
        }
        if (epoch !== this.sessionEpoch) {
          return null;
        }
        const current = parseStoredTokens(await this.storage.read().catch(() => undefined));
        // Only clear the shared secret when it still holds the refresh token
        // that just failed; otherwise another window's valid session stays.
        if (!current || !current.refreshToken || current.refreshToken === refreshToken) {
          await this.loseSession();
        } else {
          this.tokens = current;
        }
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
    if (epoch !== this.sessionEpoch) {
      return null;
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

  /**
   * Run interactive browser sign-in and return the signed-in profile. `signal`
   * cancels the loopback wait and the token exchange; sign-out also bumps the
   * session epoch so a late completion cannot persist tokens.
   */
  async signIn(options: { signal?: AbortSignal } = {}): Promise<UserInfo> {
    const signal = options.signal;
    const epoch = this.sessionEpoch;
    const tokens = await runOAuthSignIn({
      apiBaseUrl: this.apiBaseUrl,
      clientId: this.clientId,
      openExternal: this.options.openExternal,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS,
      redirectPath: this.options.redirectPath,
      fetchImpl: this.fetchImpl,
      signal,
    });
    if (signal?.aborted || epoch !== this.sessionEpoch) {
      throw new OAuthError("Sign-in was cancelled.", "cancelled");
    }
    await this.persist(tokens);
    if (signal?.aborted || epoch !== this.sessionEpoch) {
      await this.clearTokens();
      throw new OAuthError("Sign-in was cancelled.", "cancelled");
    }
    try {
      return await this.getUser();
    } catch (error) {
      if (signal?.aborted || epoch !== this.sessionEpoch) {
        await this.clearTokens();
        throw new OAuthError("Sign-in was cancelled.", "cancelled");
      }
      // A revoked/expired token (or a 401 that already cleared tokens) cannot
      // drive the chat. A transient network failure keeps the fresh tokens so
      // the next refresh, window reload or model reload can recover.
      const unauthorized = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (unauthorized || !this.tokens) {
        await this.clearTokens();
        throw error;
      }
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

  /**
   * Clear local state immediately, then revoke the refresh token server-side
   * (best effort, bounded so an unreachable server cannot block sign-out).
   */
  async signOut(): Promise<void> {
    this.sessionEpoch += 1;
    const tokens = this.tokens;
    await this.clearTokens();
    if (!tokens?.refreshToken) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOGOUT_TIMEOUT_MS);
    timer.unref?.();
    try {
      await this.fetchImpl(`${this.apiBaseUrl}/auth/logout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(tokens.accessToken ? { Authorization: `Bearer ${tokens.accessToken}` } : {}),
        },
        body: JSON.stringify({ refresh_token: tokens.refreshToken }),
        signal: controller.signal,
      }).catch(() => undefined);
    } finally {
      clearTimeout(timer);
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
