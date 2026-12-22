/**
 * Miscellaneous tools: `todo_write`, `ask_user_question`, `present` and
 * `web_fetch`.
 *
 * `web_fetch` is the only network tool. It refuses anything but http(s), blocks
 * loopback/private/link-local/reserved hosts (and revalidates every redirect
 * target and DNS-resolved address) unless the user enabled private fetching,
 * caps redirects/body size/time, and converts HTML to readable text.
 */

import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";

import type { TodoItem } from "../../../shared/types";
import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  optionalBoolean,
  requireString,
  resolveAuthorizedPath,
} from "./paths";
import { toolError } from "./fileTools";

export const MAX_ASK_OPTIONS = 6;
export const MAX_QUESTION_CHARS = 2_000;
export const MAX_TODOS = 50;
export const MAX_PRESENT_FILES = 4;
export const MAX_REDIRECTS = 5;
export const MAX_FETCH_BODY_BYTES = 2_000_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_FETCH_OUTPUT_CHARS = 20_000;
const MAX_FETCH_CHARS = 80_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// todo_write
// ---------------------------------------------------------------------------

export function runTodoWrite(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): ToolOutcome {
  const raw = args.todos;
  if (!Array.isArray(raw)) {
    return toolError("'todos' must be an array of {content, status} objects.");
  }
  if (raw.length > MAX_TODOS) {
    return toolError(`At most ${MAX_TODOS} todos are allowed.`);
  }
  const items: TodoItem[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== "object") {
      return toolError(`todos[${index}] must be an object.`);
    }
    const record = entry as Record<string, unknown>;
    const content = typeof record.content === "string" ? record.content.trim() : "";
    if (!content) {
      return toolError(`todos[${index}].content must be a non-empty string.`);
    }
    const status = record.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") {
      return toolError(`todos[${index}].status must be "pending", "in_progress" or "completed".`);
    }
    items.push({ content, status });
  }
  ctx.todos.splice(0, ctx.todos.length, ...items);
  if (items.length === 0) {
    return { ok: true, output: "Cleared the todo list." };
  }
  const done = items.filter((item) => item.status === "completed").length;
  const active = items.filter((item) => item.status === "in_progress").length;
  const lines = items.map((item) => {
    const marker = item.status === "completed" ? "[x]" : item.status === "in_progress" ? "[~]" : "[ ]";
    return `${marker} ${item.content}`;
  });
  return {
    ok: true,
    output: `Updated the todo list (${done} done, ${active} in progress, ${items.length} total).\n${lines.join("\n")}`,
    meta: { count: items.length },
  };
}

// ---------------------------------------------------------------------------
// ask_user_question
// ---------------------------------------------------------------------------

export async function runAskUser(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const question = requireString(args, "question").trim();
    if (question.length > MAX_QUESTION_CHARS) {
      return toolError(`The question is too long (limit ${MAX_QUESTION_CHARS} characters).`);
    }
    let options: string[] | undefined;
    if (args.options !== undefined && args.options !== null) {
      if (!Array.isArray(args.options)) {
        return toolError("'options' must be an array of strings.");
      }
      if (args.options.length > MAX_ASK_OPTIONS) {
        return toolError(`At most ${MAX_ASK_OPTIONS} options are allowed.`);
      }
      const cleaned: string[] = [];
      for (const option of args.options) {
        if (typeof option !== "string" || !option.trim()) {
          return toolError("Every option must be a non-empty string.");
        }
        cleaned.push(option.trim().slice(0, 200));
      }
      if (cleaned.length > 0) {
        options = [...new Set(cleaned)];
      }
    }
    const multiple = optionalBoolean(args, "multiple") ?? false;
    const result = await ctx.askUser({ question, options, multiple });
    if (result.skipped || !result.answer.trim()) {
      return { ok: true, output: "The user skipped the question.", meta: { skipped: true } };
    }
    const answer = result.answer.trim();
    if (options && options.includes(answer)) {
      return { ok: true, output: `The user selected: ${answer}`, meta: { selected: answer } };
    }
    return { ok: true, output: `The user answered: ${answer}`, meta: { answer } };
  } catch (error) {
    return toolError(describeError(error));
  }
}

// ---------------------------------------------------------------------------
// present
// ---------------------------------------------------------------------------

