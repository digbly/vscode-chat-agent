/**
 * Condense older history into one checkpoint message (`/compact`).
 *
 * Groups (an assistant tool call plus its tool replies) are split at a user
 * boundary: the newest `keepRecentGroups` groups stay verbatim and the leading
 * span is summarized by one model call with no tools. The checkpoint is a user
 * message starting with `COMPACTION_HEADING`, which the context fitter pins and
 * which can be summarized again on a later compaction. A summary that does not
 * shrink the span enough is rejected so the checkpoint never grows the request.
 */

import {
  COMPACTION_HEADING,
  KEEP_RECENT_GROUPS,
  MESSAGE_OVERHEAD_TOKENS,
  estimateRequestTokens,
  estimateTextTokens,
} from "./contextBudget";
import type { ChatGateway, CompactionResult, ModelContentPart, ModelMessage } from "./types";
import { isAbortError } from "../errors";

export { COMPACTION_HEADING };
export const MIN_SHRINK_RATIO = 0.5;

export const SUMMARY_INSTRUCTION =
  "Summarize the conversation above so it can replace that part of the history. " +
  "Keep every decision, file path, command, error and open task the assistant " +
  "still needs. Write compact plain text, no headings, no preamble, and do not " +
  "repeat this instruction.";

export type CompactionErrorCode =
  | "not_enough_history"
  | "span_too_large"
  | "summary_too_large"
  | "empty_summary"
  | "cancelled"
  | "failed";

export class CompactionError extends Error {
  readonly code: CompactionErrorCode;

  constructor(message: string, code: CompactionErrorCode) {
    super(message);
    this.name = "CompactionError";
    this.code = code;
  }
}

export interface CompactMessagesOptions {
  gateway: ChatGateway;
  model: string;
  messages: ModelMessage[];
  signal: AbortSignal;
  keepRecentGroups?: number;
  /**
   * Keep recent history verbatim within this token budget (DSH-style retention;
   * used by automatic compaction). Ignored when `keepRecentGroups` is given.
   */
  retainTokens?: number;
  reasoningLevel?: string;
  /**
   * Request budget (tokens) for the summarization call. When given, the span is
   * capped at a group boundary so the summary request itself fits the model
   * window; the uncapped remainder stays verbatim and a later `/compact` can
   * summarize it. Omit to summarize the whole span (unit tests).
   */
  budgetTokens?: number;
}

/** Return the checkpoint message text for a summary. */
export function checkpointContent(summary: string): string {
  return `${COMPACTION_HEADING}\n\n${summary.trim()}`;
}

/** Group an assistant tool call with its tool replies; everything else is one group. */
function groupMessages(messages: readonly ModelMessage[]): ModelMessage[][] {
  const groups: ModelMessage[][] = [];
  let current: ModelMessage[] | null = null;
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

/** Flatten content parts to plain text for the summarization request. */
function plainContent(content: ModelMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return content == null ? "" : String(content);
  }
  const parts: string[] = [];
  for (const part of content as ModelContentPart[]) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if (part.type === "text") {
      parts.push(part.text);
    } else if (part.type === "image_url") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

function plainMessage(message: ModelMessage): ModelMessage {
  const plain: ModelMessage = {
    role: message.role,
    content: plainContent(message.content),
  };
  if (message.role === "tool" && message.tool_call_id !== undefined) {
    plain.tool_call_id = message.tool_call_id;
  }
  if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
    plain.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.function.name, arguments: call.function.arguments },
    }));
  }
  return plain;
}

function isCheckpoint(message: ModelMessage | undefined): boolean {
  return (
    message !== undefined &&
    message.role === "user" &&
    typeof message.content === "string" &&
    message.content.startsWith(COMPACTION_HEADING)
  );
}

/**
 * Compact `messages` into a checkpoint plus a verbatim tail.
 *
 * Throws `CompactionError` with a readable reason:
 * - `not_enough_history`: fewer than `keepRecentGroups` groups after a user boundary;
 * - `span_too_large`: the oldest span does not fit one summarization request;
 * - `summary_too_large`: the summary is not at least half the size it replaces;
 * - `empty_summary`: the model returned no summary text;
 * - `cancelled` / `failed`: the summarization request was stopped or failed.
 */
