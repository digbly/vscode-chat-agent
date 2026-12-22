/**
 * Workspace search tools: `glob` (file names) and `grep` (file contents).
 *
 * Both skip dependency/build/cache folders and only read inside the resolved
 * search scope; results are bounded and say so when a limit was hit.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import fg from "fast-glob";

import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  requireString,
  resolveAuthorizedPath,
  resolveUserPath,
} from "./paths";
import { toolError } from "./fileTools";

export const MAX_GLOB_MATCHES = 200;
export const MAX_GREP_MATCHES = 100;
export const MAX_GREP_FILE_BYTES = 1_000_000;
export const MAX_GREP_LINE_CHARS = 500;
export const MAX_SCANNED_FILES = 10_000;
export const MAX_GREP_SCAN_BYTES = 128_000_000;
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

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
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

export async function runGrep(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const pattern = requireString(args, "pattern");
    const rawPath = optionalString(args, "path");
    const include = optionalString(args, "include");
    const caseSensitive = optionalBoolean(args, "case_sensitive") ?? true;
    const limitRaw = optionalPositiveInt(args, "limit");
    const limit = Math.min(limitRaw ?? MAX_GREP_MATCHES, MAX_GREP_MATCHES);
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, caseSensitive ? "" : "i");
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
    const includeMatcher = include && include.trim() ? globToRegExp(include.trim()) : null;
    let files: string[] = [];
    if (info.isFile()) {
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
    const lines: string[] = [];
    let scanned = 0;
    let scannedBytes = 0;
    let skipped = 0;
    let fileCap = false;
    let byteCap = false;
    let matchCap = false;
    for (const file of files) {
      if (scanned >= MAX_SCANNED_FILES) {
        fileCap = true;
        break;
      }
      scanned += 1;
      const base = path.basename(file);
      if (includeMatcher && !includeMatcher.test(base)) {
        continue;
      }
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
        if (!regex.test(line)) {
          continue;
        }
        lines.push(`${display}:${index + 1}: ${clipLine(line)}`);
        if (lines.length >= limit) {
          matchCap = true;
          break;
        }
      }
      if (matchCap) {
        break;
      }
    }
    if (lines.length === 0) {
      const notes: string[] = [];
      if (fileCap) notes.push(`scanned only the first ${MAX_SCANNED_FILES} files`);
      if (byteCap) notes.push(`scanned only the first ${MAX_GREP_SCAN_BYTES} bytes`);
      if (skipped) notes.push(`skipped ${skipped} binary, oversized or special files`);
      return { ok: true, output: notes.length ? `No matches.\n…[${notes.join("; ")}]` : "No matches." };
    }
    let output = lines.join("\n");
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
    return { ok: true, output, meta: { matches: lines.length } };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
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
      "Search file contents with a regular expression. Returns 'path:line: text' rows, capped at 100 matches. Dependency, build and cache folders are skipped; binary files are ignored.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "File or directory scope; defaults to the workspace folder." },
        include: { type: "string", description: "Glob filter for file names, e.g. '*.ts'." },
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
