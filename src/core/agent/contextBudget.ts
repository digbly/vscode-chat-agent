/**
 * Keep a chat request inside the model's context window.
 *
 * Estimates are a character heuristic (`CHARS_PER_TOKEN = 3`, code is denser
 * than prose), matching the Digbly desktop client. The fitter keeps recent
 * assistant/tool groups verbatim, replaces older large tool results with
 * head/tail stubs, and only drops whole older groups (with an explicit note)
 * when stubbing is not enough. Leading system messages and a leading compaction
 * checkpoint are pinned so the cache-stable prefix and condensed history
 * survive any trim.
 */

import type { ContextUsage } from "../../shared/types";
import type { ModelMessage, ToolSchema } from "./types";

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000;
export const DEFAULT_OUTPUT_TOKENS = 16_000;
export const DEFAULT_THRESHOLD_RATIO = 0.8;
export const DEFAULT_RETAIN_RATIO = 0.16;
export const DEFAULT_HEADROOM_TOKENS = 65_536;
export const CHARS_PER_TOKEN = 3;
export const MESSAGE_OVERHEAD_TOKENS = 4;
export const VISION_PART_TOKENS = 1_500;

/** Recent assistant/tool groups that always go out verbatim. */
export const KEEP_RECENT_GROUPS = 6;
export const STUB_HEAD_CHARS = 4_096;
export const STUB_TAIL_CHARS = 1_024;
export const STUB_PRUNE_THRESHOLD_CHARS = 8_192;
export const AGGRESSIVE_STUB_HEAD_CHARS = 400;
export const AGGRESSIVE_STUB_TAIL_CHARS = 200;
export const OMITTED_SUFFIX = "characters omitted to stay inside the model's context window]";
export const OMITTED_MARKER = `…[{{omitted}} ${OMITTED_SUFFIX}`;
export const DROPPED_NOTE = "[{{count}} earlier messages were removed to stay inside the model's context window.]";

/**
 * Stable heading of a compaction checkpoint message. Persisted across sessions
 * and compared across UI languages, so it stays English and is never localized.
 */
export const COMPACTION_HEADING = "Summary of the compacted conversation:";

/** A resolved context policy for one selected model. */
export interface ContextPolicy {
  windowTokens: number;
  outputTokens: number;
  headroomTokens: number;
  thresholdRatio: number;
  retainRatio: number;
  /** Estimated-token ceiling for one request (also the compaction trigger). */
  budgetTokens: number;
  /** How much of `window - output` stays verbatim after compaction. */
  retainTokens: number;
}

export interface ContextPolicyOverrides {
  windowTokens?: number;
  outputTokens?: number;
  headroomTokens?: number;
  thresholdRatio?: number;
  retainRatio?: number;
}

function clampRatio(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, value));
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** Resolve a full policy from optional model metadata / overrides. */
export function resolveContextPolicy(overrides: ContextPolicyOverrides = {}): ContextPolicy {
  const windowTokens = positiveOr(overrides.windowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
  const outputTokens = nonNegativeOr(overrides.outputTokens, DEFAULT_OUTPUT_TOKENS);
  const thresholdRatio = clampRatio(overrides.thresholdRatio, DEFAULT_THRESHOLD_RATIO);
  const retainRatio = clampRatio(overrides.retainRatio, DEFAULT_RETAIN_RATIO);
  const available = Math.max(0, windowTokens - outputTokens);
  const headroomTokens =
    overrides.headroomTokens !== undefined && Number.isFinite(overrides.headroomTokens)
      ? Math.max(0, Math.floor(overrides.headroomTokens))
      : Math.min(DEFAULT_HEADROOM_TOKENS, Math.floor(available / 4));
  const ratioLimit = Math.floor(windowTokens * thresholdRatio);
  const headroomLimit = windowTokens - outputTokens - headroomTokens;
  const budgetTokens = Math.max(1, headroomLimit > 0 ? Math.min(ratioLimit, headroomLimit) : ratioLimit);
  const retainTokens = Math.max(1, Math.floor(Math.max(1, windowTokens - outputTokens) * retainRatio));
  return { windowTokens, outputTokens, headroomTokens, thresholdRatio, retainRatio, budgetTokens, retainTokens };
}

/** Estimate the tokens a string costs on the wire. */
export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) {
    return 0;
  }
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN));
}

/** Estimate the tokens one message content costs (text or content parts). */
export function estimateContentTokens(content: ModelMessage["content"]): number {
  if (typeof content === "string") {
    return estimateTextTokens(content);
  }
  if (!Array.isArray(content)) {
    return estimateTextTokens(content == null ? "" : String(content));
  }
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if (part.type === "text") {
      total += estimateTextTokens(part.text);
    } else if (part.type === "image_url") {
      total += VISION_PART_TOKENS;
    }
  }
  return total;
}

