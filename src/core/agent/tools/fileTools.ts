/**
 * File tools: `read`, `read_image`, `write` and `edit`.
 *
 * `read` returns line-numbered pages (at most 2,000 lines / 50 KB per call) and
 * rejects binary files. `read_image` converts PNG/JPEG/GIF/WebP files into
 * image parts for the next user message because tool messages are text-only on
 * the wire. `write`/`edit` follow the permission mode's path policy; edits are
 * exact literal replacements.
 */

import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { ImageBudgetError, MAX_IMAGE_BYTES } from "../imageBudget";
import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  requireString,
  resolveAuthorizedPath,
} from "./paths";

export const MAX_READ_BYTES = 2_000_000;
export const READ_MAX_LINES = 2_000;
export const READ_MAX_LINE_CHARS = 500;
export const READ_WINDOW_BYTES = 50_000;
export const MAX_WRITE_BYTES = 1_000_000;
export const MAX_EDIT_BYTES = MAX_READ_BYTES;

export { MAX_IMAGE_BYTES };
const IMAGE_DETAILS = new Set(["low", "high"]);

export function toolError(message: string): ToolOutcome {
  return { ok: false, output: `Error: ${message}` };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveArg(args: Record<string, unknown>, key: string): number | undefined {
  try {
    return optionalPositiveInt(args, key);
  } catch {
    return undefined;
  }
}

/** Compute a read window from `start_line`/`end_line` or `offset`/`limit`. */
export function readWindow(args: Record<string, unknown>): { start: number; end?: number } {
  const start =
    positiveArg(args, "start_line") ?? positiveArg(args, "offset") ?? 1;
  let end = positiveArg(args, "end_line");
  if (end === undefined) {
    const limit = positiveArg(args, "limit");
    if (limit !== undefined) {
      end = start + Math.min(limit, READ_MAX_LINES) - 1;
    }
  }
  return { start, end };
}

function renderReadPage(
  lines: readonly string[],
  startLine: number,
  stopLine: number,
): { text: string; endLine: number; truncated: boolean } {
  const rendered: string[] = [];
  let used = 0;
  let endLine = startLine - 1;
  let truncated = false;
  for (let number = startLine; number <= stopLine; number += 1) {
    const raw = (lines[number - 1] ?? "").slice(0, READ_MAX_LINE_CHARS);
    const line = `${String(number).padStart(6)}\t${raw}`;
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (used + size > READ_WINDOW_BYTES && rendered.length > 0) {
      truncated = true;
      break;
    }
    rendered.push(line);
    used += size;
    endLine = number;
  }
  return { text: rendered.join("\n"), endLine, truncated };
}

/** Implementation of the `read` tool (exported for focused tests). */
export async function runRead(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const rawPath = requireString(args, "path");
    const { start, end } = readWindow(args);
    const resolved = await resolveAuthorizedPath(rawPath, ctx.workspaceRoot, ctx.mode, "read");
    let info;
    try {
      info = await stat(resolved.absolute);
    } catch {
      return toolError(`File not found: ${resolved.display}`);
    }
    if (!info.isFile()) {
      return toolError(`Not a file: ${resolved.display}`);
    }
    // Read at most MAX_READ_BYTES from the handle instead of slurping a huge
    // file into memory before truncating it.
    const handle = await open(resolved.absolute, "r");
    let raw: Buffer;
    try {
      const buffer = Buffer.alloc(MAX_READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, MAX_READ_BYTES, 0);
      raw = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const probe = raw.subarray(0, 8192);
    if (probe.includes(0)) {
      return toolError(`The file ${resolved.display} is binary; only text files can be read.`);
    }
    const truncatedBytes = info.size > MAX_READ_BYTES;
    const bytes = raw;
    const text = bytes.toString("utf8");
    const lines = text.split(/\r\n|\n|\r/);
    // A trailing newline yields an extra empty element that is not a line.
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    const total = lines.length;
    if (total === 0) {
      return { ok: true, output: `[${resolved.display}] is empty (0 lines).` };
    }
    if (start > total) {
      return toolError(`start_line ${start} is past the end of the file (${total} lines).`);
    }
    if (end !== undefined && end < start) {
      return toolError("end_line must be greater than or equal to start_line.");
    }
    // An explicit end_line must not bypass the per-call line cap.
    const stop = Math.min(end ?? start + READ_MAX_LINES - 1, start + READ_MAX_LINES - 1, total);
    const page = renderReadPage(lines, start, stop);
    let header = `[${resolved.display}] lines ${start}-${page.endLine} of ${total}`;
    if (truncatedBytes) {
      header += ` (only the first ${MAX_READ_BYTES} bytes are readable; the rest of the file cannot be read with this tool)`;
    } else if (page.endLine < total) {
      header += `; call again with start_line=${page.endLine + 1} for more`;
    }
    return { ok: true, output: `${header}\n${page.text}` };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

/** Detect the image MIME type from the file signature; `null` when unsupported. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const sig = String.fromCharCode(...bytes.subarray(0, 6));
    if (sig === "GIF87a" || sig === "GIF89a") {
      return "image/gif";
    }
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(...bytes.subarray(0, 4));
    const webp = String.fromCharCode(...bytes.subarray(8, 12));
    if (riff === "RIFF" && webp === "WEBP") {
      return "image/webp";
    }
  }
  return null;
}

export async function runReadImage(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    if (!ctx.vision) {
      return toolError("The selected model does not accept image input; read_image is unavailable.");
    }
    const rawPath = requireString(args, "path");
    const detailRaw = optionalString(args, "detail");
    if (detailRaw !== undefined && !IMAGE_DETAILS.has(detailRaw)) {
      return toolError("'detail' must be 'low' or 'high'.");
    }
    const detail = (detailRaw as "low" | "high" | undefined) ?? "high";
    const resolved = await resolveAuthorizedPath(rawPath, ctx.workspaceRoot, ctx.mode, "read");
    let info;
    try {
      info = await stat(resolved.absolute);
    } catch {
      return toolError(`File not found: ${resolved.display}`);
    }
    if (!info.isFile()) {
      return toolError(`Not a file: ${resolved.display}`);
    }
    if (info.size > MAX_IMAGE_BYTES) {
      return toolError(
        `Image is ${info.size} bytes; the limit is ${MAX_IMAGE_BYTES} bytes.`,
      );
    }
    const bytes = await readFile(resolved.absolute);
    if (bytes.length > MAX_IMAGE_BYTES) {
      return toolError(`Image is ${bytes.length} bytes; the limit is ${MAX_IMAGE_BYTES} bytes.`);
    }
    const mime = sniffImageMime(bytes);
    if (!mime) {
      return toolError("Unsupported image format. Supported types: PNG, JPEG, GIF and WebP. SVG is not supported.");
    }
    try {
      ctx.imageBudget.consume(bytes.length);
    } catch (error) {
      if (error instanceof ImageBudgetError) {
        return toolError(error.message);
      }
      throw error;
    }
    const dataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
    return {
      ok: true,
      output: `Loaded image ${resolved.display} (${mime}, ${bytes.length} bytes); it is attached in the next message.`,
      meta: { path: resolved.display, mediaType: mime, bytes: bytes.length },
      images: [{ dataUrl, detail, path: resolved.display }],
    };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

export async function runWrite(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const rawPath = requireString(args, "path");
    const content = requireString(args, "content", { allowEmpty: true });
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_WRITE_BYTES) {
      return toolError(`Refusing to write ${bytes} bytes; the limit is ${MAX_WRITE_BYTES} bytes.`);
    }
    const resolved = await resolveAuthorizedPath(rawPath, ctx.workspaceRoot, ctx.mode, "write");
    await mkdir(path.dirname(resolved.absolute), { recursive: true });
    await writeFile(resolved.absolute, content, "utf8");
    return {
      ok: true,
      output: `Wrote ${resolved.display} (${bytes} bytes).`,
      meta: { path: resolved.display, bytes },
    };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

export async function runEdit(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const rawPath = requireString(args, "path");
    const oldString = requireString(args, "old_string", { allowEmpty: true });
    if (!oldString) {
      return toolError("'old_string' must not be empty.");
    }
    const newString = requireString(args, "new_string", { allowEmpty: true });
    const replaceAll = optionalBoolean(args, "replace_all") ?? false;
    const resolved = await resolveAuthorizedPath(rawPath, ctx.workspaceRoot, ctx.mode, "write");
    let info;
    try {
      info = await stat(resolved.absolute);
    } catch {
      return toolError(`File not found: ${resolved.display}`);
    }
    if (!info.isFile()) {
      return toolError(`Not a file: ${resolved.display}`);
    }
    if (info.size > MAX_EDIT_BYTES) {
      return toolError(`File is ${info.size} bytes; edit supports files up to ${MAX_EDIT_BYTES} bytes.`);
    }
    const original = await readFile(resolved.absolute, "utf8");
    // `read` displays CRLF files with bare `\n`, so a model copying text from
    // it sends `\n`-normalized strings. Retry with the file's line endings
    // when the exact match fails, preserving CRLF on disk.
    let matchOld = oldString;
    let matchNew = newString;
    let occurrences = original.split(matchOld).length - 1;
    if (occurrences === 0 && original.includes("\r\n") && !oldString.includes("\r\n")) {
      matchOld = oldString.replace(/\r?\n/g, "\r\n");
      matchNew = newString.replace(/\r?\n/g, "\r\n");
      occurrences = original.split(matchOld).length - 1;
    }
    if (occurrences === 0) {
      return toolError(`old_string was not found in ${resolved.display}. Read the file again and match the text exactly.`);
    }
    if (occurrences > 1 && !replaceAll) {
      return toolError(
        `old_string matches ${occurrences} times in ${resolved.display}. Include more surrounding context or set replace_all to true.`,
      );
    }
    const updated = replaceAll
      ? original.split(matchOld).join(matchNew)
      : original.replace(matchOld, () => matchNew);
    const bytes = Buffer.byteLength(updated, "utf8");
    if (bytes > MAX_WRITE_BYTES) {
      return toolError(`The edited file would be ${bytes} bytes; the limit is ${MAX_WRITE_BYTES} bytes.`);
    }
    await writeFile(resolved.absolute, updated, "utf8");
    return {
      ok: true,
      output: `Edited ${resolved.display}: replaced ${occurrences} occurrence${occurrences === 1 ? "" : "s"} (${bytes} bytes).`,
      meta: { path: resolved.display, replacements: occurrences, bytes },
    };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

export const FILE_TOOLS: ToolSpec[] = [
  {
    name: "read",
    description:
      "Read a text file and return line-numbered content. Reads a page of at most 2,000 lines or 50 KB per call; use offset/limit (or start_line/end_line) for more. Binary files cannot be read.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; relative to the workspace root or absolute." },
        offset: { type: "integer", minimum: 1, description: "First line to read (1-based). Defaults to 1." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines to read." },
        start_line: { type: "integer", minimum: 1, description: "Alias for offset." },
        end_line: { type: "integer", minimum: 1, description: "Last line to read (inclusive)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    concurrencySafe: true,
    timeoutMs: 30_000,
    essential: true,
    summary: (args) => String(args.path ?? ""),
    execute: runRead,
  },
  {
    name: "read_image",
    description:
      "Load a local image so you can see it. Supported types: PNG, JPEG, GIF and WebP, up to 5 MB each and at most 4 images / 12 MB per turn. SVG is not supported; read a text format instead.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Image path; relative to the workspace root or absolute." },
        detail: { type: "string", enum: ["low", "high"], description: "Vision detail level; high by default." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    timeoutMs: 30_000,
    available: (ctx) => ctx.vision,
    summary: (args) => String(args.path ?? ""),
    execute: runReadImage,
  },
  {
    name: "write",
    description:
      "Create or overwrite a text file. Parent folders are created automatically. In Workspace write mode the path must stay inside the workspace folder; Full access allows any path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; relative to the workspace root or absolute." },
        content: { type: "string", description: "Full file content (UTF-8)." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    write: true,
    essential: true,
    summary: (args) => String(args.path ?? ""),
    execute: runWrite,
  },
  {
    name: "edit",
    description:
      "Replace an exact text snippet in a file. old_string must match the file exactly and uniquely unless replace_all is true. Read the file first.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; relative to the workspace root or absolute." },
        old_string: { type: "string", description: "Exact text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match." },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
    write: true,
    essential: true,
    summary: (args) => String(args.path ?? ""),
    execute: runEdit,
  },
];

