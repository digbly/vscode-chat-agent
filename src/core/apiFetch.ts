/**
 * `fetch` for the Digbly API that cannot hang silently.
 *
 * VS Code replaces the extension host's global `fetch` with a proxy and
 * certificate aware version. When that layer stalls, requests never settle and
 * ignore their abort signal, which would leave sign-in spinning forever.
 */

/** How long a request without its own signal may wait for response headers. */
export const API_RESPONSE_TIMEOUT_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isLoopback(url: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Node's own `fetch`, which VS Code keeps under this undocumented global. */
function originalFetch(): typeof fetch | undefined {
  const candidate = (globalThis as { __vscodeOriginalFetch?: unknown }).__vscodeOriginalFetch;
  return typeof candidate === "function" ? (candidate as typeof fetch) : undefined;
}

/**
 * Build the API `fetch`. A loopback server needs neither a proxy nor extra
 * certificates, so it bypasses VS Code's layer; remote servers keep it.
 */
export function createApiFetch(
  apiBaseUrl: string,
  options: { baseFetch?: typeof fetch; timeoutMs?: number } = {},
): typeof fetch {
  const baseFetch = options.baseFetch ?? (isLoopback(apiBaseUrl) ? originalFetch() : undefined) ?? fetch;
  const timeoutMs = options.timeoutMs ?? API_RESPONSE_TIMEOUT_MS;

  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    let cleanup = () => {};
    const stopped = new Promise<never>((_, reject) => {
      if (signal) {
        // Callers with a signal own their deadline.
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => signal.removeEventListener("abort", onAbort);
        return;
      }
      const timer = setTimeout(
        () => reject(new Error(`No response after ${Math.round(timeoutMs / 1000)} seconds.`)),
        timeoutMs,
      );
      cleanup = () => clearTimeout(timer);
    });
    try {
      return await Promise.race([baseFetch(input, init), stopped]);
    } finally {
      cleanup();
    }
  };
}
