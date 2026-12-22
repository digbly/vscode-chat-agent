/**
 * API base URL normalization.
 *
 * The client sends requests to `<base>/chat/completions`, `<base>/models`, ...
 * Non-loopback endpoints must use HTTPS; plain HTTP is accepted only for local
 * development (`127.0.0.1`, `localhost`, `[::1]`). URLs carrying credentials, a
 * query string or a fragment are rejected so a pasted URL cannot silently
 * redirect requests or leak secrets.
 */

/** Inlined by `esbuild.mjs` from `DIGBLY_API_BASE_URL` at build time. */
export const DEFAULT_API_BASE_URL =
  process.env.DIGBLY_API_BASE_URL || "https://api.digbly.com/v1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function isLoopback(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Validate and normalize an API base URL.
 *
 * Throws `ConfigError` when the URL is not an absolute http(s) URL, carries
 * userinfo/query/fragment, or uses plain HTTP for a non-loopback host.
 */
export function normalizeApiBaseUrl(raw: string | null | undefined): string {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) {
    return DEFAULT_API_BASE_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new ConfigError(
      "The API base URL must be an absolute URL such as https://example.com/v1.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("The API base URL must use http or https.");
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError("The API base URL must not contain credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigError("The API base URL must not contain a query string or fragment.");
  }
  if (parsed.protocol === "http:" && !isLoopback(parsed.hostname)) {
    throw new ConfigError("The API base URL must use HTTPS for non-local hosts.");
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (!pathname) {
    pathname = "/v1";
  }
  return `${parsed.origin}${pathname}`;
}