export async function runPresent(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const raw = args.paths;
    if (!Array.isArray(raw)) {
      return toolError("'paths' must be an array of file paths (1 to 4).");
    }
    if (raw.length === 0) {
      return toolError("'paths' must contain at least one file.");
    }
    if (raw.length > MAX_PRESENT_FILES) {
      return toolError(`At most ${MAX_PRESENT_FILES} files can be presented per call.`);
    }
    const presented: string[] = [];
    const skipped: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string" || !entry.trim()) {
        skipped.push(String(entry));
        continue;
      }
      try {
        const resolved = await resolveAuthorizedPath(entry, ctx.workspaceRoot, ctx.mode, "read");
        const info = await stat(resolved.absolute);
        if (!info.isFile()) {
          skipped.push(entry);
          continue;
        }
        if (!resolved.insideWorkspace) {
          skipped.push(`${entry} (outside the workspace folder)`);
          continue;
        }
        if (!presented.includes(resolved.display)) {
          presented.push(resolved.display);
        }
      } catch {
        skipped.push(entry);
      }
    }
    if (presented.length === 0) {
      return toolError(`No existing workspace files to present${skipped.length ? `: ${skipped.join(", ")}` : ""}.`);
    }
    let output = `Presented ${presented.length} file${presented.length === 1 ? "" : "s"} to the user:\n${presented.map((file) => `- ${file}`).join("\n")}`;
    if (skipped.length > 0) {
      output += `\nSkipped: ${skipped.join(", ")}`;
    }
    return { ok: true, output, meta: { presented } };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

// ---------------------------------------------------------------------------
// web_fetch
// ---------------------------------------------------------------------------

function ipv4Bytes(address: string): number[] | null {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return parts;
}

function ipv4IsPrivate(address: string): boolean {
  const bytes = ipv4Bytes(address);
  if (!bytes) {
    return true;
  }
  const [a = 0, b = 0] = bytes;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (bytes[2] === 0 || bytes[2] === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && bytes[2] === 100) return true;
  if (a === 203 && b === 0 && bytes[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

/** Expand an IPv6 literal into eight 16-bit groups; `null` when malformed. */
function ipv6Groups(input: string): number[] | null {
  let address = (input.toLowerCase().split("%")[0] ?? "").trim();
  if (!address) {
    return null;
  }
  // Dotted IPv4 tail (::ffff:127.0.0.1) becomes two hex groups.
  const lastColon = address.lastIndexOf(":");
  if (lastColon !== -1 && address.slice(lastColon + 1).includes(".")) {
    const bytes = ipv4Bytes(address.slice(lastColon + 1));
    if (!bytes) {
      return null;
    }
    const high = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
    const low = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
    address = `${address.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const doubleColon = address.indexOf("::");
  let head: string[];
  let tail: string[];
  if (doubleColon !== -1) {
    if (address.indexOf("::", doubleColon + 2) !== -1) {
      return null;
    }
    const headPart = address.slice(0, doubleColon);
    const tailPart = address.slice(doubleColon + 2);
    head = headPart ? headPart.split(":") : [];
    tail = tailPart ? tailPart.split(":") : [];
    if (head.length + tail.length > 7) {
      return null;
    }
  } else {
    head = address.split(":");
    tail = [];
    if (head.length !== 8) {
      return null;
    }
  }
  const padded = [
    ...head,
    ...Array.from({ length: 8 - head.length - tail.length }, () => "0"),
    ...tail,
  ];
  if (padded.length !== 8) {
    return null;
  }
  const groups = padded.map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : NaN));
  if (groups.some((group) => !Number.isFinite(group))) {
    return null;
  }
  return groups;
}

function ipv4FromGroups(high: number, low: number): string {
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function ipv6IsPrivate(groups: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const upperZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (upperZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true; // :: unspecified, ::1 loopback
  }
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96, deprecated).
  if (upperZero && g5 === 0xffff) {
    return ipv4IsPrivate(ipv4FromGroups(g6, g7));
  }
  if (upperZero && g5 === 0) {
    return ipv4IsPrivate(ipv4FromGroups(g6, g7));
  }
  // IPv4-translated ::ffff:0:0:0/96 and NAT64 64:ff9b::/96.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return ipv4IsPrivate(ipv4FromGroups(g6, g7));
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return ipv4IsPrivate(ipv4FromGroups(g6, g7));
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return true; // fc00::/7 unique local
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return true; // fe80::/10 link-local
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return true; // fec0::/10 deprecated site-local
  }
  if ((g0 & 0xff00) === 0xff00) {
    return true; // ff00::/8 multicast
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true; // 100::/64 discard-only
  }
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return true; // 2001:db8::/32 documentation
  }
  if (g0 === 0x2002) {
    return ipv4IsPrivate(ipv4FromGroups(g1, g2)); // 6to4 embeds IPv4
  }
  return false;
}

/** True for loopback, private, link-local, multicast and reserved addresses. */
export function isPrivateAddress(address: string): boolean {
  const cleaned = address.trim().replace(/^\[|\]$/g, "");
  const family = isIP(cleaned);
  if (family === 4) {
    return ipv4IsPrivate(cleaned);
  }
  if (family === 6) {
    const groups = ipv6Groups(cleaned);
    return groups === null ? true : ipv6IsPrivate(groups);
  }
  return true;
}

const LOCAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
]);

/** Whether `hostname` names a loopback/local host. */
export function isLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!lower) return true;
  if (LOCAL_HOSTNAMES.has(lower)) return true;
  if (lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) return true;
  if (isIP(lower) && isPrivateAddress(lower)) return true;
  return false;
}

export class WebPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebPolicyError";
  }
}

/** Validate a URL against the fetch policy; returns the parsed URL. */
export async function validateFetchUrl(rawUrl: string, allowPrivate: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebPolicyError(`Not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebPolicyError("Only http and https URLs can be fetched.");
  }
  if (url.username || url.password) {
    throw new WebPolicyError("URLs with credentials are not allowed.");
  }
  if (allowPrivate) {
    return url;
  }
  const host = url.hostname;
  if (isLocalHostname(host)) {
    throw new WebPolicyError(
      `web_fetch refused the local or private address "${host}". Enable "Allow web_fetch to reach private and localhost addresses" in Digbly settings to fetch it.`,
    );
  }
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    return url;
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new WebPolicyError(`Could not resolve "${host}": ${describeError(error)}`);
  }
  if (addresses.length === 0) {
    throw new WebPolicyError(`Could not resolve "${host}".`);
  }
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new WebPolicyError(
        `web_fetch refused "${host}" because it resolves to the private address ${entry.address}. Enable private fetching in Digbly settings to allow it.`,
      );
    }
  }
  return url;
}