/** Estimate the tokens one message costs (content + tool calls + overhead). */
export function estimateMessageTokens(message: ModelMessage): number {
  let total = estimateContentTokens(message.content);
  if (message.tool_calls && message.tool_calls.length > 0) {
    try {
      total += estimateTextTokens(JSON.stringify(message.tool_calls));
    } catch {
      total += estimateTextTokens(String(message.tool_calls));
    }
  }
  if (message.tool_call_id) {
    total += estimateTextTokens(message.tool_call_id);
  }
  return total + MESSAGE_OVERHEAD_TOKENS;
}

/** Estimate the tokens a whole message list costs. */
export function estimateRequestTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/** Estimate what advertising the tool schemas reserves on every request. */
export function estimateSchemasTokens(schemas: readonly ToolSchema[] | undefined): number {
  if (!schemas || schemas.length === 0) {
    return 0;
  }
  try {
    return estimateTextTokens(JSON.stringify(schemas));
  } catch {
    return estimateTextTokens(String(schemas));
  }
}

/**
 * Price a conversation plus the advertised tools for the context meter.
 * `percent` is the share of the model's window used, rounded and clamped.
 */
export function measureContext(
  messages: readonly ModelMessage[],
  schemas: readonly ToolSchema[] | undefined,
  policy: ContextPolicy,
): ContextUsage {
  const usedTokens = estimateRequestTokens(messages) + estimateSchemasTokens(schemas);
  const windowTokens = policy.windowTokens;
  const percent = windowTokens > 0 ? Math.max(0, Math.min(100, Math.round((usedTokens / windowTokens) * 100))) : 0;
  return { usedTokens, windowTokens, percent };
}

export interface FitMessagesOptions {
  /** Leading message prefixes pinned by the fitter (compaction checkpoint). */
  pinnedPrefixes?: readonly string[];
  /** Stub every tool result, including recent ones (overflow retry). */
  aggressive?: boolean;
}

function cloneMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) =>
          part.type === "text"
            ? { type: "text" as const, text: part.text }
            : { type: "image_url" as const, image_url: { ...part.image_url } },
        )
      : message.content,
    tool_calls: message.tool_calls
      ? message.tool_calls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.function.name, arguments: call.function.arguments },
        }))
      : undefined,
  }));
}

type Group = ModelMessage[];

function groupMessages(messages: ModelMessage[]): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
      current = [message];
      groups.push(current);
    } else if (message.role === "tool" && current !== null) {
      current.push(message);
    } else {
      current = null;
      groups.push([message]);
    }
  }
  return groups;
}

function groupTokens(groups: readonly Group[]): number {
  return groups.reduce(
    (sum, group) => sum + group.reduce((inner, message) => inner + estimateMessageTokens(message), 0),
    0,
  );
}

function flatten(groups: readonly Group[]): ModelMessage[] {
  return groups.flat();
}

function pinnedGroups(groups: readonly Group[]): number {
  let pinned = 0;
  for (const group of groups) {
    if (group.length !== 1 || group[0]?.role !== "system") {
      break;
    }
    pinned += 1;
  }
  return pinned;
}

function stubText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail || text.includes(OMITTED_SUFFIX)) {
    return text;
  }
  const omitted = text.length - head - tail;
  const marker = OMITTED_MARKER.replace("{{omitted}}", String(omitted));
  return `${text.slice(0, head)}\n${marker}\n${text.slice(-tail)}`;
}

