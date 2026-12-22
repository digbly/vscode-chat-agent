import { describe, expect, it } from "vitest";

import {
  COMPACTION_HEADING,
  CompactionError,
  MIN_SHRINK_RATIO,
  SUMMARY_INSTRUCTION,
  compactMessages,
  checkpointContent,
} from "./compaction";
import { estimateRequestTokens } from "./contextBudget";
import type { ChatGateway, ChatRequest, GatewayEvent, ModelMessage } from "./types";

class SummaryGateway implements ChatGateway {
  readonly requests: ChatRequest[] = [];
  private readonly replies: Array<string | Error>;

  constructor(replies: Array<string | Error>) {
    this.replies = [...replies];
  }

  async *streamChat(request: ChatRequest): AsyncIterable<GatewayEvent> {
    this.requests.push(request);
    const reply = this.replies.shift();
    if (reply instanceof Error) {
      throw reply;
    }
    const text = reply ?? "summary";
    yield { type: "text", text };
    yield { type: "finish", finishReason: "stop" };
  }
}

function conversationTurns(count: number): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    messages.push({ role: "user", content: `user turn ${index}: ${"detail ".repeat(20)}` });
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "read", arguments: `{"path":"f${index}.ts"}` } }],
    });
    messages.push({ role: "tool", tool_call_id: `call-${index}`, content: `contents of file ${index}: ${"line\n".repeat(30)}` });
    messages.push({ role: "assistant", content: `done turn ${index}: ${"result ".repeat(20)}` });
  }
  return messages;
}