export interface PinnedAddress {
  address: string;
  family: number;
}

/**
 * Resolve the address the request will connect to, once. The connection is
 * pinned to this result so a second DNS answer cannot redirect it to a private
 * address (DNS rebinding); redirects re-run this check per hop.
 */
export async function resolvePinnedAddress(url: URL, allowPrivate: boolean): Promise<PinnedAddress> {
  const rawHost = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(rawHost);
  if (literal) {
    if (isPrivateAddress(rawHost) && !allowPrivate) {
      throw new WebPolicyError(
        `web_fetch refused the local or private address "${rawHost}". Enable "Allow web_fetch to reach private and localhost addresses" in Digbly settings to fetch it.`,
      );
    }
    return { address: rawHost, family: literal };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(rawHost, { all: true, verbatim: true });
  } catch (error) {
    throw new WebPolicyError(`Could not resolve "${rawHost}": ${describeError(error)}`);
  }
  if (addresses.length === 0) {
    throw new WebPolicyError(`Could not resolve "${rawHost}".`);
  }
  if (!allowPrivate) {
    for (const entry of addresses) {
      if (isPrivateAddress(entry.address)) {
        throw new WebPolicyError(
          `web_fetch refused "${rawHost}" because it resolves to the private address ${entry.address}. Enable private fetching in Digbly settings to allow it.`,
        );
      }
    }
  }
  const first = addresses[0]!;
  return { address: first.address, family: first.family };
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    le: "≤",
    ge: "≥",
    mdash: "—",
    ndash: "–",
    hellip: "…",
    copy: "©",
    reg: "®",
    trade: "™",
  };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match);
}

/** Convert an HTML document into readable plain text (best effort, no DOM). */
export function htmlToText(html: string): string {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|table|ul|ol|blockquote|pre)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

function stripControlChars(text: string): string {
  // Remove C0 control characters except tab/newline/carriage return.
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function singleHeader(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return typeof value === "string" ? value : undefined;
}

interface PinnedResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
}

