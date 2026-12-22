/**
 * Bounding tool results before they enter the conversation.
 *
 * `read`, `read_image` and `ask_user_question` control their own output size.
 * Every other tool result above `MAX_TOOL_OUTPUT_CHARS` keeps a head/tail
 * window with an exact omission count, and the full text is written to a spill
 * file the model can read later. ANSI escape sequences are stripped first so
 * terminal colour codes do not waste context.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ToolOutcome } from "./types";

export const MAX_TOOL_OUTPUT_CHARS = 24_000;
export const TOOL_OUTPUT_HEAD_CHARS = 16_000;
export const TOOL_OUTPUT_TAIL_CHARS = 6_000;
export const SPILL_DIR_NAME = "tool-output";
export const SPILL_RETENTION_DAYS = 7;

export interface FinalizeToolOutputOptions {
  /** Directory where oversized outputs are spilled. */
  spillDir: string;
}

export interface FinalizeToolOutputResult extends ToolOutcome {
  /** Set when the full output was written to a spill file. */
  spillPath?: string;
}

const ANSI_PATTERN =
  // CSI sequences, OSC sequences and simple two-byte escapes.
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PRZcf-nqry=><~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** Remove terminal escape sequences from tool output. */
export function stripAnsi(text: string): string {
  if (!text.includes("\u001b") && !text.includes("\u009b")) {
    return text;
  }
  return text.replace(ANSI_PATTERN, "");
}

const UNTOUCHED_TOOLS = new Set(["read", "read_image", "ask_user_question"]);

/** Return a safe, unique spill filename for a tool call. */
export function spillFileName(tool: string): string {
  const safeTool = tool.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "tool";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${safeTool}-${stamp}-${randomUUID().slice(0, 8)}.txt`;
}

/**
 * Bound one tool outcome for the model.
 *
 * `read`, `read_image` and `ask_user_question` keep their own output format.
 * Other results get ANSI stripped and, above the character limit, a 16k head +
 * 6k tail window with the exact omitted count; the full text is spilled to a
 * file under `spillDir` (best effort — the output stays bounded either way).
 */
export async function finalizeToolOutput(
  toolName: string,
  outcome: ToolOutcome,
  options: FinalizeToolOutputOptions,
): Promise<FinalizeToolOutputResult> {
  const output = typeof outcome.output === "string" ? outcome.output : String(outcome.output ?? "");
  if (UNTOUCHED_TOOLS.has(toolName)) {
    return { ...outcome, output };
  }
  const cleaned = stripAnsi(output);
  if (cleaned.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { ...outcome, output: cleaned };
  }
  const head = cleaned.slice(0, TOOL_OUTPUT_HEAD_CHARS);
  const tail = cleaned.slice(cleaned.length - TOOL_OUTPUT_TAIL_CHARS);
  const omitted = cleaned.length - TOOL_OUTPUT_HEAD_CHARS - TOOL_OUTPUT_TAIL_CHARS;
  let note = `\n…[${omitted} characters omitted to stay inside the model's context window]\n`;
  let spillPath: string | undefined;
  try {
    await mkdir(options.spillDir, { recursive: true });
    const file = path.join(options.spillDir, spillFileName(toolName));
    await writeFile(file, cleaned, "utf8");
    spillPath = file;
    note = `${note}Full output saved to ${file}; read it with the read tool.\n`;
    // Best-effort retention: old spill files are pruned in the background so
    // the tool-output folder does not grow without bound.
    void pruneOldSpills(options.spillDir).catch(() => undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    note = `${note}The full output could not be saved to a spill file (${message}).\n`;
  }
  return {
    ...outcome,
    output: `${head}${note}${tail}`,
    spillPath,
    meta: spillPath ? { ...(outcome.meta ?? {}), spillPath } : outcome.meta,
  };
}

/**
 * Spill path used by the tool runtime for `ctx.storageDir` (the global storage
 * root): `<storageDir>/tool-output`.
 */
export function resolveSpillDir(storageDir: string): string {
  return path.join(storageDir, SPILL_DIR_NAME);
}

/** Delete spill files older than `retentionDays`; failures are ignored. */
export async function pruneOldSpills(
  spillDir: string,
  retentionDays = SPILL_RETENTION_DAYS,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(spillDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".txt"))
      .map(async (entry) => {
        const file = path.join(spillDir, entry);
        try {
          const info = await stat(file);
          if (info.isFile() && info.mtimeMs < cutoff) {
            await unlink(file);
          }
        } catch {
          // Another process may have removed it already.
        }
      }),
  );
}
