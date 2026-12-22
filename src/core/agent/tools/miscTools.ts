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
import { isIP } from "node:net";
import { stat } from "node:fs/promises";

import type { TodoItem } from "../../../shared/types";
import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  optionalBoolean,
  optionalString,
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
        options = cleaned;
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

function ipv4IsPrivate(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6IsPrivate(address: string): boolean {
  const lower = address.toLowerCase().split("%")[0] ?? "";
  if (lower === "::" || lower === "::1") return true;
  // IPv4-mapped / compatible forms: ::ffff:a.b.c.d
  const mapped = lower.match(/(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped && mapped[1]) {
    return ipv4IsPrivate(mapped[1]);
  }
  if (/^f[cd][0-9a-f]{0,2}:/.test(lower)) return true; // fc00::/7 unique local
  if (/^fe[89ab][0-9a-f]?:/.test(lower)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true; // multicast
  if (lower.startsWith("2001:db8:") || lower === "2001:db8::") return true;
  if (lower.startsWith("64:ff9b:") || lower.startsWith("100::")) return true;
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
    return ipv6IsPrivate(cleaned);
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

async function readBodyLimited(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const body = response.body;
  if (!body) {
    return { text: "", truncated: false };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      if (total + value.byteLength > maxBytes) {
        const room = maxBytes - total;
        if (room > 0) {
          chunks.push(value.subarray(0, room));
          total += room;
        }
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock?.();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8").decode(combined), truncated };
}

export async function runWebFetch(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
  if (!rawUrl) {
    return toolError("'url' must be a non-empty string.");
  }
  let currentUrl: URL;
  try {
    currentUrl = await validateFetchUrl(rawUrl, ctx.allowPrivateFetch);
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
  try {
    let response: Response | null = null;
    let redirects = 0;
    const visited: string[] = [];
    for (;;) {
      visited.push(currentUrl.toString());
      let nextResponse: Response;
      try {
        nextResponse = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: timeoutController.signal,
          headers: {
            Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
            "User-Agent": "Digbly-VSCode/0.1 (+https://digbly.com)",
          },
        });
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
        const location = nextResponse.headers.get("location");
        await nextResponse.body?.cancel().catch(() => undefined);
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
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const { text: rawBody, truncated } = await readBodyLimited(response, MAX_FETCH_BODY_BYTES);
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
    const header = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}\nURL: ${currentUrl.toString()}\nContent-Type: ${contentType || "unknown"}\n`;
    const body = bodyText.trim()
      ? bodyText
      : "(empty body)";
    const suffix = truncated ? "\n…[body truncated at the 2 MB fetch limit]" : "";
    if (!response.ok) {
      const snippet = body.length > MAX_FETCH_OUTPUT_CHARS ? `${body.slice(0, MAX_FETCH_OUTPUT_CHARS)}…` : body;
      return { ok: false, output: `${header}\n${snippet}${suffix}`, meta: { status: response.status, url: currentUrl.toString() } };
    }
    return {
      ok: true,
      output: `${header}\n${body}${suffix}`,
      meta: { status: response.status, url: currentUrl.toString(), redirects },
    };
  } catch (error) {
    return toolError(describeError(error));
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

export { optionalString as _optionalString };
