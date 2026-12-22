/**
 * Workspace search tools: `glob` (file names) and `grep` (file contents).
 *
 * Both skip dependency/build/cache folders and only read inside the resolved
 * search scope; results are bounded and say so when a limit was hit. `grep`
 * evaluates the model-supplied regular expression inside a short-lived worker
 * thread with a per-batch deadline so a pathological pattern cannot block the
 * extension host; cancellation terminates the worker.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import fg from "fast-glob";

import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  requireString,
  resolveUserPath,
} from "./paths";
import { toolError } from "./fileTools";

export const MAX_GLOB_MATCHES = 200;
export const MAX_GREP_MATCHES = 100;
export const MAX_GREP_FILE_BYTES = 1_000_000;
export const MAX_GREP_LINE_CHARS = 500;
export const MAX_SCANNED_FILES = 10_000;
export const MAX_GREP_SCAN_BYTES = 128_000_000;
/** Deadline for one regex batch before the pattern is treated as runaway. */
export const GREP_REGEX_TIMEOUT_MS = 2_000;
const GREP_BATCH_LINES = 2_000;
const GREP_BATCH_BYTES = 512_000;
const BINARY_PROBE_BYTES = 8_192;

/** Dependency, build and tooling folders skipped by search tools. */
export const IGNORED_DIRS: readonly string[] = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "out",
  ".uv-cache",
  ".home",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "storage",
];

const IGNORE_PATTERNS: string[] = IGNORED_DIRS.flatMap((dir) => [`**/${dir}/**`, `**/${dir}`]);

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function clipLine(line: string): string {
  return line.trim().slice(0, MAX_GREP_LINE_CHARS);
}

