import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiFetch } from "./apiFetch";
import { exchangeAuthorizationCode } from "./oauth";

/** Mimics VS Code's stalled network layer: never settles, ignores aborts. */
const stalledFetch = (() => new Promise<Response>(() => undefined)) as typeof fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("createApiFetch", () => {
  it("bypasses VS Code's patched fetch only for loopback servers", async () => {
    vi.stubGlobal("fetch", async () => new Response("patched"));
    vi.stubGlobal("__vscodeOriginalFetch", async () => new Response("original"));
    const read = async (base: string) => (await createApiFetch(base)(`${base}/models`)).text();
    expect(await read("http://127.0.0.1:8000/v1")).toBe("original");
    expect(await read("http://localhost:8000/v1")).toBe("original");
    expect(await read("https://api.digbly.com/v1")).toBe("patched");
  });

  it("rejects on abort even when the underlying fetch ignores the signal", async () => {
    const controller = new AbortController();
    const pending = createApiFetch("https://x.test", { baseFetch: stalledFetch })("https://x.test", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("times out a stalled request that has no signal", async () => {
    const apiFetch = createApiFetch("https://x.test", { baseFetch: stalledFetch, timeoutMs: 20 });
    await expect(apiFetch("https://x.test")).rejects.toThrow("No response");
  });

  it("turns a stalled token exchange into a timeout error", async () => {
    vi.useFakeTimers();
    const result = expect(
      exchangeAuthorizationCode({
        apiBaseUrl: "https://x.test",
        clientId: "c",
        code: "c",
        codeVerifier: "v",
        redirectUri: "http://127.0.0.1:9/callback",
        fetchImpl: createApiFetch("https://x.test", { baseFetch: stalledFetch }),
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  });
});
