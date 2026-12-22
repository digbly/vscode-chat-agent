/**
 * Guards against a model that repeats itself.
 *
 * Two independent detectors:
 * - tool calls: consecutive identical calls (name + canonical JSON arguments)
 *   earn advisory reminders at 3, 5 and 8 in a row and hard-stop at 10 unless
 *   a different call or a successful write resets the count;
 * - text: three consecutive repeats of the same small block (1-8 lines, at
 *   least 24 characters in total, ignoring blank separator lines) stop the turn.
 */

export const REPEAT_REMINDER_THRESHOLDS: readonly number[] = [3, 5, 8];
export const MAX_IDENTICAL_TOOL_CALLS = 10;
export const ARGUMENTS_PREVIEW_CHARS = 500;

export const GENTLE_REMINDER =
  "You are repeating the exact same tool call with identical arguments. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call.";

export const DETAILED_REMINDER_TEMPLATE =
  "Repeated tool call detected:\n- tool: {{tool}}\n- consecutive_calls: {{count}}\n- arguments: {{arguments}}\nThe repeated calls are not making progress. Do not call this tool with these exact arguments again. Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.";

export const TEXT_LOOP_MIN_BLOCK_CHARS = 24;
export const TEXT_LOOP_TAIL_LINES = 8;
export const MIN_TEXT_LOOP_REPEATS = 3;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null) ?? "null";
}

/** Stable identity for one tool call; key order and whitespace are ignored. */
export function callSignature(name: string, arguments_: string): string {
  const raw = (arguments_ ?? "").trim();
  if (!raw) {
    return `${name}\u0000{}`;
  }
  try {
    return `${name}\u0000${canonicalJson(JSON.parse(raw))}`;
  } catch {
    return `${name}\u0000${arguments_}`;
  }
}

export function canonicalArguments(arguments_: string): string {
  const raw = (arguments_ ?? "").trim();
  if (!raw) {
    return "{}";
  }
  try {
    return canonicalJson(JSON.parse(raw));
  } catch {
    return arguments_;
  }
}

export interface RepeatReminder {
  tool: string;
  count: number;
  text: string;
}

function preview(canonical: string): string {
  if (canonical.length <= ARGUMENTS_PREVIEW_CHARS) {
    return canonical;
  }
  const omitted = canonical.length - ARGUMENTS_PREVIEW_CHARS;
  return `${canonical.slice(0, ARGUMENTS_PREVIEW_CHARS)}… (+${omitted} more chars)`;
}

/**
 * Advisory reminder for a consecutive identical call count, or `null` when the
 * count is not a configured threshold. Hard-stop logic lives in the loop.
 */
export function reminderFor(name: string, arguments_: string, count: number): RepeatReminder | null {
  if (!REPEAT_REMINDER_THRESHOLDS.includes(count)) {
    return null;
  }
  if (count === Math.min(...REPEAT_REMINDER_THRESHOLDS)) {
    return { tool: name, count, text: GENTLE_REMINDER };
  }
  const text = DETAILED_REMINDER_TEMPLATE.replace("{{tool}}", name)
    .replace("{{count}}", String(count))
    .replace("{{arguments}}", preview(canonicalArguments(arguments_)));
  return { tool: name, count, text };
}

/**
 * Checks whether the tail of `text` ends with the same block repeated
 * `MIN_TEXT_LOOP_REPEATS` times in a row.
 *
 * A block is 1..8 content lines with at least 24 characters in total; blank
 * separator lines between repeats are ignored.
 */
export function isRepeatedTextLoop(text: string, minRepeats: number = MIN_TEXT_LOOP_REPEATS): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const contentLines = lines.filter((line) => line.trim().length > 0);
  const repeats = Math.max(2, Math.floor(minRepeats));
  if (contentLines.length < repeats) {
    return false;
  }
  // Trailing blank lines do not matter; examine only the content-line tail.
  const tail = contentLines.slice(-TEXT_LOOP_TAIL_LINES * repeats);
  for (let blockSize = 1; blockSize <= TEXT_LOOP_TAIL_LINES; blockSize += 1) {
    if (tail.length < blockSize * repeats) {
      continue;
    }
    const block = tail.slice(tail.length - blockSize);
    const blockChars = block.join("").length;
    if (blockChars < TEXT_LOOP_MIN_BLOCK_CHARS) {
      continue;
    }
    let repeated = true;
    for (let repeat = 2; repeat <= repeats; repeat += 1) {
      const start = tail.length - blockSize * repeat;
      const candidate = tail.slice(start, start + blockSize);
      if (candidate.length !== blockSize || candidate.some((line, index) => line !== block[index])) {
        repeated = false;
        break;
      }
    }
    if (repeated) {
      return true;
    }
  }
  return false;
}

/** Tracks consecutive identical tool call signatures across a turn. */
export class RepeatTracker {
  private lastSignature: string | null = null;
  private run = 0;

  /** Register a call; returns the new run length (1 for a fresh call). */
  record(name: string, arguments_: string): { signature: string; count: number } {
    const signature = callSignature(name, arguments_);
    if (signature === this.lastSignature) {
      this.run += 1;
    } else {
      this.lastSignature = signature;
      this.run = 1;
    }
    return { signature, count: this.run };
  }

  /** A successful write changes the file state, so the count restarts. */
  reset(): void {
    this.lastSignature = null;
    this.run = 0;
  }

  get count(): number {
    return this.run;
  }
}