/**
 * Expand a single level of `{a,b}` braces (recursively) into plain globs, so
 * the include filter supports the brace syntax users expect from globs.
 */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) {
    return [pattern];
  }
  let depth = 0;
  let close = -1;
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close === -1) {
    return [pattern];
  }
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const body = pattern.slice(open + 1, close);
  const alternatives: string[] = [];
  let current = "";
  let innerDepth = 0;
  for (const char of body) {
    if (char === "{") {
      innerDepth += 1;
    } else if (char === "}") {
      innerDepth -= 1;
    }
    if (char === "," && innerDepth === 0) {
      alternatives.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  alternatives.push(current);
  return alternatives.flatMap((part) => expandBraces(`${prefix}${part}${suffix}`));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Whether `file` (posix, relative to the search scope) matches `include`. */
function includeMatches(include: string, relativeFile: string): boolean {
  const base = relativeFile.split("/").pop() ?? relativeFile;
  for (const pattern of expandBraces(include.trim().replace(/^\.\//, ""))) {
    const matcher = globToRegExp(pattern);
    if (pattern.includes("/") ? matcher.test(relativeFile) : matcher.test(base)) {
      return true;
    }
  }
  return false;
}

/** Display a file path: workspace-relative when inside, else absolute (posix separators). */
function displayFor(root: string, absolute: string): string {
  if (root) {
    const relative = path.relative(path.resolve(root), path.resolve(absolute));
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      return toPosix(relative) || ".";
    }
  }
  return toPosix(absolute);
}

/** Resolve the search target (defaults to the workspace root). */
function searchTarget(rawPath: string | undefined, workspaceRoot: string): string {
  if (!rawPath || !rawPath.trim()) {
    if (!workspaceRoot) {
      throw new ToolPermissionError("No workspace folder is open; specify a path to search.");
    }
    return path.resolve(workspaceRoot);
  }
  return resolveUserPath(rawPath, workspaceRoot);
}

export async function runGlob(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const rawPattern = requireString(args, "pattern");
    const rawPath = optionalString(args, "path");
    const root = ctx.workspaceRoot;
    const target = searchTarget(rawPath, root);
    let info;
    try {
      info = await stat(target);
    } catch {
      return toolError(`Search path not found: ${displayFor(root, target)}`);
    }
    if (!info.isDirectory()) {
      return toolError(`Search path is not a directory: ${displayFor(root, target)}`);
    }
    if (ctx.signal.aborted) {
      return toolError("The search was stopped.");
    }
    let pattern = rawPattern.trim();
    if (path.isAbsolute(pattern)) {
      pattern = toPosix(path.relative(target, pattern));
    }
    pattern = pattern.replace(/^\.\//, "");
    if (!pattern) {
      return toolError("'pattern' must not be empty.");
    }
    const matches = await fg(pattern, {
      cwd: target,
      ignore: IGNORE_PATTERNS,
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      unique: true,
      suppressErrors: true,
      absolute: true,
    });
    if (ctx.signal.aborted) {
      return toolError("The search was stopped.");
    }
    const sorted = matches.map((file) => displayFor(root, file)).sort((a, b) => a.localeCompare(b));
    if (sorted.length === 0) {
      return { ok: true, output: "No files matched." };
    }
    const shown = sorted.slice(0, MAX_GLOB_MATCHES);
    let output = shown.join("\n");
    if (sorted.length > shown.length) {
      output += `\n…[${sorted.length - shown.length} more matches; narrow the pattern or path]`;
    }
    return { ok: true, output, meta: { count: sorted.length } };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

/** Inline worker that evaluates one regex against a batch of candidate lines. */
const GREP_WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
let regex = null;
let lastPattern = "";
let lastFlags = "";
parentPort.on("message", (message) => {
  const { id, pattern, flags, lines } = message;
  try {
    if (pattern !== lastPattern || flags !== lastFlags) {
      regex = new RegExp(pattern, flags);
      lastPattern = pattern;
      lastFlags = flags;
    }
    const hits = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (regex.test(lines[index])) {
        hits.push(index);
      }
    }
    parentPort.postMessage({ id, hits });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
`;

class RegexMatcher {
  private worker: Worker;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (hits: number[]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private closed = false;

  constructor(private readonly pattern: string, private readonly flags: string) {
    this.worker = new Worker(GREP_WORKER_SOURCE, { eval: true });
    this.worker.unref();
    this.worker.on("message", (message: { id?: number; hits?: number[]; error?: string }) => {
      if (typeof message.id !== "number") {
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (typeof message.error === "string") {
        entry.reject(new Error(message.error));
      } else {
        entry.resolve(message.hits ?? []);
      }
    });
    const failAll = (error: Error) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    };
    this.worker.on("error", (error) => failAll(error instanceof Error ? error : new Error(String(error))));
    this.worker.on("exit", () => {
      if (!this.closed) {
        failAll(new Error("search worker stopped"));
      }
    });
  }

  test(lines: string[]): Promise<number[]> {
    if (this.closed) {
      return Promise.reject(new Error("search worker stopped"));
    }
    return new Promise<number[]>((resolve, reject) => {
      const id = (this.nextId += 1);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error("regex too slow"), { code: "regex_timeout" }));
        void this.close();
      }, GREP_REGEX_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, pattern: this.pattern, flags: this.flags, lines });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.worker.terminate().catch(() => undefined);
  }
}

export async function runGrep(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  const matcherRef: { current: RegexMatcher | null } = { current: null };
  try {
    const pattern = requireString(args, "pattern");
    const rawPath = optionalString(args, "path");
    const include = optionalString(args, "include");
    const caseSensitive = optionalBoolean(args, "case_sensitive") ?? true;
    const limitRaw = optionalPositiveInt(args, "limit");
    const limit = Math.min(limitRaw ?? MAX_GREP_MATCHES, MAX_GREP_MATCHES);
    const flags = caseSensitive ? "" : "i";
    try {
      new RegExp(pattern, flags);
    } catch (error) {
      return toolError(`Invalid regular expression: ${describeError(error)}`);
    }
    const root = ctx.workspaceRoot;
    const target = searchTarget(rawPath, root);
    let info;
    try {
      info = await stat(target);
    } catch {
      return toolError(`Search path not found: ${displayFor(root, target)}`);
    }
    let files: string[] = [];
    if (info.isFile()) {
      const relative = toPosix(path.relative(path.dirname(target), target));
      if (include && include.trim() && !includeMatches(include, relative)) {
        return { ok: true, output: "No matches." };
      }
      files = [target];
    } else if (!info.isDirectory()) {
      return toolError(`Search path is not a file or directory: ${displayFor(root, target)}`);
    } else {
      let patternGlob = "**/*";
      if (include && include.trim()) {
        const cleaned = include.trim().replace(/^\.\//, "");
        patternGlob = cleaned.includes("/") ? cleaned : `**/${cleaned}`;
      }
      files = await fg(patternGlob, {
        cwd: target,
        ignore: IGNORE_PATTERNS,
        onlyFiles: true,
        dot: false,
        followSymbolicLinks: false,
        unique: true,
        suppressErrors: true,
        absolute: true,
        deep: 40,
      });
      files.sort((a, b) => a.localeCompare(b));
    }
    if (ctx.signal.aborted) {
      return toolError("The search was stopped.");
    }

    interface PendingLine {
      display: string;
      lineNumber: number;
      text: string;
    }
    const matches: string[] = [];
    let batch: PendingLine[] = [];
    let batchLines: string[] = [];
    let batchBytes = 0;
    let scanned = 0;
    let scannedBytes = 0;
    let skipped = 0;
    let fileCap = false;
    let byteCap = false;
    let matchCap = false;

    /** Evaluate the buffered candidate lines; returns false once the match cap is hit. */
    const flush = async (): Promise<boolean> => {
      if (batch.length === 0) {
        return true;
      }
      const current = batch;
      const currentLines = batchLines;
      batch = [];
      batchLines = [];
      batchBytes = 0;
      if (!matcherRef.current) {
        matcherRef.current = new RegexMatcher(pattern, flags);
      }
      let hits: number[];
      try {
        hits = await matcherRef.current.test(currentLines);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "regex_timeout") {
          throw Object.assign(new Error("regex_timeout"), { code: "regex_timeout" });
        }
        throw error;
      }
      for (const index of hits) {
        const entry = current[index];
        if (!entry) {
          continue;
        }
        matches.push(`${entry.display}:${entry.lineNumber}: ${clipLine(entry.text)}`);
        if (matches.length >= limit) {
          matchCap = true;
          break;
        }
      }
      return !matchCap;
    };

    for (const file of files) {
      if (ctx.signal.aborted) {
        return toolError("The search was stopped.");
      }
      if (scanned >= MAX_SCANNED_FILES) {
        fileCap = true;
        break;
      }
      scanned += 1;
      let fileInfo;
      try {
        fileInfo = await stat(file);
      } catch {
        skipped += 1;
        continue;
      }
      if (!fileInfo.isFile() || fileInfo.size > MAX_GREP_FILE_BYTES) {
        skipped += 1;
        continue;
      }
      if (scannedBytes + fileInfo.size > MAX_GREP_SCAN_BYTES) {
        byteCap = true;
        break;
      }
      scannedBytes += fileInfo.size;
      let raw: Buffer;
      try {
        raw = await readFile(file);
      } catch {
        skipped += 1;
        continue;
      }
      if (raw.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        skipped += 1;
        continue;
      }
      const text = raw.toString("utf8");
      const display = displayFor(root, file);
      const textLines = text.split(/\r\n|\n|\r/);
      for (let index = 0; index < textLines.length; index += 1) {
        const line = textLines[index] ?? "";
        batch.push({ display, lineNumber: index + 1, text: line });
        batchLines.push(line);
        batchBytes += Buffer.byteLength(line, "utf8");
        if (batch.length >= GREP_BATCH_LINES || batchBytes >= GREP_BATCH_BYTES) {
          if (!(await flush())) {
            break;
          }
        }
      }
      if (matchCap) {
        break;
      }
      if (batch.length >= 200 && !(await flush())) {
        break;
      }
    }
    if (!matchCap && batch.length > 0) {
      await flush();
    }

    if (matches.length === 0) {
      const notes: string[] = [];
      if (fileCap) notes.push(`scanned only the first ${MAX_SCANNED_FILES} files`);
      if (byteCap) notes.push(`scanned only the first ${MAX_GREP_SCAN_BYTES} bytes`);
      if (skipped) notes.push(`skipped ${skipped} binary, oversized or special files`);
      return { ok: true, output: notes.length ? `No matches.\n…[${notes.join("; ")}]` : "No matches." };
    }
    let output = matches.join("\n");
    if (matchCap) {
      output += `\n…[stopped after ${limit} matches]`;
    }
    const notes: string[] = [];
    if (fileCap) notes.push(`scanned only the first ${MAX_SCANNED_FILES} files`);
    if (byteCap) notes.push(`scanned only the first ${MAX_GREP_SCAN_BYTES} bytes`);
    if (skipped) notes.push(`skipped ${skipped} binary, oversized or special files`);
    if (notes.length) {
      output += `\n…[${notes.join("; ")}]`;
    }
    return { ok: true, output, meta: { matches: matches.length } };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "regex_timeout") {
      return toolError(
        `The regular expression took too long to evaluate (it may backtrack heavily). Simplify the pattern or narrow the search scope.`,
      );
    }
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  } finally {
    await matcherRef.current?.close();
  }
}

export const SEARCH_TOOLS: ToolSpec[] = [
  {
    name: "glob",
    description:
      "List workspace files matching a glob pattern such as 'src/**/*.tsx'. Dependency, build and cache folders are skipped; results are capped at 200.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern relative to the search path, e.g. 'src/**/*.ts'." },
        path: { type: "string", description: "Directory to search from; defaults to the workspace folder." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    readOnly: true,
    concurrencySafe: true,
    timeoutMs: 30_000,
    essential: true,
    summary: (args) => String(args.pattern ?? ""),
    execute: runGlob,
  },
  {
    name: "grep",
    description:
      "Search file contents with a regular expression. Returns 'path:line: text' rows, capped at 100 matches. Dependency, build and cache folders are skipped; binary files are ignored. Pathological regexes are stopped after a short time budget.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "File or directory scope; defaults to the workspace folder." },
        include: { type: "string", description: "Glob filter for file paths, e.g. '*.ts' or 'src/**/*.{ts,tsx}'." },
        case_sensitive: { type: "boolean", description: "Case-sensitive search; true by default." },
        limit: { type: "integer", minimum: 1, description: "Maximum matches to return (capped at 100)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    readOnly: true,
    timeoutMs: 60_000,
    essential: true,
    summary: (args) => String(args.pattern ?? ""),
    execute: runGrep,
  },
];
