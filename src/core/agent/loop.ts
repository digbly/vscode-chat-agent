/**
 * The local coding-agent loop.
 *
 * Each step fits the conversation into the model's context window, advertises
 * the currently allowed tools, streams one completion and executes the
 * requested tool calls (adjacent concurrency-safe read-only calls overlap;
 * everything else keeps order). It keeps going until the model answers without
 * a tool call, the user stops it, or a guard fires:
 *
 * - identical tool calls repeated too many times in a row (`repeat`);
 * - a small text block repeated three times in a row (`looped`);
 * - output-token truncation (`truncated`, unfinished tool calls are dropped);
 * - a provider context-length rejection (`overflow`, after one aggressive
 *   refit retry);
 * - transient gateway failures (`retry`, only before any visible output).
 *
 * An aborted turn always ends with a valid history: every tool call in the
 * assistant message has a matching tool result. `turn_end.messages` carries the
 * full logical history (including any leading system message).
 */

import { randomUUID } from "node:crypto";

import { classifyError, isAbortError } from "../errors";
import {
  COMPACTION_HEADING,
  estimateSchemasTokens,
  fitMessages,
  measureContext,
  resolveContextPolicy,
  type ContextPolicy,
} from "./contextBudget";
import {
  MAX_IDENTICAL_TOOL_CALLS,
  MIN_TEXT_LOOP_REPEATS,
  RepeatTracker,
  isRepeatedTextLoop,
  reminderFor,
} from "./repeatGuard";
import type {
  AgentEvent,
  AgentRuntime,
  ModelContentPart,
  ModelMessage,
  RunAgentOptions,
  TokenUsage,
  ToolCall,
  ToolOutcome,
  TurnEndReason,
} from "./types";

export const RETRY_DELAYS_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];
export const MAX_OVERFLOW_RETRIES = 1;
export const TRUNCATED_FINISH_REASONS = new Set(["length", "max_tokens", "max_output_tokens"]);
export const EMPTY_ANSWER_NOTICE =
  "The model returned an empty answer. Send the request again or rephrase it.";
export const REPEAT_HARD_STOP_OUTPUT =
  "Error: Not executed. The assistant repeated the exact same tool call too many times in a row, so the turn was stopped.";

interface RequestedCall {
  callId: string;
  name: string;
  arguments: string;
}

function cloneMessage(message: ModelMessage): ModelMessage {
  const copy: ModelMessage = { role: message.role, content: message.content };
  if (message.tool_calls) {
    copy.tool_calls = message.tool_calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.function.name, arguments: call.function.arguments },
    }));
  }
  if (message.tool_call_id !== undefined) {
    copy.tool_call_id = message.tool_call_id;
  }
  if (message.reasoning !== undefined) {
    copy.reasoning = message.reasoning;
  }
  if (Array.isArray(message.content)) {
    copy.content = message.content.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: part.text }
        : { type: "image_url" as const, image_url: { ...part.image_url } },
    );
  }
  return copy;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function toolCallPayload(call: RequestedCall): ToolCall {
  return {
    id: call.callId,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
  };
}

interface AccumulatedStep {
  text: string;
  reasoning: string;
  toolCalls: Map<number, { id?: string; name: string; arguments: string }>;
  finishReason?: string;
  usage?: TokenUsage;
  visible: boolean;
}