export async function compactMessages(options: CompactMessagesOptions): Promise<CompactionResult> {
  const messages = options.messages ?? [];
  // Leading system messages stay outside compaction.
  const groups = groupMessages(messages);
  let pinned = 0;
  while (
    pinned < groups.length &&
    groups[pinned]!.length === 1 &&
    groups[pinned]![0]!.role === "system"
  ) {
    pinned += 1;
  }
  let tailStart: number;
  if (options.keepRecentGroups !== undefined) {
    const keep = Math.max(2, options.keepRecentGroups);
    tailStart = Math.max(pinned, groups.length - keep);
  } else if (options.retainTokens !== undefined && Number.isFinite(options.retainTokens)) {
    // Retention by tokens: keep the newest complete user turn(s) while their
    // estimated size stays within the retention budget (at least 2 groups).
    const budget = Math.max(1, Math.floor(options.retainTokens));
    let used = 0;
    let kept = 0;
    tailStart = groups.length;
    while (tailStart > pinned) {
      const group = groups[tailStart - 1]!;
      const tokens = estimateRequestTokens(group);
      if (kept >= 2 && used + tokens > budget) {
        break;
      }
      used += tokens;
      kept += 1;
      tailStart -= 1;
    }
  } else {
    const keep = Math.max(2, KEEP_RECENT_GROUPS);
    tailStart = Math.max(pinned, groups.length - keep);
  }
  // The retained tail must begin on a user turn so the replaced span never ends
  // in the middle of an assistant/tool exchange.
  while (tailStart > pinned && groups[tailStart]![0]!.role !== "user") {
    tailStart -= 1;
  }
  if (tailStart <= pinned || groups.length - tailStart < 2) {
    throw new CompactionError("there is not enough history to compact yet", "not_enough_history");
  }
  // Cap the summarized span so the summary request fits the budget. The
  // remainder stays in the retained tail for a later compaction.
  let spanEnd = tailStart;
  const instructionTokens = estimateTextTokens(SUMMARY_INSTRUCTION) + MESSAGE_OVERHEAD_TOKENS;
  if (options.budgetTokens !== undefined && Number.isFinite(options.budgetTokens)) {
    const cap = Math.max(1, options.budgetTokens) - instructionTokens;
    let used = 0;
    spanEnd = pinned;
    for (let index = pinned; index < tailStart; index += 1) {
      const tokens = estimateRequestTokens(groups[index]!.flat());
      if (used + tokens > cap) {
        break;
      }
      used += tokens;
      spanEnd = index + 1;
    }
    if (spanEnd === pinned) {
      throw new CompactionError(
        "the history to compact is too large for one summary request; try again in a new conversation",
        "span_too_large",
      );
    }
  }
  // Never compact a lone checkpoint with nothing older around it.
  const spanGroups = groups.slice(pinned, spanEnd);
  const span = spanGroups.flat();
  if (span.length === 0 || (span.length === 1 && isCheckpoint(span[0]))) {
    throw new CompactionError("there is not enough history to compact yet", "not_enough_history");
  }

  const summaryRequest: ModelMessage[] = [
    ...span.map(plainMessage),
    { role: "user", content: SUMMARY_INSTRUCTION },
  ];
  let summary = "";
  try {
    const stream = options.gateway.streamChat({
      model: options.model,
      messages: summaryRequest,
      signal: options.signal,
      reasoningEffort:
        options.reasoningLevel && options.reasoningLevel !== "off" ? options.reasoningLevel : undefined,
    });
    for await (const event of stream) {
      if (options.signal.aborted) {
        throw new CompactionError("the compaction request was stopped", "cancelled");
      }
      if (event.type === "text") {
        summary += event.text;
      }
    }
  } catch (error) {
    if (error instanceof CompactionError) {
      throw error;
    }
    if (options.signal.aborted || isAbortError(error)) {
      throw new CompactionError("the compaction request was stopped", "cancelled");
    }
    throw new CompactionError(
      error instanceof Error ? error.message : String(error),
      "failed",
    );
  }
  const cleaned = summary.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    throw new CompactionError("the model did not return a summary", "empty_summary");
  }

  const checkpoint: ModelMessage = { role: "user", content: checkpointContent(cleaned) };
  const spanTokens = estimateRequestTokens(span);
  const summaryTokens = estimateTextTokens(checkpoint.content as string) + MESSAGE_OVERHEAD_TOKENS;
  if (spanTokens > 0 && summaryTokens >= spanTokens * MIN_SHRINK_RATIO) {
    throw new CompactionError(
      "the summary is not shorter than the history it replaces",
      "summary_too_large",
    );
  }
  const leadingSystem = groups.slice(0, pinned).flat();
  const tail = groups.slice(spanEnd).flat();
  const nextMessages: ModelMessage[] = [...leadingSystem, checkpoint, ...tail];
  const savedTokens = Math.max(0, estimateRequestTokens(span) - estimateRequestTokens([checkpoint]));
  return {
    messages: nextMessages,
    compactedTurns: spanGroups.length,
    savedTokens,
  };
}