const DROPPED_NOTE_ANYWHERE = /^\[(\d+) earlier messages were removed to stay inside the model's context window\.\]$/;

/** Remove prior removal notes and return their accumulated message count. */
function stripRemovalNotes(messages: readonly ModelMessage[]): { messages: ModelMessage[]; previousDropped: number } {
  const kept: ModelMessage[] = [];
  let previousDropped = 0;
  for (const message of messages) {
    if (message.role === "user" && typeof message.content === "string") {
      const match = DROPPED_NOTE_ANYWHERE.exec(message.content);
      if (match) {
        previousDropped += Number.parseInt(match[1] ?? "0", 10) || 0;
        continue;
      }
    }
    kept.push(message);
  }
  return { messages: kept, previousDropped };
}

/** Insert (or replace) the single removal note after the leading system block. */
function withRemovalNote(messages: ModelMessage[], count: number): ModelMessage[] {
  if (count <= 0) {
    return messages;
  }
  const note: ModelMessage = {
    role: "user",
    content: DROPPED_NOTE.replace("{{count}}", String(count)),
  };
  const output = messages.filter((message) => {
    if (message.role === "user" && typeof message.content === "string") {
      return !DROPPED_NOTE_ANYWHERE.test(message.content);
    }
    return true;
  });
  let index = 0;
  while (index < output.length && output[index]?.role === "system") {
    index += 1;
  }
  output.splice(index, 0, note);
  return output;
}

function pinCheckpoint(
  groups: readonly Group[],
  pinned: number,
  prefixes: readonly string[],
  budget: number,
): number {
  if (prefixes.length === 0 || pinned >= groups.length - 1) {
    return pinned;
  }
  const index = pinned;
  const group = groups[index];
  if (!group || group.length !== 1) {
    return pinned;
  }
  const head = group[0];
  if (!head || head.role !== "user" || typeof head.content !== "string") {
    return pinned;
  }
  if (!prefixes.some((prefix) => (head.content as string).startsWith(prefix))) {
    return pinned;
  }
  const noteTokens = estimateTextTokens(DROPPED_NOTE.replace("{{count}}", String(groups.length)));
  const trailing = groups[groups.length - 1] ?? [];
  const needed = groupTokens(groups.slice(0, index + 1)) + groupTokens([trailing]) + noteTokens;
  return needed <= budget ? index + 1 : pinned;
}

/**
 * Trim `messages` until they fit the policy's request budget.
 *
 * Returns a new array; the caller's messages are never mutated. Leading system
 * messages and a leading pinned checkpoint stay; older groups are stubbed then
 * dropped; a removal note is inserted after the system block so the cache-stable
 * prefix is not rewritten.
 */
export function fitMessages(
  messages: readonly ModelMessage[],
  policy: ContextPolicy,
  options: FitMessagesOptions = {},
): ModelMessage[] {
  const budget = Math.max(1, policy.budgetTokens);
  const { messages: baseMessages, previousDropped } = stripRemovalNotes(messages);
  const groups = groupMessages(cloneMessages(baseMessages));
  const aggressive = options.aggressive === true;
  if (!aggressive && groupTokens(groups) <= budget) {
    return withRemovalNote(flatten(groups), previousDropped);
  }
  const prefixList = options.pinnedPrefixes ?? [];
  let pinned = pinnedGroups(groups);
  pinned = pinCheckpoint(groups, pinned, prefixList, budget);
  const head = aggressive ? AGGRESSIVE_STUB_HEAD_CHARS : STUB_HEAD_CHARS;
  const tail = aggressive ? AGGRESSIVE_STUB_TAIL_CHARS : STUB_TAIL_CHARS;
  const keep = aggressive ? 0 : KEEP_RECENT_GROUPS;
  const stubUntil = Math.max(groups.length - keep, pinned);
  for (const group of groups.slice(pinned, stubUntil)) {
    for (const message of group) {
      if (message.role !== "tool") {
        continue;
      }
      const content = typeof message.content === "string" ? message.content : "";
      if (!aggressive && content.length <= STUB_PRUNE_THRESHOLD_CHARS) {
        continue;
      }
      message.content = stubText(content, head, tail);
    }
  }
  if (groupTokens(groups) <= budget) {
    return withRemovalNote(flatten(groups), previousDropped);
  }
  let dropped = previousDropped;
  let newlyDropped = 0;
  let start = pinned;
  const noteTokens = estimateTextTokens(DROPPED_NOTE.replace("{{count}}", String(baseMessages.length)));
  while (groups.length - start > 1) {
    // A single removal note is inserted after the system block; reserve room
    // for it once any message (old note included) is gone.
    const allowance = budget - (dropped > 0 ? noteTokens : 0);
    if (groupTokens(groups) <= allowance) {
      break;
    }
    const removed = groups.splice(start, 1)[0];
    newlyDropped += removed?.length ?? 0;
    dropped += removed?.length ?? 0;
  }
  // Keep exactly one note with the accumulated count so repeated trims do not
  // pile pinned notes into the cache-stable prefix.
  return withRemovalNote(flatten(groups), newlyDropped > 0 || previousDropped > 0 ? dropped : 0);
}

/** Outcome of pruning oversized tool results before a compaction trigger. */
export interface PruneToolResultsResult {
  /** Number of tool messages rewritten to a head/tail stub. */
  prunedToolResults: number;
  /** Characters removed across all rewritten tool messages. */
  charsRemoved: number;
}

/**
 * DSH-style tool-result pruning: rewrite every over-budget tool result in
 * place as a bounded head + omission marker + tail. Runs only when automatic
 * compaction is already triggered; the full output stays in the transcript
 * items / spill file. Already-pruned results are left untouched.
 */
export function pruneToolResults(
  messages: ModelMessage[],
  options: { thresholdChars?: number; headChars?: number; tailChars?: number } = {},
): PruneToolResultsResult {
  const threshold = options.thresholdChars ?? STUB_PRUNE_THRESHOLD_CHARS;
  const head = options.headChars ?? STUB_HEAD_CHARS;
  const tail = options.tailChars ?? STUB_TAIL_CHARS;
  let prunedToolResults = 0;
  let charsRemoved = 0;
  for (const message of messages) {
    if (message.role !== "tool" || typeof message.content !== "string") {
      continue;
    }
    if (message.content.length <= threshold || message.content.includes(OMITTED_SUFFIX)) {
      continue;
    }
    const before = message.content.length;
    const pruned = stubText(message.content, head, tail);
    if (pruned.length < before) {
      message.content = pruned;
      prunedToolResults += 1;
      charsRemoved += before - pruned.length;
    }
  }
  return { prunedToolResults, charsRemoved };
}