function collectRequestedCalls(step: AccumulatedStep): RequestedCall[] {
  const entries = [...step.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
  const usedIds = new Set<string>();
  const requested: RequestedCall[] = [];
  for (const [, fragment] of entries) {
    const name = fragment.name.trim();
    if (!name) {
      continue;
    }
    let callId = fragment.id?.trim() || "";
    if (!callId || usedIds.has(callId)) {
      callId = `call_${randomUUID().slice(0, 12)}`;
    }
    usedIds.add(callId);
    requested.push({ callId, name, arguments: fragment.arguments });
  }
  return requested;
}

function finalizeMessages(conversation: readonly ModelMessage[]): ModelMessage[] {
  return conversation.map(cloneMessage);
}

/**
 * Run the agent loop as an async generator of events.
 *
 * See the module docstring for the guard matrix. The loop never mutates the
 * caller's `messages`; `turn_end.messages` is the full history to persist.
 */
export async function* runAgent(options: RunAgentOptions): AsyncGenerator<AgentEvent> {
  const policy: ContextPolicy = resolveContextPolicy(options.context ?? {});
  const retryDelays = options.retryDelaysMs ?? [...RETRY_DELAYS_MS];
  const maxIdentical = options.maxIdenticalToolCalls ?? MAX_IDENTICAL_TOOL_CALLS;
  const maxTextRepeats = options.maxTextLoopRepeats ?? MIN_TEXT_LOOP_REPEATS;
  const pinnedPrefixes = options.pinnedPrefixes ?? [COMPACTION_HEADING];
  const signal = options.signal;
  const runtime: AgentRuntime = options.runtime;
  const conversation: ModelMessage[] = options.messages.map(cloneMessage);
  const tracker = new RepeatTracker();
  let overflowRetries = 0;
  let aggressive = false;

  function* endTurn(
    reason: TurnEndReason,
    extra: Partial<Extract<AgentEvent, { type: "turn_end" }>> = {},
  ): Generator<AgentEvent> {
    yield {
      type: "turn_end",
      reason,
      messages: finalizeMessages(conversation),
      ...extra,
    };
  }

  while (true) {
    if (signal.aborted) {
      yield* endTurn("stopped");
      return;
    }
    const schemas = runtime.schemas();
    const schemaTokens = estimateSchemasTokens(schemas);
    const fitPolicy: ContextPolicy =
      schemaTokens > 0
        ? { ...policy, budgetTokens: Math.max(1, policy.budgetTokens - schemaTokens) }
        : policy;
    const useAggressive = aggressive;
    aggressive = false;
    const fitted = fitMessages(conversation, fitPolicy, { pinnedPrefixes, aggressive: useAggressive });
    yield { type: "context", usage: measureContext(fitted, schemas, policy) };

    let result: AccumulatedStep | null = null;
    let aborted = false;
    let overflowStop = false;
    let failure: unknown = null;
    let attempt = 0;

    attemptLoop: while (true) {
      const acc: AccumulatedStep = {
        text: "",
        reasoning: "",
        toolCalls: new Map(),
        visible: false,
      };
      try {
        const stream = options.gateway.streamChat({
          model: options.model,
          messages: fitted,
          tools: schemas.length > 0 ? schemas : undefined,
          reasoningEffort: options.reasoningLevel && options.reasoningLevel !== "off" ? options.reasoningLevel : undefined,
          signal,
        });
        for await (const event of stream) {
          if (signal.aborted) {
            aborted = true;
            break;
          }
          switch (event.type) {
            case "text": {
              if (!event.text) {
                break;
              }
              acc.text += event.text;
              acc.visible = true;
              yield { type: "text", text: event.text };
              if (isRepeatedTextLoop(acc.text, maxTextRepeats)) {
                // Keep the part already streamed: the UI shows it and the next
                // turn should see the same history. No tool calls are kept.
                const partial: ModelMessage = { role: "assistant", content: acc.text };
                if (acc.reasoning) {
                  partial.reasoning = acc.reasoning;
                }
                conversation.push(partial);
                yield* endTurn("looped");
                return;
              }
              break;
            }
            case "reasoning": {
              if (!event.text) {
                break;
              }
              acc.reasoning += event.text;
              acc.visible = true;
              yield { type: "thinking", text: event.text };
              break;
            }
            case "tool_call": {
              const existing = acc.toolCalls.get(event.index) ?? { name: "", arguments: "" };
              if (event.id) {
                existing.id = event.id;
              }
              if (event.name) {
                existing.name += event.name;
              }
              if (event.argumentsDelta) {
                existing.arguments += event.argumentsDelta;
              }
              acc.toolCalls.set(event.index, existing);
              break;
            }
            case "finish": {
              if (event.finishReason) {
                acc.finishReason = event.finishReason;
              }
              break;
            }
            case "usage": {
              acc.usage = event.usage;
              break;
            }
            default:
              break;
          }
        }
        if (aborted || signal.aborted) {
          aborted = true;
          result = acc;
          break attemptLoop;
        }
        result = acc;
        break attemptLoop;
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          aborted = true;
          result = acc;
          break attemptLoop;
        }
        const info = classifyError(error);
        if (info.contextOverflow) {
          if (!acc.visible && overflowRetries < MAX_OVERFLOW_RETRIES) {
            overflowRetries += 1;
            aggressive = true;
            overflowStop = true;
            break attemptLoop;
          }
          overflowStop = true;
          failure = error;
          break attemptLoop;
        }
        if (info.retryable && !acc.visible && attempt < retryDelays.length) {
          const delayMs = retryDelays[attempt] ?? 0;
          attempt += 1;
          yield {
            type: "retrying",
            attempt,
            total: retryDelays.length,
            delaySeconds: Math.round(delayMs / 100) / 10,
            reason: info.message,
          };
          await abortableDelay(delayMs, signal);
          if (signal.aborted) {
            aborted = true;
            result = acc;
            break attemptLoop;
          }
          continue attemptLoop;
        }
        failure = error;
        result = acc;
        break attemptLoop;
      }
    }

    if (overflowStop) {
      if (failure === null) {
        // Retry the step with an aggressive refit.
        continue;
      }
      const text = result?.text ?? "";
      const reasoning = result?.reasoning ?? "";
      if (text || reasoning) {
        const partial: ModelMessage = { role: "assistant", content: text || null };
        if (reasoning) {
          partial.reasoning = reasoning;
        }
        conversation.push(partial);
      }
      yield* endTurn("overflow", { detail: classifyError(failure).message });
      return;
    }

    if (aborted) {
      const acc = result;
      if (acc && (acc.text || acc.reasoning)) {
        const partial: ModelMessage = { role: "assistant", content: acc.text || null };
        if (acc.reasoning) {
          partial.reasoning = acc.reasoning;
        }
        conversation.push(partial);
      }
      yield* endTurn("stopped");
      return;
    }

    if (failure !== null || result === null) {
      const acc = result;
      if (acc && (acc.text || acc.reasoning)) {
        const partial: ModelMessage = { role: "assistant", content: acc.text || null };
        if (acc.reasoning) {
          partial.reasoning = acc.reasoning;
        }
        conversation.push(partial);
      }
      const message = failure instanceof Error ? failure.message : failure === null ? "The model request failed." : String(failure);
      yield* endTurn("error", { detail: message });
      return;
    }

    const step = result;
    if (step.usage) {
      yield { type: "usage", usage: step.usage };
    }

    const finishLower = (step.finishReason ?? "").toLowerCase();
    const truncated = TRUNCATED_FINISH_REASONS.has(finishLower);
    const requested = truncated ? [] : collectRequestedCalls(step);

    if (requested.length === 0) {
      if (truncated) {
        if (step.text || step.reasoning) {
          const partial: ModelMessage = { role: "assistant", content: step.text || null };
          if (step.reasoning) {
            partial.reasoning = step.reasoning;
          }
          conversation.push(partial);
        }
        yield* endTurn("truncated", { finishReason: step.finishReason });
        return;
      }
      const assistant: ModelMessage = { role: "assistant", content: step.text };
      if (step.reasoning) {
        assistant.reasoning = step.reasoning;
      }
      conversation.push(assistant);
      if (!step.text.trim()) {
        yield { type: "notice", text: EMPTY_ANSWER_NOTICE, level: "warning" };
      }
      yield* endTurn("complete", { finishReason: step.finishReason });
      return;
    }

    // Append the assistant turn with its tool calls before executing them.
    const assistantEntry: ModelMessage = {
      role: "assistant",
      content: step.text || null,
      tool_calls: requested.map(toolCallPayload),
    };
    if (step.reasoning) {
      assistantEntry.reasoning = step.reasoning;
    }
    conversation.push(assistantEntry);

    const imageParts: ModelContentPart[] = [];
    const collectedImages: Array<{ dataUrl: string; detail?: "low" | "high" }> = [];
    const reminders: Array<{ tool: string; count: number; text: string }> = [];

    let index = 0;
    let hardStop: { tool: string; count: number } | null = null;
    while (index < requested.length) {
      if (signal.aborted) {
        // Fill results for calls that were not executed so the history stays valid.
        for (let rest = index; rest < requested.length; rest += 1) {
          const call = requested[rest]!;
          yield {
            type: "tool_start",
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
            summary: runtime.summarize(call.name, call.arguments),
          };
          yield {
            type: "tool_end",
            callId: call.callId,
            name: call.name,
            ok: false,
            output: "Error: The turn was stopped before this tool ran.",
            meta: { denied: true },
            denied: true,
          };
          conversation.push({ role: "tool", tool_call_id: call.callId, content: "Error: The turn was stopped before this tool ran." });
        }
        yield* endTurn("stopped");
        return;
      }

      // Build one batch: adjacent concurrency-safe calls overlap; every other
      // call runs alone. The repeat guard is evaluated in call order.
      const batch: Array<{ call: RequestedCall; summary: string }> = [];
      let batchHardStop: { tool: string; count: number } | null = null;
      while (index < requested.length) {
        const call = requested[index]!;
        const { count } = tracker.record(call.name, call.arguments);
        if (count > maxIdentical) {
          batchHardStop = { tool: call.name, count };
          break;
        }
        const reminder = reminderFor(call.name, call.arguments, count);
        if (reminder) {
          reminders.push({ tool: call.name, count, text: reminder.text });
        }
        batch.push({ call, summary: runtime.summarize(call.name, call.arguments) });
        index += 1;
        if (!runtime.isConcurrencySafe(call.name)) {
          break;
        }
        const next = requested[index];
        if (!next || !runtime.isConcurrencySafe(next.name)) {
          break;
        }
      }

      if (batch.length > 0) {
        for (const entry of batch) {
          yield {
            type: "tool_start",
            callId: entry.call.callId,
            name: entry.call.name,
            arguments: entry.call.arguments,
            summary: entry.summary,
          };
        }
        const progressEvents: Array<{ callId: string; text: string }> = [];
        const runOne = async (entry: { call: RequestedCall; summary: string }): Promise<{ outcome: ToolOutcome; denied: boolean }> => {
          let outcome: ToolOutcome;
          try {
            outcome = await runtime.execute(entry.call.name, entry.call.arguments, {
              callId: entry.call.callId,
              progress: (text) => {
                progressEvents.push({ callId: entry.call.callId, text });
              },
            });
          } catch (error) {
            outcome = { ok: false, output: `Error: ${error instanceof Error ? error.message : String(error)}` };
          }
          if (!outcome || typeof outcome !== "object") {
            outcome = { ok: false, output: "Error: The tool returned no outcome." };
          }
          return { outcome, denied: outcome.meta?.denied === true };
        };

        let results: Array<{ entry: { call: RequestedCall; summary: string }; outcome: ToolOutcome; denied: boolean }>;
        if (batch.length === 1) {
          const only = batch[0]!;
          const run = await runOne(only);
          results = [{ entry: only, ...run }];
        } else {
          const runs = await Promise.all(batch.map((entry) => runOne(entry).then((run) => ({ entry, ...run }))));
          results = runs;
        }
        for (const progress of progressEvents) {
          yield { type: "tool_progress", callId: progress.callId, text: progress.text };
        }
        for (const { entry, outcome, denied } of results) {
          yield {
            type: "tool_end",
            callId: entry.call.callId,
            name: entry.call.name,
            ok: outcome.ok,
            output: outcome.output,
            ...(outcome.meta ? { meta: outcome.meta } : {}),
            ...(denied ? { denied: true } : {}),
          };
          conversation.push({
            role: "tool",
            tool_call_id: entry.call.callId,
            content: outcome.output,
          });
          if (outcome.images && outcome.images.length > 0) {
            for (const image of outcome.images) {
              collectedImages.push({ dataUrl: image.dataUrl, detail: image.detail });
            }
          }
          if (outcome.ok && runtime.isWriteTool(entry.call.name)) {
            tracker.reset();
          }
        }
      }

      if (batchHardStop || (batchHardStop === null && batch.length === 0 && index < requested.length)) {
        // Defensive: a stop without a batch always carries a reason.
        hardStop = batchHardStop ?? { tool: requested[index]?.name ?? "tool", count: maxIdentical + 1 };
      }
      if (hardStop) {
        break;
      }
    }

    if (hardStop) {
      // Do not execute the repeated call or anything after it; answer every
      // remaining tool call with an error result so the tool-call pairing stays
      // valid for the next request.
      for (let rest = index; rest < requested.length; rest += 1) {
        const call = requested[rest]!;
        yield {
          type: "tool_start",
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
          summary: runtime.summarize(call.name, call.arguments),
        };
        yield {
          type: "tool_end",
          callId: call.callId,
          name: call.name,
          ok: false,
          output: REPEAT_HARD_STOP_OUTPUT,
          meta: { repeatStopped: true },
        };
        conversation.push({ role: "tool", tool_call_id: call.callId, content: REPEAT_HARD_STOP_OUTPUT });
      }
      yield* endTurn("repeat", { detail: hardStop.tool });
      return;
    }

    if (collectedImages.length > 0) {
      // A tool message is text-only on the wire, so images read by tools travel
      // in a user message after every tool result of this assistant turn.
      imageParts.push(
        ...collectedImages.map((image) => ({
          type: "image_url" as const,
          image_url: { url: image.dataUrl, ...(image.detail ? { detail: image.detail } : {}) },
        })),
      );
      conversation.push({ role: "user", content: imageParts });
    }
    for (const reminder of reminders) {
      conversation.push({ role: "user", content: reminder.text });
      yield { type: "repeat_reminder", tool: reminder.tool, count: reminder.count };
    }
  }
}