describe("compactMessages", () => {
  it("caps the summarized span to the request budget so /compact works over budget", async () => {
    const messages = conversationTurns(8);
    const gateway = new SummaryGateway(["Short summary of earlier work."]);
    const budgetTokens = 700;
    const result = await compactMessages({
      gateway,
      model: "test-model",
      messages,
      signal: new AbortController().signal,
      keepRecentGroups: 2,
      budgetTokens,
    });
    const request = gateway.requests[0]!;
    expect(estimateRequestTokens(request.messages)).toBeLessThanOrEqual(budgetTokens);
    // Only the oldest span that fits was summarized; the rest stays verbatim.
    expect(result.compactedTurns).toBeLessThan(conversationTurns(8).length);
    expect(result.messages[0]!.role).toBe("user");
    expect(String(result.messages[0]!.content).startsWith(COMPACTION_HEADING)).toBe(true);
    // The uncapped part of the old span is still present after the checkpoint.
    expect(result.messages.length).toBeGreaterThan(2);
  });

  it("keeps the recent tail within retainTokens for automatic compaction", async () => {
    const messages = conversationTurns(8);
    const gateway = new SummaryGateway(["Short summary of earlier work."]);
    const result = await compactMessages({
      gateway,
      model: "test-model",
      messages,
      signal: new AbortController().signal,
      retainTokens: 100,
      budgetTokens: 50_000,
    });
    expect(String(result.messages[0]!.content).startsWith(COMPACTION_HEADING)).toBe(true);
    // Retention by tokens keeps whole recent user turns (at least 2 groups);
    // with a tiny budget only the last turn survives verbatim.
    const tail = result.messages.slice(1);
    expect(JSON.stringify(tail)).toBe(JSON.stringify(messages.slice(messages.length - tail.length)));
    expect(tail[0]).toMatchObject({ role: "user" });
    expect(String(tail[0]!.content)).toContain("user turn 7");
    expect(tail.length).toBeLessThan(12);
    expect(result.compactedTurns).toBeGreaterThan(0);
  });

  it("fails with span_too_large when even the oldest span exceeds the budget", async () => {
    const messages = conversationTurns(8);
    const gateway = new SummaryGateway(["Short summary."]);
    await expect(
      compactMessages({
        gateway,
        model: "test-model",
        messages,
        signal: new AbortController().signal,
        keepRecentGroups: 2,
        budgetTokens: 30,
      }),
    ).rejects.toMatchObject({ code: "span_too_large" });
    expect(gateway.requests).toHaveLength(0);
  });

  it("replaces the oldest groups with a checkpoint and keeps the recent tail", async () => {
    const messages = conversationTurns(6);
    const snapshot = JSON.stringify(messages);
    const gateway = new SummaryGateway(["Short summary of earlier work."]);
    const result = await compactMessages({
      gateway,
      model: "test-model",
      messages,
      signal: new AbortController().signal,
      keepRecentGroups: 2,
    });

    expect(result.messages[0]).toEqual({
      role: "user",
      content: checkpointContent("Short summary of earlier work."),
    });
    expect(String(result.messages[0]!.content).startsWith(COMPACTION_HEADING)).toBe(true);
    expect(result.messages.length).toBeLessThan(messages.length);
    expect(result.compactedTurns).toBeGreaterThan(0);
    expect(result.savedTokens).toBeGreaterThan(0);
    expect(JSON.stringify(messages)).toBe(snapshot);

    // The summarization request replays the span and appends the instruction.
    const request = gateway.requests[0]!;
    expect(request.tools).toBeUndefined();
    expect(request.messages.at(-1)).toEqual({ role: "user", content: SUMMARY_INSTRUCTION });
    expect(request.messages[0]).toMatchObject({ role: "user" });
    // The retained tail begins on a user turn.
    const tail = result.messages.slice(1);
    expect(tail[0]!.role).toBe("user");
    expect(JSON.stringify(tail)).toBe(JSON.stringify(messages.slice(messages.length - tail.length)));
  });

  it("rejects when there is not enough history", async () => {
    const gateway = new SummaryGateway([]);
    await expect(
      compactMessages({
        gateway,
        model: "test-model",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "not_enough_history" });
    expect(gateway.requests).toHaveLength(0);

    await expect(
      compactMessages({
        gateway,
        model: "test-model",
        messages: [],
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(CompactionError);
  });

  it("rejects a summary that does not shrink enough", async () => {
    const messages = conversationTurns(8);
    const spanTokens = estimateRequestTokens(messages.slice(0, 24)) + estimateRequestTokens(messages.slice(28));
    void spanTokens;
    const huge = "word ".repeat(20_000);
    const gateway = new SummaryGateway([huge]);
    await expect(
      compactMessages({
        gateway,
        model: "test-model",
        messages,
        signal: new AbortController().signal,
        keepRecentGroups: 2,
      }),
    ).rejects.toMatchObject({ code: "summary_too_large" });
    expect(MIN_SHRINK_RATIO).toBe(0.5);
  });

  it("rejects an empty summary and propagates request failures", async () => {
    const messages = conversationTurns(6);
    await expect(
      compactMessages({
        gateway: new SummaryGateway(["   "]),
        model: "test-model",
        messages,
        signal: new AbortController().signal,
        keepRecentGroups: 2,
      }),
    ).rejects.toMatchObject({ code: "empty_summary" });

    await expect(
      compactMessages({
        gateway: new SummaryGateway([new Error("gateway exploded")]),
        model: "test-model",
        messages,
        signal: new AbortController().signal,
        keepRecentGroups: 2,
      }),
    ).rejects.toMatchObject({ code: "failed", message: "gateway exploded" });
  });

  it("compacts a previous checkpoint together with newer turns", async () => {
    const first = await compactMessages({
      gateway: new SummaryGateway(["first summary"]),
      model: "test-model",
      messages: conversationTurns(6),
      signal: new AbortController().signal,
      keepRecentGroups: 2,
    });
    const more = [...first.messages, ...conversationTurns(4)];
    const gateway = new SummaryGateway(["second summary"]);
    const second = await compactMessages({
      gateway,
      model: "test-model",
      messages: more,
      signal: new AbortController().signal,
      keepRecentGroups: 3,
    });
    expect(String(second.messages[0]!.content)).toContain("second summary");
    expect(second.messages.filter((message) => String(message.content).includes(COMPACTION_HEADING))).toHaveLength(1);
    // The old checkpoint was replayed into the summarization request.
    expect(gateway.requests[0]!.messages.some((message) => String(message.content).includes("first summary"))).toBe(true);
  });

  it("keeps leading system messages ahead of the checkpoint", async () => {
    const messages: ModelMessage[] = [
      { role: "system", content: "system rules" },
      ...conversationTurns(6),
    ];
    const gateway = new SummaryGateway(["summary text"]);
    const result = await compactMessages({
      gateway,
      model: "test-model",
      messages,
      signal: new AbortController().signal,
      keepRecentGroups: 2,
    });
    expect(result.messages[0]).toEqual({ role: "system", content: "system rules" });
    expect(String(result.messages[1]!.content)).toContain(COMPACTION_HEADING);
  });
});