/**
 * Issue one GET against the already-pinned address while keeping the URL's
 * Host header and TLS SNI/certificate host. This closes the DNS-rebinding gap
 * between validating a hostname and connecting to it.
 */
function requestPinned(
  url: URL,
  pinned: PinnedAddress,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<PinnedResponse> {
  return new Promise<PinnedResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error("The fetch was stopped."), { code: "aborted" }));
      return;
    }
    const httpsUrl = url.protocol === "https:";
    const port = url.port ? Number(url.port) : httpsUrl ? 443 : 80;
    const path = `${url.pathname}${url.search}`;
    const requestHeaders = { ...headers, Host: url.host };
    const common = {
      host: pinned.address,
      port,
      path,
      method: "GET" as const,
      family: pinned.family,
      headers: requestHeaders,
      signal,
    };
    const onResponse = (response: http.IncomingMessage) => {
      resolve({
        status: response.statusCode ?? 0,
        statusText: response.statusMessage ?? "",
        headers: response.headers,
        stream: response,
      });
    };
    const request = httpsUrl
      ? https.request(
          {
            ...common,
            // SNI/cert verification uses the original hostname, not the pinned
            // IP; IP-literal hosts verify against the IP itself.
            ...(isIP(url.hostname.replace(/^\[|\]$/g, "")) ? {} : { servername: url.hostname }),
          },
          onResponse,
        )
      : http.request(common, onResponse);
    request.on("error", reject);
    request.end();
  });
}

async function readStreamLimited(
  stream: Readable,
  signal: AbortSignal,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  const onAbort = () => {
    stream.destroy(Object.assign(new Error("The fetch was stopped."), { code: "aborted" }));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (total + buffer.length > maxBytes) {
        const room = maxBytes - total;
        if (room > 0) {
          chunks.push(buffer.subarray(0, room));
          total += room;
        }
        truncated = true;
        break;
      }
      chunks.push(buffer);
      total += buffer.length;
      if (signal.aborted) {
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    stream.destroy();
  }
  return { text: new TextDecoder("utf-8").decode(Buffer.concat(chunks, total)), truncated };
}

export async function runWebFetch(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  if (!rawUrl) {
    return toolError("'url' must be a non-empty string.");
  }
  let currentUrl: URL;
  let pinned: PinnedAddress;
  try {
    currentUrl = await validateFetchUrl(rawUrl, ctx.allowPrivateFetch);
    pinned = await resolvePinnedAddress(currentUrl, ctx.allowPrivateFetch);
  } catch (error) {
    if (error instanceof WebPolicyError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => timeoutController.abort();
  if (ctx.signal.aborted) {
    timeoutController.abort();
  } else {
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  }
  const requestHeaders = {
    Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
    "User-Agent": "Digbly-VSCode/0.1 (+https://digbly.com)",
  };
  try {
    let response: PinnedResponse | null = null;
    let redirects = 0;
    for (;;) {
      let nextResponse: PinnedResponse;
      try {
        nextResponse = await requestPinned(currentUrl, pinned, timeoutController.signal, requestHeaders);
      } catch (error) {
        if (ctx.signal.aborted) {
          return toolError("The fetch was stopped.");
        }
        if (timeoutController.signal.aborted) {
          return toolError(`The fetch timed out after ${FETCH_TIMEOUT_MS / 1000} seconds.`);
        }
        return toolError(`The fetch failed: ${describeError(error)}`);
      }
      if ([301, 302, 303, 307, 308].includes(nextResponse.status)) {
        const location = singleHeader(nextResponse.headers, "location");
        nextResponse.stream.destroy();
        if (!location) {
          return toolError(`HTTP ${nextResponse.status} redirect without a Location header.`);
        }
        if (redirects >= MAX_REDIRECTS) {
          return toolError(`Too many redirects (limit ${MAX_REDIRECTS}).`);
        }
        redirects += 1;
        let target: URL;
        try {
          target = new URL(location, currentUrl);
        } catch {
          return toolError(`Invalid redirect target: ${location}`);
        }
        try {
          currentUrl = await validateFetchUrl(target.toString(), ctx.allowPrivateFetch);
          pinned = await resolvePinnedAddress(currentUrl, ctx.allowPrivateFetch);
        } catch (error) {
          if (error instanceof WebPolicyError) {
            return toolError(`Redirect blocked: ${error.message}`);
          }
          return toolError(describeError(error));
        }
        continue;
      }
      response = nextResponse;
      break;
    }
    if (!response) {
      return toolError("The fetch did not return a response.");
    }
    const contentType = (singleHeader(response.headers, "content-type") ?? "").toLowerCase();
    const { text: rawBody, truncated } = await readStreamLimited(
      response.stream,
      timeoutController.signal,
      MAX_FETCH_BODY_BYTES,
    );
    let bodyText: string;
    if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
      bodyText = htmlToText(rawBody);
    } else if (contentType.includes("application/json") || contentType.includes("+json")) {
      try {
        bodyText = JSON.stringify(JSON.parse(rawBody), null, 2);
      } catch {
        bodyText = rawBody;
      }
    } else {
      bodyText = rawBody.replace(/\r\n/g, "\n");
    }
    bodyText = stripControlChars(bodyText);
    if (bodyText.length > MAX_FETCH_CHARS) {
      bodyText = `${bodyText.slice(0, MAX_FETCH_CHARS)}\n…[content truncated]`;
    }
    const ok = response.status >= 200 && response.status < 300;
    const header = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}\nURL: ${currentUrl.toString()}\nContent-Type: ${contentType || "unknown"}\n`;
    const body = bodyText.trim() ? bodyText : "(empty body)";
    const suffix = truncated ? "\n…[body truncated at the 2 MB fetch limit]" : "";
    if (!ok) {
      const snippet = body.length > MAX_FETCH_OUTPUT_CHARS ? `${body.slice(0, MAX_FETCH_OUTPUT_CHARS)}…` : body;
      return { ok: false, output: `${header}\n${snippet}${suffix}`, meta: { status: response.status, url: currentUrl.toString() } };
    }
    return {
      ok: true,
      output: `${header}\n${body}${suffix}`,
      meta: { status: response.status, url: currentUrl.toString(), redirects },
    };
  } catch (error) {
    if (ctx.signal.aborted) {
      return toolError("The fetch was stopped.");
    }
    if (timeoutController.signal.aborted) {
      return toolError(`The fetch timed out after ${FETCH_TIMEOUT_MS / 1000} seconds.`);
    }
    return toolError(`The fetch failed: ${describeError(error)}`);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

export const MISC_TOOLS: ToolSpec[] = [
  {
    name: "todo_write",
    description:
      "Update the task list for multi-step work. Pass the complete list of todos, each with content and status (pending, in_progress or completed).",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Short description of the task." },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
          description: "The complete todo list, replacing any earlier list.",
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
    readOnly: true,
    needsWorkspace: false,
    timeoutMs: 10_000,
    summary: () => "todo list",
    execute: runTodoWrite,
  },
  {
    name: "ask_user_question",
    description:
      "Ask the user a question and wait for their answer when a decision or missing detail cannot be inferred. 'options' offers quick answers (up to 6); 'multiple' lets several be picked. The reply is plain text or says the user skipped it.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question to show." },
        options: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_ASK_OPTIONS,
          description: "Suggested answers, in display order. The user can always type a different answer instead.",
        },
        multiple: { type: "boolean", description: "Allow selecting several options at once." },
      },
      required: ["question"],
      additionalProperties: false,
    },
    readOnly: true,
    needsWorkspace: false,
    timeoutMs: 660_000,
    summary: (args) => String(args.question ?? ""),
    execute: runAskUser,
  },
  {
    name: "present",
    description:
      "Mark files that are the finished work of the turn so the user can open them (1 to 4 existing workspace files).",
    parameters: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_PRESENT_FILES,
          description: "Workspace-relative file paths to show in the transcript.",
        },
      },
      required: ["paths"],
      additionalProperties: false,
    },
    readOnly: true,
    timeoutMs: 10_000,
    summary: (args) => {
      const paths = args.paths;
      return Array.isArray(paths) ? paths.join(", ") : "";
    },
    execute: runPresent,
  },
  {
    name: "web_fetch",
    description:
      "Fetch an http(s) URL and return readable content. HTML becomes text and JSON is pretty-printed. Localhost and private network addresses are blocked unless allowed in settings.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    readOnly: true,
    needsWorkspace: false,
    concurrencySafe: true,
    timeoutMs: 30_000,
    summary: (args) => String(args.url ?? ""),
    execute: runWebFetch,
  },
];
